#!/usr/bin/env bash
# Exercise both real CLIs on a new, loopback-only PostgreSQL 18 cluster.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'if [[ -n ${container:-} ]]; then docker rm -f "$container" >/dev/null; fi; rm -rf "$tmp"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -addext subjectAltName=IP:127.0.0.1 -keyout "$tmp/server.key" -out "$tmp/server.crt" 2>/dev/null
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
export MIGRATION_PASSWORD=$(openssl rand -hex 24)
export FIXTURE_RUNTIME_PASSWORD=$(openssl rand -hex 24)
container=$(docker run -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD -e MIGRATION_PASSWORD \
  -e FIXTURE_RUNTIME_PASSWORD \
  postgres:18.6-bookworm@sha256:f1ea2a1a4fb7b68d4836be1fdcb8a6466a89b072158bf9d97663600538c294c5 \
  -c log_statement=none -c log_min_error_statement=panic -c log_error_verbosity=terse \
  -c log_parameter_max_length_on_error=0)
docker cp "$tmp/server.key" "$container:/server.key"
docker cp "$tmp/server.crt" "$container:/server.crt"
docker exec "$container" chown postgres /server.key
docker exec "$container" chmod 600 /server.key
docker exec "$container" chmod 644 /server.crt
db=easywind_capability_test
sql() {
  docker exec -i "$container" psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d "$db" "$@"
}
for attempt in {1..60}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
docker exec -i "$container" psql -XqAt -v ON_ERROR_STOP=1 -U postgres <<'SQL'
ALTER SYSTEM SET ssl_cert_file = '/server.crt';
ALTER SYSTEM SET ssl_key_file = '/server.key';
ALTER SYSTEM SET ssl = on;
SELECT pg_reload_conf();
\getenv migrator_password MIGRATION_PASSWORD
CREATE ROLE finance_migrator LOGIN PASSWORD :'migrator_password';
CREATE DATABASE easywind_capability_test OWNER finance_migrator;
SQL
version=$(sql -c 'SHOW server_version_num')
test "$version" = 180006
echo "PostgreSQL server_version_num $version"
export MIGRATION_CA="$tmp/server.crt" MIGRATION_HOST=127.0.0.1 MIGRATION_DATABASE="$db"
mapping=$(docker port "$container" 5432/tcp)
[[ "$mapping" =~ ^127\.0\.0\.1:([0-9]+)$ ]]
export MIGRATION_PORT="${BASH_REMATCH[1]}"
export MIGRATION_EXPECTED_TARGET="finance_migrator@127.0.0.1:$MIGRATION_PORT/$db"
export SCOPED_DATABASE="$db" SCOPED_PORT="$MIGRATION_PORT" SCOPED_CA="$MIGRATION_CA"
export SCOPED_USER=postgres SCOPED_PASSWORD="$POSTGRES_PASSWORD"
export SCOPED_EXPECTED_TARGET="postgres@127.0.0.1:$SCOPED_PORT/$db"
runner=migrations/install_scoped.py
refused() {
  local expected=$1
  if python "$runner" >"$tmp/refusal" 2>&1; then
    echo "Unexpected install success when expecting $expected"
    exit 1
  fi
  if ! grep -Fxq "$expected" "$tmp/refusal"; then
    cat "$tmp/refusal"
    exit 1
  fi
  echo "PASS $expected"
}
assert_core_only() {
  test "$(sql -c "SELECT to_regnamespace('easywind_scope') IS NULL
    AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname LIKE 'easywind_%_definer')
    AND NOT EXISTS (SELECT FROM pg_policy)
    AND NOT EXISTS (SELECT FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relrowsecurity)
    AND NOT EXISTS (SELECT FROM public.accounts)
    AND NOT EXISTS (SELECT FROM public.checkpoints)")" = t
  test "$(python migrations/run.py)" = 'Applied 0 of 9 migrations'
}
refused 'complete reviewed core receipts required'
SCOPED_EXPECTED_TARGET="postgres@127.0.0.1:1/$db" refused 'scoped target refused'
failure='Scoped installation failed. Stop release and investigate privately.'
SCOPED_CA="$tmp/absent.crt" refused "$failure"
test "$(python migrations/run.py)" = 'Applied 9 of 9 migrations'
assert_core_only
echo 'PASS default core application and repeat leave scoped objects absent'

