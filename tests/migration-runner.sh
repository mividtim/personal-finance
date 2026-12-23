#!/usr/bin/env bash
# Only a disposable, loopback-published PG18 container. No external inputs.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'if [[ -n ${container:-} ]]; then docker rm -f "$container" >/dev/null; fi; rm -rf "$tmp"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -addext subjectAltName=IP:127.0.0.1 -keyout "$tmp/server.key" -out "$tmp/server.crt" 2>/dev/null
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
export MIGRATION_PASSWORD=$(openssl rand -hex 24)
container=$(docker run -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD -e MIGRATION_PASSWORD \
  postgres:18.1-bookworm -c log_statement=none -c log_min_error_statement=panic \
  -c log_error_verbosity=terse -c log_parameter_max_length_on_error=0)
docker cp "$tmp/server.key" "$container:/server.key"
docker cp "$tmp/server.crt" "$container:/server.crt"
docker exec "$container" chown postgres /server.key
docker exec "$container" chmod 600 /server.key
docker exec "$container" chmod 644 /server.crt
sql() {
  docker exec -i "$container" psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d "$1" "${@:2}"
}
for attempt in {1..60}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
sql postgres <<'SQL'
ALTER SYSTEM SET ssl_cert_file = '/server.crt';
ALTER SYSTEM SET ssl_key_file = '/server.key';
ALTER SYSTEM SET ssl = on;
SELECT pg_reload_conf();
\getenv secret MIGRATION_PASSWORD
CREATE ROLE finance_migrator LOGIN PASSWORD :'secret';
CREATE DATABASE fresh OWNER finance_migrator;
CREATE DATABASE legacy OWNER finance_migrator;
CREATE DATABASE failure OWNER finance_migrator;
SQL
export MIGRATION_CA="$tmp/server.crt" MIGRATION_HOST=127.0.0.1
export MIGRATION_PORT=$(docker port "$container" 5432/tcp | cut -d: -f2)
target() {
  export MIGRATION_DATABASE="$1"
  export MIGRATION_EXPECTED_TARGET="finance_migrator@127.0.0.1:$MIGRATION_PORT/$1"
}
runner=migrations/run.py
refused() {
  if python "$runner" >"$tmp/out" 2>&1; then exit 1; fi
  grep -Fxq "$1" "$tmp/out"
  echo "PASS $1"
}
target fresh
test -s db/optional/candidate-forecast-read.sql
test -s db/optional/candidate-statement-import.sql
MIGRATION_DATABASE=postgres refused 'target refused'
MIGRATION_HOST=ep-example-pooler.region.neon.tech MIGRATION_PORT=5432 \
  MIGRATION_EXPECTED_TARGET=finance_migrator@ep-example-pooler.region.neon.tech:5432/fresh \
  refused 'target refused'
failure='Migration failed. Stop release and investigate privately.'
MIGRATION_CA="$tmp/missing" refused "$failure"
test "$(sql fresh -c "SELECT count(*) FROM pg_tables WHERE schemaname='public'")" = 0

