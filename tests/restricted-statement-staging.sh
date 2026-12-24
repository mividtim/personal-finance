#!/usr/bin/env bash
# Only operate on a fresh, isolated container started here.
set -euo pipefail
work=$(mktemp -d)
container=$(docker run -d --rm --network none -e POSTGRES_USER=fixture_admin \
  -e POSTGRES_DB=easywind_synthetic -e POSTGRES_PASSWORD=disposable-ci-only postgres:18.6-bookworm)
trap 'docker stop "$container" >/dev/null; rm -rf "$work"' EXIT
for attempt in {1..60}; do
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -U fixture_admin -d easywind_synthetic; then break; fi
  sleep 1
done
pg() {
  docker exec -i "$container" psql -XqAt -v ON_ERROR_STOP=1 -v VERBOSITY=terse -d easywind_synthetic "$@"
}
owner() { pg -U fixture_admin "$@"; }
probe() { pg -U import_probe "$@"; }
app() { pg -U postgres "$@"; }
owner -c 'SELECT version()'
test "$(owner -c 'SHOW server_version_num')" = 180006
for migration in db/00[1-9]*.sql; do owner < "$migration"; done
owner -c 'CREATE ROLE postgres LOGIN NOINHERIT'
owner < tests/restricted-pg18-role.sql
owner < db/optional/candidate-scope.sql
owner <<'SQL'
CREATE ROLE import_probe LOGIN NOINHERIT;
ALTER TABLE public.workbook_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.csv_period_batches ENABLE ROW LEVEL SECURITY;
GRANT CONNECT ON DATABASE easywind_synthetic TO import_probe;
GRANT USAGE ON SCHEMA public TO import_probe;
ALTER ROLE import_probe SET log_statement = 'none';
ALTER ROLE import_probe SET log_duration = 'off';
ALTER ROLE import_probe SET log_min_duration_statement = '-1';
ALTER ROLE import_probe SET log_min_duration_sample = '-1';
ALTER ROLE import_probe SET log_transaction_sample_rate = '0';
ALTER ROLE import_probe SET log_parameter_max_length = '0';
ALTER ROLE import_probe SET log_parameter_max_length_on_error = '0';
ALTER ROLE import_probe SET log_error_verbosity = 'terse';
ALTER ROLE import_probe SET log_min_error_statement = 'panic';
INSERT INTO accounts VALUES ('fictional-checking','USD'), ('other','USD');
INSERT INTO checkpoints VALUES
  ('fictional-checking','2034-02-28',9007199254740993,false),
  ('fictional-checking','2034-04-30',42,false),
  ('other','2034-02-28',9007199254740993,false);
INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day)
  VALUES ('import_probe','import','fictional-checking','2034-01-01','2034-12-31');
SQL
app_rights() {
  app <<'SQL'
SELECT current_user, session_user;
SELECT oid::regprocedure FROM pg_proc WHERE pronamespace='public'::regnamespace
  AND has_function_privilege(oid,'EXECUTE') ORDER BY oid;
SELECT table_name,column_name,privilege_type FROM information_schema.column_privileges
  WHERE table_schema='public' ORDER BY 1,2,3;
SQL
}
# Inject one unexpected ACL at a time using the existing synthetic login.
# Each failed install must leave the prior grants and role policies intact.
provision_state() {
  owner <<'SQL'
SELECT oid, proacl FROM pg_proc WHERE pronamespace='public'::regnamespace ORDER BY oid;
SELECT oid, defaclacl FROM pg_default_acl ORDER BY oid;
SELECT oid, polroles FROM pg_policy ORDER BY oid;
SELECT to_regrole('easywind_csv_period_definer') IS NULL;
SQL
}
reject_install() {
  local prior
  prior=$(provision_state)
  if owner < db/optional/candidate-statement-import.sql >"$work/out" 2>"$work/err"; then
    echo 'Unexpected statement import provisioning' >&2
    exit 1
  fi
  grep -Fq 'Unexpected statement import function privileges' "$work/err"
  test "$(provision_state)" = "$prior"
}
prior_rights=$(app_rights)
owner -c 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO import_probe'
reject_install
owner -c 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM import_probe'
for operation in 'public.stage_csv_period(text,text,date,date,numeric,numeric,jsonb)' \
                 'public.approve_statement_close(text,date,date,text,text,numeric)'; do
  owner -c "GRANT EXECUTE ON FUNCTION $operation TO import_probe"
  reject_install
  owner -c "REVOKE EXECUTE ON FUNCTION $operation FROM import_probe"
