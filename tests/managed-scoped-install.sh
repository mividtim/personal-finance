#!/usr/bin/env bash
# Exercise the offline bootstrap on a fresh PostgreSQL 18 TLS cluster.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'if [[ -n ${container:-} ]]; then docker rm -f "$container" >/dev/null; fi; rm -rf "$tmp"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -addext subjectAltName=IP:127.0.0.1 -keyout "$tmp/server.key" -out "$tmp/server.crt" 2>/dev/null
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
export MIGRATION_PASSWORD=$(openssl rand -hex 24)
export MANAGED_SCOPED_PASSWORD=$(openssl rand -hex 24)
export FIXTURE_RUNTIME_PASSWORD=$(openssl rand -hex 24)
container=$(docker run -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD -e MIGRATION_PASSWORD \
  -e MANAGED_SCOPED_PASSWORD -e FIXTURE_RUNTIME_PASSWORD \
  postgres:18.6-bookworm@sha256:f1ea2a1a4fb7b68d4836be1fdcb8a6466a89b072158bf9d97663600538c294c5 \
  -c log_statement=none -c log_min_error_statement=panic -c log_error_verbosity=terse \
  -c log_parameter_max_length=0 -c log_parameter_max_length_on_error=0)
docker cp "$tmp/server.key" "$container:/server.key"
docker cp "$tmp/server.crt" "$container:/server.crt"
docker exec "$container" chown postgres /server.key
docker exec "$container" chmod 600 /server.key
docker exec "$container" chmod 644 /server.crt
db=easywind_managed_test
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
\getenv operator_password MANAGED_SCOPED_PASSWORD
CREATE ROLE fixture_offline_provisioner LOGIN NOINHERIT CREATEROLE;
SET ROLE fixture_offline_provisioner;
CREATE ROLE finance_migrator LOGIN PASSWORD :'migrator_password';
CREATE ROLE easywind_scoped_operator LOGIN NOINHERIT CREATEROLE PASSWORD :'operator_password';
GRANT finance_migrator TO easywind_scoped_operator WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;
RESET ROLE;
CREATE DATABASE easywind_managed_test OWNER finance_migrator;
SQL
version=$(sql -c 'SHOW server_version_num')
test "$version" = 180006
echo "PostgreSQL server_version_num $version"

mapping=$(docker port "$container" 5432/tcp)
[[ "$mapping" =~ ^127\.0\.0\.1:([0-9]+)$ ]]
export MIGRATION_PORT="${BASH_REMATCH[1]}" MIGRATION_HOST=127.0.0.1
export MIGRATION_DATABASE="$db" MIGRATION_CA="$tmp/server.crt"
export MIGRATION_EXPECTED_TARGET="finance_migrator@127.0.0.1:$MIGRATION_PORT/$db"
export MANAGED_SCOPED_USER=easywind_scoped_operator MANAGED_SCOPED_OFFLINE_PROVISIONER=fixture_offline_provisioner
export MANAGED_SCOPED_PORT="$MIGRATION_PORT" MANAGED_SCOPED_HOST="$MIGRATION_HOST"
export MANAGED_SCOPED_DATABASE="$db" MANAGED_SCOPED_CA="$MIGRATION_CA"
export MANAGED_SCOPED_EXPECTED_TARGET="$MANAGED_SCOPED_USER@127.0.0.1:$MANAGED_SCOPED_PORT/$db"
runner=migrations/install_managed_scoped.py