# Hold both runners behind the same gate before letting either inspect the ledger.
sql fresh -c 'SELECT pg_advisory_lock(113,1); SELECT pg_sleep(60)' >/dev/null 2>&1 &
holder=$!
wait_locks() {
  for attempt in {1..100}; do
    if [[ $(sql fresh -c "SELECT count(*) FROM pg_locks WHERE locktype='advisory'
        AND classid=113 AND objid=1 AND granted=$1") == "$2" ]]; then return; fi
    sleep .1
  done
  exit 1
}
wait_locks true 1
python "$runner" >"$tmp/a" &
a=$!
python "$runner" >"$tmp/b" &
b=$!
wait_locks false 2
test "$(sql fresh -c "SELECT count(*) FROM pg_stat_ssl JOIN pg_locks USING (pid)
  WHERE ssl AND locktype='advisory' AND classid=113 AND objid=1 AND NOT granted")" = 2
echo 'PASS both TLS sessions waiting for the same advisory lock'
sql fresh -c "SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype='advisory'
  AND classid=113 AND objid=1 AND granted" >/dev/null
wait "$holder" || true
wait "$a"
wait "$b"
n=$(wc -l <migrations/reviewed.sha256)
test "$(sort "$tmp/a" "$tmp/b")" = "$(printf 'Applied 0 of %s migrations\nApplied %s of %s migrations' "$n" "$n" "$n")"
test "$(python "$runner")" = "Applied 0 of $n migrations"
test "$n" = 9
test "$(sql fresh -c "SELECT checksum || '  ' || filename FROM schema_migrations ORDER BY version")" = "$(cat migrations/reviewed.sha256)"
test "$(sql fresh -c "SELECT count(*) FROM pg_roles WHERE rolname='easywind_forecast_reader_definer'")" = 0
test "$(sql fresh -c "SELECT count(*) FROM pg_proc WHERE proname='candidate_forecast_snapshot'")" = 0
test "$(sql fresh -c "SELECT count(*) FROM pg_roles WHERE rolname='easywind_csv_period_definer'")" = 0
test "$(sql fresh -c "SELECT count(*) FROM pg_proc WHERE proname='candidate_stage_csv_period'")" = 0
echo 'PASS exact 001-009 receipts, forecast and statement import roles and functions absent'
echo 'PASS fresh, serialized competing sessions and repeat no-op'

sql legacy < db/001.sql
target legacy
refused 'untracked schema requires separate baseline review'
test -z "$(sql legacy -c "SELECT to_regclass('schema_migrations')")"

# A separate synthetic release tree exercises the real CLI and transaction path.
cp -r db migrations "$tmp/"
runner="$tmp/migrations/run.py"
# Exercise an additional optional capability only in the disposable copy.
# A recursive runner would either reject the tree or execute the sentinel.
echo 'SELECT 1/0;' >"$tmp/db/optional/synthetic-capability.sql"
target fresh
test "$(python "$runner")" = "Applied 0 of $n migrations"
target failure
touch "$tmp/db/optional.sql"
refused 'unreviewed release contents'
rm "$tmp/db/optional.sql"
file="$tmp/db/002-scheduled-entries.sql"
echo '-- drift' >>"$file"
refused 'source checksum mismatch'
repin() { (cd "$tmp/db" && sha256sum *.sql > ../migrations/reviewed.sha256); }
cp db/002-scheduled-entries.sql "$file"
sed -i '2i END; BEGIN;' "$file"
repin
refused 'unsafe transaction boundary'
cp db/002-scheduled-entries.sql "$file"
sed -i "/^COMMIT;/i INSERT INTO accounts VALUES ('synthetic','USD'); SELECT 1/0;" "$file"
repin
if python "$runner" >"$tmp/out" 2>&1 && touch "$tmp/deployed"; then exit 1; fi
grep -Fxq "$failure" "$tmp/out"
test ! -e "$tmp/deployed"
test "$(sql failure -c "SELECT count(*) FROM accounts")" = 0
test "$(sql failure -c "SELECT to_regclass('scheduled_entries') IS NULL")" = t
test "$(sql failure -c 'SELECT version FROM schema_migrations')" = 1
# Force a ledger constraint error after successful DDL and DML.
sed "/^COMMIT;/i INSERT INTO accounts VALUES ('synthetic','USD'); ALTER TABLE schema_migrations ADD CHECK (version < 2);" \
  db/002-scheduled-entries.sql >"$file"
repin
refused "$failure"
test "$(sql failure -c 'SELECT count(*) FROM accounts')" = 0
test "$(sql failure -c "SELECT to_regclass('scheduled_entries') IS NULL")" = t
test "$(sql failure -c 'SELECT version FROM schema_migrations')" = 1
cp db/002-scheduled-entries.sql "$file"
cp migrations/reviewed.sha256 "$tmp/migrations/"
test "$(python "$runner")" = "Applied $((n - 1)) of $n migrations"
runner=migrations/run.py
test "$(python "$runner")" = "Applied 0 of $n migrations"
echo 'PASS core-only receipts, optional provisioning excluded on apply and repeat'
echo 'PASS failed SQL, data and history rollback, skipped deploy and clean retry'

target fresh
sql fresh -c 'CREATE TABLE unexpected(id integer)'
refused 'schema drift'
sql fresh -c "DROP TABLE unexpected; UPDATE schema_migrations SET checksum='bad' WHERE version=1"
refused 'invalid migration history'
sql fresh -c "UPDATE schema_migrations SET checksum='$(head -c64 migrations/reviewed.sha256)' WHERE version=1;
  INSERT INTO schema_migrations VALUES (999,'unknown','bad','bad')"
refused 'invalid migration history'
sql fresh -c 'DELETE FROM schema_migrations WHERE version IN (999,2)'
refused 'invalid migration history'