done
echo 'Named default and both native grants refused with provisioning rolled back.'
owner < db/optional/candidate-statement-import.sql
test "$(probe -c 'SELECT session_user = current_user AND session_user = $$import_probe$$')" = t
test "$(owner -c "SELECT NOT rolcanlogin AND NOT rolbypassrls AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication AND NOT EXISTS (SELECT FROM pg_auth_members WHERE roleid=pg_roles.oid OR member=pg_roles.oid) FROM pg_roles WHERE rolname='easywind_csv_period_definer'")" = t
rows='[[2,"2034-03-01","fictional-checking","PER109_CANARY_CREDIT","53"],[4,"2034-03-31","fictional-checking","PER109_CANARY_DEBIT","-3"]]'
stage_as() {
  local login=$1
  shift
  pg -U "$login" -v "batch=$1" -v "start=$2" -v "end=$3" -v "opening=$4" -v "closing=$5" -v "rows=$6" <<'SQL'
SELECT public.candidate_stage_csv_period($1,$2,$3,$4,$5,$6)
\bind :batch :start :end :opening :closing :rows
\g
SQL
}
stage() { stage_as import_probe "$@"; }
march() { stage "$1" 2034-03-01 2034-03-31 9007199254740993 "$2" "$3"; }
clean_log() {
  if grep -Eq 'PER(109|131)_CANARY_' "$@"; then echo 'Synthetic marker leaked' >&2; exit 1; fi
}
refuse() {
  local message=$1
  shift
  if "$@" >"$work/out" 2>"$work/err"; then
    echo "Unexpected acceptance at line ${BASH_LINENO[0]}" >&2
    exit 1
  fi
  clean_log "$work/out" "$work/err"
  grep -Fq -- "$message" "$work/err" || { echo "Unexpected refusal at line ${BASH_LINENO[0]}" >&2; exit 1; }
}
refuse 'permission denied' march march 9007199254741043 "$rows"
owner -c 'GRANT EXECUTE ON FUNCTION public.candidate_stage_csv_period(text,date,date,numeric,numeric,jsonb) TO import_probe'
test "$(app_rights)" = "$prior_rights"
test "$(probe -c "SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace AND has_function_privilege(oid,'EXECUTE')")" = candidate_stage_csv_period
test "$(probe -c "SELECT count(*) FROM information_schema.column_privileges WHERE table_schema='public'")" = 0
for relation in accounts transfers postings workbook_entries checkpoints statement_close_provenance csv_period_batches; do
  refuse 'permission denied' probe -c "SELECT * FROM public.$relation LIMIT 1"
  if [[ $relation != postings ]]; then
    refuse 'permission denied' probe -c "DELETE FROM public.$relation WHERE false"
  fi