refused() {
  local expected=$1
  if python "$runner" >"$tmp/refusal" 2>&1 || ! grep -Fxq "$expected" "$tmp/refusal"; then
    echo "Expected refusal: $expected"
    cat "$tmp/refusal"
    exit 1
  fi
  echo "PASS $expected"
}
assert_clean() {
  test "$(sql -c "SELECT to_regnamespace('easywind_scope') IS NULL
    AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname LIKE 'easywind_%_definer')
    AND NOT EXISTS (SELECT FROM pg_policy)
    AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity)
    AND NOT EXISTS (SELECT FROM public.accounts)
    AND NOT EXISTS (SELECT FROM public.checkpoints)
    AND has_schema_privilege('public', 'public', 'USAGE')
    AND has_function_privilege('public', 'public.stage_csv_period(text,text,date,date,numeric,numeric,jsonb)', 'EXECUTE')")" = t
  test "$(sql -c 'SELECT xmin, ctid, * FROM public.schema_migrations ORDER BY version')" = "$core_before"
  test "$(python migrations/run.py)" = 'Applied 0 of 9 migrations'
}

assert_core_membership_refusals() {
  local phase=$1 schema_before
  schema_before=$(docker exec "$container" pg_dump -U postgres -d "$db" --schema-only --restrict-key=FixtureSchema)
  sql -c 'CREATE ROLE fixture_untrusted LOGIN'
  sql -c 'GRANT finance_migrator TO fixture_untrusted WITH ADMIN FALSE, INHERIT FALSE, SET TRUE'
  refused 'managed scoped membership refused'
  sql -c 'REVOKE finance_migrator FROM fixture_untrusted; GRANT finance_migrator TO fixture_untrusted WITH ADMIN TRUE, INHERIT FALSE, SET FALSE'
  refused 'managed scoped membership refused'
  sql -c 'REVOKE finance_migrator FROM fixture_untrusted; GRANT fixture_untrusted TO finance_migrator WITH ADMIN FALSE, INHERIT TRUE, SET FALSE'
  refused 'managed scoped membership refused'
  sql -c 'DROP ROLE fixture_untrusted'
  sql -c 'GRANT finance_migrator TO fixture_offline_provisioner WITH ADMIN TRUE, INHERIT FALSE, SET TRUE'
  refused 'managed scoped membership refused'
  sql -c 'REVOKE SET OPTION FOR finance_migrator FROM fixture_offline_provisioner'
  sql -c 'GRANT finance_migrator TO easywind_scoped_operator WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY postgres'
  refused 'managed scoped core SET grant refused'
  sql -c 'REVOKE finance_migrator FROM easywind_scoped_operator GRANTED BY postgres'
  test "$(docker exec "$container" pg_dump -U postgres -d "$db" --schema-only --restrict-key=FixtureSchema)" = "$schema_before"
  test "$(sql -c 'SELECT xmin, ctid, * FROM public.schema_migrations ORDER BY version')" = "$core_before"
  if [[ "$phase" == repeat ]]; then
    test "$(sql -c 'SELECT xmin, ctid, * FROM easywind_scope.managed_install_receipt')" = "$receipt_before"
  fi
  echo "PASS $phase preflight refused unexpected core memberships and preserved schema and receipts"
}

failure='Managed scoped installation failed. Stop release and investigate privately.'
refused 'managed scoped core ownership or receipts refused'
MANAGED_SCOPED_HOST=ep-fictional-pooler.us-east-2.aws.neon.tech MANAGED_SCOPED_PORT=5432 \
  MANAGED_SCOPED_EXPECTED_TARGET="$MANAGED_SCOPED_USER@ep-fictional-pooler.us-east-2.aws.neon.tech:5432/$db" \
  refused 'managed scoped target refused'
MANAGED_SCOPED_EXPECTED_TARGET="$MANAGED_SCOPED_USER@127.0.0.1:1/$db" refused 'managed scoped target refused'
MANAGED_SCOPED_CA="$tmp/absent.crt" refused "$failure"
MANAGED_SCOPED_USER=finance_migrator \
  MANAGED_SCOPED_EXPECTED_TARGET="finance_migrator@127.0.0.1:$MANAGED_SCOPED_PORT/$db" \
  refused 'managed scoped target refused'
test "$(python migrations/run.py)" = 'Applied 9 of 9 migrations'
core_before=$(sql -c 'SELECT xmin, ctid, * FROM public.schema_migrations ORDER BY version')
assert_clean