SCOPED_USER=finance_migrator SCOPED_PASSWORD="$MIGRATION_PASSWORD" \
  SCOPED_EXPECTED_TARGET="finance_migrator@127.0.0.1:$SCOPED_PORT/$db" \
  refused 'scoped installer role refused'
sql -c 'CREATE SCHEMA easywind_scope'
refused 'untracked scoped schema'
sql -c 'DROP SCHEMA easywind_scope; CREATE ROLE easywind_opening_definer NOLOGIN'
refused 'unsafe preexisting scoped state'
sql -c 'DROP ROLE easywind_opening_definer; CREATE POLICY untracked ON public.checkpoints USING (true)'
refused 'unsafe preexisting scoped state'
sql -c 'DROP POLICY untracked ON public.checkpoints'

cp -R db migrations "$tmp/"
runner="$tmp/migrations/install_scoped.py"
manifest="$tmp/migrations/scoped.sha256"
optional="$tmp/db/optional"
mv "$manifest" "$tmp/original-manifest"
refused 'scoped manifest missing'
tac "$tmp/original-manifest" >"$manifest"
refused 'scoped manifest mismatch'
cp "$tmp/original-manifest" "$manifest"
file="$optional/candidate-first-opening.sql"
mv "$file" "$tmp/original-file"
refused 'scoped SQL missing or linked'
cp "$tmp/original-file" "$file"
printf '\n-- unreviewed edit\n' >>"$file"
refused 'scoped SQL checksum mismatch'
cp "$tmp/original-file" "$file"
assert_core_only

# Test-only release input: fail in the final body, after the preceding bodies
# and opening DDL have run. Production checksums stay unchanged.
sed -i '/^COMMIT;/i SELECT 1/0;' "$file"
sed -i "\$s/^[0-9a-f]\{64\}/$(sha256sum "$file" | cut -d' ' -f1)/" "$manifest"
sed -i "s/^MANIFEST_SHA256 = .*/MANIFEST_SHA256 = \"$(sha256sum "$manifest" | cut -d' ' -f1)\"/" "$runner"
sed -i '/^    except Exception:/i\    except psycopg.errors.DivisionByZero:\n        sys.exit("disposable final-body failure")' "$runner"
refused 'disposable final-body failure'
assert_core_only
echo 'PASS failed partial attempt rolls back role creation, policies, RLS and receipt'

cp "$tmp/original-file" "$file"
cp "$tmp/original-manifest" "$manifest"
cp migrations/install_scoped.py "$runner"
printf 'SELECT 1/0;\n' >"$optional/unlisted-sentinel.sql"

# Prove this command joins the same database-specific lock as the core runner.
sql -c 'SELECT pg_advisory_lock(113,1); SELECT pg_sleep(60)' >/dev/null 2>&1 &
holder=$!
lock_count() {
  sql -c "SELECT count(*) FROM pg_locks JOIN pg_stat_ssl USING (pid)
    WHERE locktype='advisory' AND classid=113 AND objid=1 AND $1"
}
wait_locks() {
  for attempt in {1..100}; do
    if [[ $(lock_count "$1") == "$2" ]]; then return; fi
    sleep .1
  done
  exit 1
}
wait_locks granted 1
python "$runner" >"$tmp/a" &
a=$!
python "$runner" >"$tmp/b" &
b=$!
wait_locks 'NOT granted AND ssl' 2
sql -c "SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype='advisory'
  AND classid=113 AND objid=1 AND granted" >/dev/null
wait "$holder" || true
wait "$a"
wait "$b"
test "$(sort "$tmp/a" "$tmp/b")" = "$(printf 'Applied 0 of 6 scoped installation files\nApplied 6 of 6 scoped installation files')"
cat "$tmp/a" "$tmp/b"
echo 'PASS two verify-full TLS installs serialized with one apply and one no-op; unlisted SQL ignored'

runner=migrations/install_scoped.py
receipt_before=$(sql -c 'SELECT xmin, ctid, * FROM easywind_scope.install_receipt')
test "$(python "$runner")" = 'Applied 0 of 6 scoped installation files'
test "$(sql -c 'SELECT xmin, ctid, * FROM easywind_scope.install_receipt')" = "$receipt_before"
test "$(sql -c "SELECT checksum || '  ' || filename FROM schema_migrations ORDER BY version")" = "$(cat migrations/reviewed.sha256)"
test "$(python migrations/run.py 2>&1 || true)" = 'schema drift'
echo 'PASS repeat preserves the receipt tuple and original core ledger; core-only guard refuses scoped schema'