done
refuse 'permission denied' probe -c "SELECT public.stage_csv_period('other','march','2034-03-01','2034-03-31',0,0,'[]')"
refuse 'permission denied' probe -c "SELECT public.approve_statement_close('other','2034-03-01','2034-03-31','test','march',0)"
refuse 'permission denied' probe -c 'UPDATE public.checkpoints SET needs_review=false WHERE false'
refuse 'permission denied' probe -c 'INSERT INTO public.workbook_entries DEFAULT VALUES'
refuse 'permission denied' app -c "SELECT public.candidate_stage_csv_period('march','2034-03-01','2034-03-31',0,0,'[]')"
refuse 'permission denied' probe -c 'SET ROLE easywind_csv_period_definer'
refuse 'permission denied' probe -c 'CREATE TABLE public.import_unexpected (x integer)'
refuse 'permission denied' probe -c "SET log_statement TO 'all'"
owner -c "ALTER ROLE import_probe SET log_error_verbosity = 'default'"
refuse 'Candidate statement import unavailable' march march 0 '[]'
owner -c "ALTER ROLE import_probe SET log_error_verbosity = 'terse'"
expect_march() {
  march march 9007199254741043 "$rows" >"$work/out" 2>"$work/err" || {
    clean_log "$work/err"
    echo "Expected $1" >&2
    exit 1
  }
  clean_log "$work/out" "$work/err"
  test "$(cat "$work/out")" = "$1"
}
expect_march accepted
test "$(app -c "SELECT period_end,approved_balance,needs_review FROM read_statement_closes('fictional-checking')")" = '2034-03-31|9007199254741043|f'
test "$(owner -c 'SELECT (SELECT count(*) FROM workbook_entries), (SELECT count(*) FROM csv_period_batches), (SELECT count(*) FROM statement_close_provenance)')" = '2|1|1'
test "$(owner -c "SELECT account,source_row,delta FROM workbook_entries ORDER BY source_row")" = $'fictional-checking|2|53\nfictional-checking|4|-3'
test "$(owner -c "SELECT needs_review FROM checkpoints WHERE through_day='2034-04-30'")" = t
test "$(app -c "SELECT count(*) FROM checkpoints WHERE account='other'")" = 0
snapshot() {
  owner <<'SQL'
SELECT md5(jsonb_build_array(
  (SELECT jsonb_agg(to_jsonb(w) ORDER BY workbook,sheet,source_row) FROM workbook_entries w),
  (SELECT jsonb_agg(to_jsonb(c) ORDER BY account,through_day) FROM checkpoints c),
  (SELECT jsonb_agg(to_jsonb(p) ORDER BY account,period_end) FROM statement_close_provenance p),
  (SELECT jsonb_agg(to_jsonb(b) ORDER BY account,batch_key) FROM csv_period_batches b))::text);
SQL
}
before=$(snapshot)
expect_march replayed
refuse 'Candidate statement import rejected' march input 9007199254741043 "${rows//fictional-checking/other}"
refuse 'Candidate statement import rejected' march input 9007199254741044 "$rows"
refuse 'Candidate statement import rejected' march input 9007199254741043 "${rows/2034-03-01/2034-02-30}"
refuse 'Candidate statement import rejected' march input 9007199254741043 "${rows/53/53.0}"
refuse 'Candidate statement import rejected' march input 9007199254741043 "$(printf %s "$rows" | sed 's/\[4,/[2,/')"
refuse 'Candidate statement import rejected' march input 9007199254741099 \
  '[[2,"2034-03-01","fictional-checking","PER109_CANARY_DUPLICATE","53"],[3,"2034-03-01","fictional-checking","PER109_CANARY_DUPLICATE","53"]]'
refuse 'Candidate statement import rejected' stage input 2034-03-01 2034-06-01 9007199254740993 9007199254741043 "$rows"
refuse 'Candidate statement import rejected' stage input 2035-03-01 2035-03-31 0 0 "$rows"
refuse 'Candidate statement import conflict' march march 9007199254741043 "${rows/PER109_CANARY_CREDIT/PER109_CANARY_CHANGED}"
test "$(snapshot)" = "$before"
# A nontransactional sequence proves the insert was reached even after rollback.
owner <<'SQL'
UPDATE checkpoints SET needs_review=false WHERE through_day='2034-04-30';
CREATE SEQUENCE late_insert_seen;
CREATE FUNCTION observe_late_insert() RETURNS trigger LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM nextval('public.late_insert_seen');
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION observe_late_insert() FROM PUBLIC;
CREATE TRIGGER observe_late AFTER INSERT ON workbook_entries
  FOR EACH ROW EXECUTE FUNCTION observe_late_insert();
SQL
before=$(snapshot)
refuse 'Candidate statement import conflict' stage april 2034-04-01 2034-04-30 9007199254741043 9007199254741044 \
  '[[2,"2034-04-01","fictional-checking","PER109_CANARY_LATE","1"]]'
test "$(snapshot)" = "$before"
test "$(owner -c 'SELECT is_called FROM late_insert_seen')" = t
docker logs "$container" >"$work/server" 2>&1
grep -Fq 'Candidate statement import conflict' "$work/server"
clean_log "$work/server"
echo 'Restricted login, app isolation, exact-cent import, replay, refusals, late rollback and log canaries passed.'