sql -c 'ALTER ROLE easywind_scoped_operator SUPERUSER'
refused 'managed scoped role refused'
sql -c 'ALTER ROLE easywind_scoped_operator NOSUPERUSER BYPASSRLS'
refused 'managed scoped role refused'
sql -c 'ALTER ROLE easywind_scoped_operator NOBYPASSRLS; CREATE ROLE fixture_untrusted; GRANT easywind_scoped_operator TO fixture_untrusted WITH ADMIN TRUE, INHERIT FALSE, SET FALSE'
refused 'managed scoped membership refused'
sql -c 'DROP ROLE fixture_untrusted'
MANAGED_SCOPED_OFFLINE_PROVISIONER= refused 'managed scoped core SET grant refused'
sql -c 'SET ROLE fixture_offline_provisioner; REVOKE SET OPTION FOR finance_migrator FROM easywind_scoped_operator'
refused 'managed scoped core SET grant refused'
sql -c 'SET ROLE fixture_offline_provisioner; GRANT finance_migrator TO easywind_scoped_operator WITH ADMIN FALSE, INHERIT FALSE, SET TRUE'
assert_core_membership_refusals initial
sql -c 'CREATE SCHEMA easywind_scope AUTHORIZATION finance_migrator'
refused 'untracked managed scoped schema'
sql -c 'DROP SCHEMA easywind_scope; CREATE ROLE easywind_opening_definer'
refused 'unsafe preexisting scoped state'
sql -c 'DROP ROLE easywind_opening_definer; GRANT USAGE ON SCHEMA public TO easywind_scoped_operator'
refused 'unsafe preexisting scoped state'
sql -c 'REVOKE USAGE ON SCHEMA public FROM easywind_scoped_operator; ALTER TABLE public.checkpoints FORCE ROW LEVEL SECURITY'
refused 'managed scoped forced RLS refused'
sql -c "ALTER TABLE public.checkpoints NO FORCE ROW LEVEL SECURITY; INSERT INTO public.accounts VALUES ('fixture', 'USD')"
refused 'scoped install requires empty core data'
sql -c "DELETE FROM public.accounts WHERE id = 'fixture'"
assert_clean

# Mutate only disposable copies. Re-pin just the failure fixture to reach real
# SQL in the final body, after all four role creations and ownership transfers.
cp -R db migrations "$tmp/"
rm -rf "$tmp/migrations/__pycache__"
export PYTHONDONTWRITEBYTECODE=1
runner="$tmp/migrations/install_managed_scoped.py"
printf '\n' >>"$tmp/migrations/reviewed.sha256"
refused 'managed core manifest mismatch'
cp migrations/reviewed.sha256 "$tmp/migrations/reviewed.sha256"
manifest="$tmp/migrations/scoped.sha256"
tac migrations/scoped.sha256 >"$manifest"
refused 'scoped manifest mismatch'
cp migrations/scoped.sha256 "$manifest"
file="$tmp/db/optional/candidate-first-opening.sql"
printf '\n-- unreviewed edit\n' >>"$file"
refused 'scoped SQL checksum mismatch'
cp db/optional/candidate-first-opening.sql "$file"
sed -i '/^COMMIT;/i SELECT 1/0;' "$file"
sed -i "\$s/^[0-9a-f]\{64\}/$(sha256sum "$file" | cut -d' ' -f1)/" "$manifest"
sed -i "s/^MANIFEST_SHA256 = .*/MANIFEST_SHA256 = \"$(sha256sum "$manifest" | cut -d' ' -f1)\"/" \
  "$tmp/migrations/install_scoped.py"
sed -i '/^    except Exception:/i\    except psycopg.errors.DivisionByZero:\n        sys.exit("disposable final-body failure")' "$runner"
refused 'disposable final-body failure'
assert_clean
echo 'PASS final-body failure rolled back role grants, wrapper transfers, RLS and ACLs with core history intact'