sql -c "UPDATE easywind_scope.install_receipt SET manifest_sha256='mismatch'"
refused 'scoped receipt mismatch'
sql -c "UPDATE easywind_scope.install_receipt SET manifest_sha256='$(sha256sum migrations/scoped.sha256 | cut -d' ' -f1)'"
sql -c 'GRANT EXECUTE ON FUNCTION public.candidate_record_first_opening(numeric) TO PUBLIC'
refused 'scoped receipt mismatch'
sql -c 'REVOKE EXECUTE ON FUNCTION public.candidate_record_first_opening(numeric) FROM PUBLIC'
test "$(python "$runner")" = 'Applied 0 of 6 scoped installation files'

test "$(sql -c "SELECT NOT EXISTS (SELECT FROM public.accounts)
  AND NOT EXISTS (SELECT FROM public.checkpoints)
  AND NOT EXISTS (SELECT FROM easywind_scope.capability)
  AND (SELECT count(*) FROM pg_roles WHERE rolname LIKE 'easywind_%_definer'
    AND NOT (rolcanlogin OR rolinherit OR rolsuper OR rolcreaterole OR rolcreatedb
      OR rolreplication OR rolbypassrls)) = 4
  AND NOT EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid IN (m.roleid,m.member)
    WHERE r.rolname LIKE 'easywind_%_definer')
  AND NOT EXISTS (
    SELECT FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
      WHERE n.nspname IN ('easywind_scope','public') AND a.grantee = 0
    UNION ALL SELECT FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE c.relnamespace IN ('easywind_scope'::regnamespace,'public'::regnamespace) AND a.grantee = 0
    UNION ALL SELECT FROM pg_proc p
      CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f',p.proowner))) a
      WHERE p.pronamespace IN ('easywind_scope'::regnamespace,'public'::regnamespace) AND a.grantee = 0
  )")" = t
echo 'PASS isolated definer roles, no PUBLIC grants, account, opening checkpoint or capability rows'

sql <<'SQL'
\getenv runtime_password FIXTURE_RUNTIME_PASSWORD
CREATE ROLE scoped_read LOGIN PASSWORD :'runtime_password';
CREATE ROLE scoped_edit LOGIN PASSWORD :'runtime_password';
CREATE ROLE scoped_forecast LOGIN PASSWORD :'runtime_password';
CREATE ROLE scoped_import LOGIN PASSWORD :'runtime_password';
CREATE ROLE scoped_opening LOGIN PASSWORD :'runtime_password';
SQL
for runtime in scoped_read scoped_edit scoped_forecast scoped_import scoped_opening; do
  SCOPED_USER="$runtime" SCOPED_PASSWORD="$FIXTURE_RUNTIME_PASSWORD" \
    SCOPED_EXPECTED_TARGET="$runtime@127.0.0.1:$SCOPED_PORT/$db" refused 'scoped installer role refused'
done
python - <<'PYTEST'
import os
import psycopg

checks = {
    "scoped_read": "SELECT * FROM public.scheduled_entries",
    "scoped_edit": "SELECT public.candidate_edit_scheduled_entry(NULL,NULL,NULL,NULL,NULL)",
    "scoped_forecast": "SELECT public.candidate_forecast_snapshot(NULL,NULL,NULL,NULL,NULL)",
    "scoped_import": "SELECT public.candidate_stage_csv_period(NULL,NULL,NULL,NULL,NULL,NULL)",
    "scoped_opening": "SELECT public.candidate_record_first_opening(NULL)",
}
for role, surface in checks.items():
    with psycopg.connect(host="127.0.0.1", port=os.environ["SCOPED_PORT"], user=role,
                         dbname=os.environ["SCOPED_DATABASE"],
                         password=os.environ["FIXTURE_RUNTIME_PASSWORD"], sslmode="verify-full",
                         sslrootcert=os.environ["SCOPED_CA"], autocommit=True) as conn:
        for statement in (surface, "DELETE FROM easywind_scope.capability",
                          "DELETE FROM easywind_scope.install_receipt", "CREATE TABLE public.probe(i int)"):
            try:
                conn.execute(statement)
            except psycopg.errors.InsufficientPrivilege:
                continue
            raise AssertionError(f"Unexpected access for {role}: {statement}")
        print(f"PASS {role} has no implicit runtime, metadata, receipt or DDL access")
PYTEST
test "$(python "$runner")" = 'Applied 0 of 6 scoped installation files'