# Exercise two separately provisioned sessions using disjoint non-fixture windows.
owner <<'SQL'
CREATE ROLE import_river LOGIN NOINHERIT;
CREATE ROLE import_harbor LOGIN NOINHERIT;
CREATE ROLE import_absent LOGIN NOINHERIT;
GRANT CONNECT ON DATABASE easywind_synthetic TO import_river, import_harbor, import_absent;
GRANT USAGE ON SCHEMA public TO import_river, import_harbor, import_absent;
GRANT EXECUTE ON FUNCTION public.candidate_stage_csv_period(text,date,date,numeric,numeric,jsonb)
  TO import_river, import_harbor, import_absent;
ALTER DATABASE easywind_synthetic SET log_statement = 'none';
ALTER DATABASE easywind_synthetic SET log_duration = 'off';
ALTER DATABASE easywind_synthetic SET log_min_duration_statement = '-1';
ALTER DATABASE easywind_synthetic SET log_min_duration_sample = '-1';
ALTER DATABASE easywind_synthetic SET log_transaction_sample_rate = '0';
ALTER DATABASE easywind_synthetic SET log_parameter_max_length = '0';
ALTER DATABASE easywind_synthetic SET log_parameter_max_length_on_error = '0';
ALTER DATABASE easywind_synthetic SET log_error_verbosity = 'terse';
ALTER DATABASE easywind_synthetic SET log_min_error_statement = 'panic';
INSERT INTO accounts VALUES ('synthetic-river','USD'), ('synthetic-harbor','USD');
INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day) VALUES
  ('import_river','import','synthetic-river','2041-03-31','2041-06-15'),
  ('import_harbor','import','synthetic-harbor','2052-06-01','2052-07-31');
INSERT INTO checkpoints VALUES
  ('synthetic-river','2041-03-30',9007199254740993,false),
  ('synthetic-river','2054-01-01',9007199254741000,false),
  ('synthetic-harbor','2052-05-31',200,false),
  ('synthetic-harbor','2054-01-01',300,false);
SELECT approve_statement_close('synthetic-river','2054-01-02','2054-01-02','test','later',9007199254741000);
SELECT approve_statement_close('synthetic-harbor','2054-01-02','2054-01-02','test','other',300);
SQL
river_rows='[[2,"2041-04-01","synthetic-river","PER109_CANARY_RIVER","7"]]'
harbor_rows='[[2,"2052-06-01","synthetic-harbor","PER109_CANARY_HARBOR","-3"]]'
river() { stage_as "$1" bounded 2041-03-31 2041-05-31 9007199254740993 9007199254741000 "$2"; }
before=$(snapshot)
refuse 'Candidate statement import unavailable' river import_absent "$river_rows"
refuse 'Candidate statement import rejected' river import_harbor "$river_rows"
refuse 'Candidate statement import rejected' river import_river "${river_rows//synthetic-river/synthetic-harbor}"
refuse 'Candidate statement import rejected' stage_as import_river bounded 2041-03-31 2041-06-01 \
  9007199254740993 9007199254741000 "$river_rows"
refuse 'Candidate statement import rejected' stage_as import_river bounded 2041-03-30 2041-05-30 \
  9007199254740993 9007199254741000 "$river_rows"
owner -c 'ALTER TABLE public.csv_period_batches DISABLE ROW LEVEL SECURITY'
refuse 'Candidate statement import unavailable' river import_river "$river_rows"
owner -c 'ALTER TABLE public.csv_period_batches ENABLE ROW LEVEL SECURITY'
owner -c 'ALTER POLICY candidate_statement_import ON public.csv_period_batches WITH CHECK (true)'
refuse 'Candidate statement import unavailable' river import_river "$river_rows"
owner -c "ALTER POLICY candidate_statement_import ON public.csv_period_batches WITH CHECK (
  easywind_scope.allows('import', account, period_start) AND easywind_scope.allows('import', account, period_end))"