runner=migrations/install_managed_scoped.py
sql -c 'SELECT pg_advisory_lock(113,1); SELECT pg_sleep(60)' >/dev/null 2>&1 &
holder=$!
for attempt in {1..100}; do
  if [[ $(sql -c "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND classid=113 AND objid=1 AND granted") == 1 ]]; then break; fi
  sleep .1
done
python "$runner" >"$tmp/applied" &
installer=$!
observed=
for attempt in {1..100}; do
  observed=$(sql -c "SELECT a.usename, r.rolsuper, s.ssl FROM pg_locks l
    JOIN pg_stat_activity a USING (pid) JOIN pg_stat_ssl s USING (pid)
    JOIN pg_roles r ON a.usename = r.rolname
    WHERE l.locktype='advisory' AND l.classid=113 AND l.objid=1 AND NOT l.granted
    AND a.application_name='easywind_managed_scoped'")
  if [[ "$observed" == 'easywind_scoped_operator|f|t' ]]; then break; fi
  sleep .1
done
test "$observed" = 'easywind_scoped_operator|f|t'
echo "PASS observed TLS bootstrap waiting on core advisory lock as $observed (role|superuser|TLS)"
sql -c "SELECT pg_terminate_backend(pid) FROM pg_locks
  WHERE locktype='advisory' AND classid=113 AND objid=1 AND granted" >/dev/null
wait "$holder" || true
wait "$installer"
test "$(cat "$tmp/applied")" = 'Applied 6 of 6 managed scoped installation files'
cat "$tmp/applied"

receipt_before=$(sql -c 'SELECT xmin, ctid, * FROM easywind_scope.managed_install_receipt')
assert_core_membership_refusals repeat
test "$(python "$runner")" = 'Applied 0 of 6 managed scoped installation files'
test "$(sql -c 'SELECT xmin, ctid, * FROM easywind_scope.managed_install_receipt')" = "$receipt_before"
test "$(sql -c 'SELECT xmin, ctid, * FROM public.schema_migrations ORDER BY version')" = "$core_before"
test "$(sql -c 'SELECT manifest_sha256 FROM easywind_scope.managed_install_receipt')" = "$(sha256sum migrations/scoped.sha256 | cut -d' ' -f1)"
test "$(python migrations/run.py 2>&1 || true)" = 'schema drift'
echo 'PASS verified manifest and pre-provisioning repeat preserve both receipts; core-only runner reports drift'
sql -c "UPDATE easywind_scope.managed_install_receipt SET core_hash = 'mismatch'"
refused 'managed scoped receipt mismatch'
sql -c 'UPDATE easywind_scope.managed_install_receipt SET core_hash = (SELECT schema_hash FROM public.schema_migrations WHERE version = 9)'
sql -c 'GRANT EXECUTE ON FUNCTION public.candidate_record_first_opening(numeric) TO PUBLIC'
refused 'managed scoped receipt mismatch'
sql -c 'REVOKE EXECUTE ON FUNCTION public.candidate_record_first_opening(numeric) FROM PUBLIC'
sql -c 'GRANT easywind_opening_definer TO finance_migrator WITH ADMIN FALSE, INHERIT FALSE, SET TRUE'
refused 'managed scoped membership refused'
sql -c 'REVOKE easywind_opening_definer FROM finance_migrator'
test "$(python "$runner")" = 'Applied 0 of 6 managed scoped installation files'

sql <<'SQL'
\getenv runtime_password FIXTURE_RUNTIME_PASSWORD
CREATE ROLE fixture_read LOGIN NOINHERIT PASSWORD :'runtime_password';
CREATE ROLE fixture_edit LOGIN NOINHERIT PASSWORD :'runtime_password';
CREATE ROLE fixture_forecast LOGIN NOINHERIT PASSWORD :'runtime_password';
CREATE ROLE fixture_import LOGIN NOINHERIT PASSWORD :'runtime_password';
CREATE ROLE fixture_opening LOGIN NOINHERIT PASSWORD :'runtime_password';
SQL
python tests/managed-scoped-runtime.py
refused 'scoped install requires empty core data'