owner -c 'DROP POLICY candidate_statement_import ON public.csv_period_batches'
refuse 'Candidate statement import unavailable' river import_river "$river_rows"
owner -c "CREATE POLICY candidate_statement_import ON public.csv_period_batches TO easywind_csv_period_definer
  USING (easywind_scope.allows('import', account)) WITH CHECK (
  easywind_scope.allows('import', account, period_start) AND easywind_scope.allows('import', account, period_end))"
test "$(snapshot)" = "$before"

test "$(river import_river "$river_rows")" = accepted
test "$(owner -c "SELECT account,needs_review FROM checkpoints WHERE through_day='2054-01-02' ORDER BY account")" = $'synthetic-harbor|f\nsynthetic-river|t'
test "$(stage_as import_harbor bounded 2052-06-01 2052-07-31 200 197 "$harbor_rows")" = accepted
test "$(owner -c "SELECT account,closing FROM csv_period_batches WHERE batch_key='bounded' ORDER BY account")" = $'synthetic-harbor|197\nsynthetic-river|9007199254741000'
before=$(snapshot)
test "$(river import_river "$river_rows")" = replayed
test "$(stage_as import_harbor bounded 2052-06-01 2052-07-31 200 197 "$harbor_rows")" = replayed
test "$(snapshot)" = "$before"

# Construct oversized inputs within the disposable DB to avoid shell argument limits.
refuse 'Candidate statement import rejected' pg -U import_river -c "
  SELECT candidate_stage_csv_period('limit','2041-04-01','2041-05-31',0,0,
    (SELECT jsonb_agg(i) FROM generate_series(1,401) i))"
refuse 'Candidate statement import rejected' pg -U import_river -c "
  SELECT candidate_stage_csv_period('limit','2041-04-01','2041-05-31',0,0,
    jsonb_build_array(repeat('PER109_CANARY_SIZE',17000)))"
test "$(snapshot)" = "$before"
docker logs "$container" >"$work/server" 2>&1
clean_log "$work/server"
echo 'Two non-fixture import scopes verified on fresh sessions. Missing scope, RLS drift, disabled RLS, input limits and denied state preservation passed.'

# Provision a new USD account with no checkpoint, postings or receipts.
owner -c 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO import_probe'
before=$(provision_state)
refuse 'Unexpected opening function privileges' owner < db/optional/candidate-first-opening.sql
test "$(provision_state)" = "$before"
test "$(owner -c "SELECT to_regrole('easywind_opening_definer') IS NULL")" = t
owner -c 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM import_probe'
owner < db/optional/candidate-first-opening.sql
test "$(app_rights)" = "$prior_rights"
test "$(owner -c "SELECT NOT rolcanlogin AND NOT rolbypassrls AND NOT rolsuper
  AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication
  AND NOT EXISTS (SELECT FROM pg_auth_members WHERE roleid=pg_roles.oid OR member=pg_roles.oid)
  FROM pg_roles WHERE rolname='easywind_opening_definer'")" = t
owner <<'SQL'
CREATE ROLE opening_operator LOGIN NOINHERIT;
CREATE ROLE first_import LOGIN NOINHERIT;
GRANT CONNECT ON DATABASE easywind_synthetic TO opening_operator, first_import;
GRANT USAGE ON SCHEMA public TO opening_operator, first_import;
GRANT EXECUTE ON FUNCTION public.candidate_record_first_opening(numeric) TO opening_operator;
GRANT EXECUTE ON FUNCTION public.candidate_stage_csv_period(text,date,date,numeric,numeric,jsonb) TO first_import;
ALTER ROLE opening_operator SET idle_in_transaction_session_timeout = '20s';
ALTER ROLE first_import SET lock_timeout = '15s';
-- Exercise authenticated session scoping even under a DBA-granted SET ROLE.
GRANT opening_operator TO first_import WITH INHERIT FALSE, SET TRUE;
INSERT INTO accounts VALUES ('synthetic-first','USD'), ('synthetic-euro','EUR');
INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day) VALUES
  ('opening_operator','opening','synthetic-first','2063-02-28','2063-02-28'),
  ('first_import','import','synthetic-first','2063-03-01','2063-04-30');
SQL
opening() {
  pg -U opening_operator -v "cents=$1" <<'SQL'
SELECT public.candidate_record_first_opening($1)
\bind :cents
\g
SQL
}
# Independent synthetic statement facts, expressed as integer cents.
opening_cents=9007199254740993
closing_cents=9007199254741000
first_rows='[[2,"2063-03-15","synthetic-first","PER131_CANARY_FIRST","7"]]'
first_statement() {
  stage_as first_import first 2063-03-01 2063-03-31 "$opening_cents" "$closing_cents" "$1"
}

before=$(snapshot)
refuse 'Candidate statement import rejected' first_statement "$first_rows"
refuse 'Candidate statement import rejected' first_statement "${first_rows//synthetic-first/other}"
refuse 'Candidate statement import rejected' stage_as first_import first 2063-02-28 2063-03-31 \
  "$opening_cents" "$closing_cents" "$first_rows"
refuse 'permission denied' app -c 'SELECT public.candidate_record_first_opening(0)'
refuse 'permission denied' pg -U first_import -c 'SELECT public.candidate_record_first_opening(0)'
refuse 'Candidate opening unavailable' pg -U first_import -c 'SET ROLE opening_operator; SELECT public.candidate_record_first_opening(0)'
owner -c 'REVOKE opening_operator FROM first_import'
refuse 'permission denied' pg -U opening_operator -c 'SET ROLE easywind_opening_definer'
refuse 'permission denied' pg -U opening_operator -c "INSERT INTO checkpoints VALUES ('other','2063-02-28',0,false)"
refuse 'permission denied' pg -U opening_operator -c "INSERT INTO accounts VALUES ('unauthorized','USD')"
refuse 'permission denied' pg -U opening_operator -c "SELECT candidate_stage_csv_period('first','2063-03-01','2063-03-31',0,0,'[]')"
refuse 'permission denied' pg -U opening_operator -c "SELECT approve_statement_close('other','2063-03-01','2063-03-31','test','first',0)"
refuse 'does not exist' pg -U opening_operator -c "SELECT candidate_record_first_opening('other','2063-03-01',0)"
refuse 'check constraint' owner -c "UPDATE easywind_scope.capability SET last_day='2063-03-01' WHERE login_role='opening_operator'::regrole"
refuse 'foreign key constraint' owner -c "UPDATE easywind_scope.capability SET account='synthetic-euro' WHERE login_role='opening_operator'::regrole"
refuse 'Candidate opening rejected' opening 9007199254740993.5
refuse 'Candidate opening rejected' opening 9223372036854775808
refuse 'Candidate opening unavailable' pg -U opening_operator -c 'BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT candidate_record_first_opening(0)'
owner -c "ALTER ROLE opening_operator SET log_error_verbosity = 'default'"
refuse 'Candidate opening unavailable' opening "$opening_cents"
owner -c 'ALTER ROLE opening_operator RESET log_error_verbosity'
owner -c 'ALTER TABLE checkpoints DISABLE ROW LEVEL SECURITY'
refuse 'Candidate opening unavailable' opening "$opening_cents"
owner -c 'ALTER TABLE checkpoints ENABLE ROW LEVEL SECURITY'
owner -c 'ALTER POLICY candidate_first_opening ON checkpoints WITH CHECK (true)'
refuse 'Candidate opening unavailable' opening "$opening_cents"
owner -c "ALTER POLICY candidate_first_opening ON checkpoints WITH CHECK (easywind_scope.allows('opening', account, through_day))"
test "$(snapshot)" = "$before"

# Hold the first opening uncommitted. Confirm in PostgreSQL that the actual
# import waits for that backend, then commit so it can see the opening.
mkfifo "$work/opening-input"
pg -U opening_operator <"$work/opening-input" >"$work/opening-out" 2>"$work/opening-err" &
opening_pid=$!
exec {opening_input}>"$work/opening-input"
printf '%s\n' 'BEGIN;' 'SELECT public.candidate_record_first_opening($1)' \
  "\\bind $opening_cents" '\g' 'SAVEPOINT opening_replay;' '\set ON_ERROR_STOP 0' \
  'SELECT public.candidate_record_first_opening($1)' '\bind 9007199254740994' '\g' \
  'ROLLBACK TO opening_replay;' '\set ON_ERROR_STOP 1' \
  'SELECT public.candidate_record_first_opening($1)' "\\bind $opening_cents" '\g' >&"$opening_input"
wait_for_state() {
  local query=$1
  for attempt in {1..80}; do
    if [[ $(owner -c "$query") == t ]]; then return; fi
    sleep 0.1
  done
  echo 'Expected concurrent PostgreSQL state was not observed' >&2
  return 1
}
wait_for_state "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename='opening_operator'
  AND state='idle in transaction' AND query LIKE 'SELECT public.candidate_record_first_opening%')"
first_statement "$first_rows" >"$work/first-out" 2>"$work/first-err" &
import_pid=$!
wait_for_state "SELECT EXISTS (SELECT FROM pg_stat_activity i JOIN pg_stat_activity o
  ON o.pid = ANY(pg_blocking_pids(i.pid)) WHERE i.usename='first_import' AND o.usename='opening_operator')"
test "$(snapshot)" = "$before"
printf '%s\n' 'COMMIT;' >&"$opening_input"
exec {opening_input}>&-
wait "$opening_pid"
wait "$import_pid"
test "$(cat "$work/opening-err")" = 'ERROR:  Candidate opening conflict'
test "$(cat "$work/opening-out")" = $'accepted\nreplayed'
test "$(cat "$work/first-out")" = accepted
test "$(owner -c "SELECT through_day, balance, needs_review FROM checkpoints
  WHERE account='synthetic-first' ORDER BY through_day")" = $'2063-02-28|9007199254740993|f\n2063-03-31|9007199254741000|f'
test "$(owner -c "SELECT period_start,period_end,source,approved_balance,needs_review
  FROM read_statement_closes('synthetic-first')")" = '2063-03-01|2063-03-31|csv-period-v1|9007199254741000|f'
test "$(owner -c "SELECT period_start,period_end,opening,closing FROM csv_period_batches
  WHERE account='synthetic-first'")" = '2063-03-01|2063-03-31|9007199254740993|9007199254741000'

before=$(snapshot)
refuse 'Candidate opening conflict' opening "$opening_cents"
refuse 'Candidate opening conflict' opening 9007199254740994
test "$(first_statement "$first_rows")" = replayed
refuse 'Candidate statement import conflict' first_statement "${first_rows/PER131_CANARY_FIRST/PER131_CANARY_CHANGED}"
test "$(snapshot)" = "$before"

# Force a failure after native approval and the CSV receipt insert.
owner <<'SQL'
CREATE FUNCTION reject_first_import_receipt() RETURNS trigger LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM nextval('public.late_insert_seen');
  RAISE unique_violation;
END $$;
REVOKE EXECUTE ON FUNCTION reject_first_import_receipt() FROM PUBLIC;
CREATE TRIGGER reject_first_import_receipt AFTER INSERT ON csv_period_batches
  FOR EACH ROW WHEN (NEW.account = 'synthetic-first') EXECUTE FUNCTION reject_first_import_receipt();
SQL
sequence_before=$(owner -c 'SELECT last_value FROM late_insert_seen')
refuse 'Candidate statement import conflict' stage_as first_import late 2063-04-01 2063-04-30 \
  "$closing_cents" 9007199254740999 '[[2,"2063-04-01","synthetic-first","PER131_CANARY_LATE","-1"]]'
test "$(owner -c 'SELECT last_value FROM late_insert_seen')" = "$((sequence_before + 2))"
test "$(snapshot)" = "$before"
docker logs "$container" >"$work/server" 2>&1
grep -Fq 'Candidate opening conflict' "$work/server"
if grep -Eq 'PER131_CANARY_|9007199254740993|9007199254741000' \
  "$work/server" "$work/opening-err" "$work/first-err" "$work/out" "$work/err"; then
  echo 'Synthetic opening or statement data leaked' >&2
  exit 1
fi
echo 'First opening accepted and replayed at 9007199254740993 cents. Import waited on the opening and closed at 9007199254741000 cents. Scoped refusals, import replay, late rollback and log canaries passed.'
