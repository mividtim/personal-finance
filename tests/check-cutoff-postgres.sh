#!/usr/bin/env bash
set -euo pipefail

run() {
  psql -XwAt -v ON_ERROR_STOP=1 "$@"
}

expect() {
  local expected=$1 actual
  actual=$(run -c "$2")
  if [[ "$actual" != "$expected" ]]; then
    printf 'Expected: %s\nActual: %s\n' "$expected" "$actual" >&2
    exit 1
  fi
  printf '%s\n' "$actual"
}

reject() {
  local error
  if error=$(run -c "$1" 2>&1); then
    echo "Expected rejection: $1" >&2
    exit 1
  fi
  grep -Fq "$2" <<<"$error"
}

run -f db/001.sql -f db/002-scheduled-entries.sql -f db/004-statement-close.sql -f db/005-check-cutoff.sql
run -f db/005-check-cutoff.sql
run <<'SQL'
INSERT INTO accounts VALUES ('cedar','USD'), ('other','USD');
INSERT INTO checkpoints (account,through_day,balance) VALUES ('cedar','2034-05-31',105000);
SELECT create_scheduled_entry('cedar','mailed','2034-06-29',1,'Unposted check',-12500);
SELECT create_scheduled_entry('cedar','in-june','2034-06-25',1,'Already posted check',-5000);
SELECT create_scheduled_entry('other','mailed','2034-06-29',1,'Other account',-12500);
SELECT record_check_intent('cedar','mailed','2034-07-03');
SELECT record_check_intent('cedar','in-june','2034-06-27');
SELECT record_check_intent('other','mailed','2034-07-04');
INSERT INTO workbook_entries VALUES ('synthetic-statement','checks',2,'cedar','2034-06-26','Already posted check',-5000);
SELECT record_check_observation('cedar','synthetic-statement','checks',2);
SELECT confirm_check_match('cedar','synthetic-statement','checks',2,'in-june');
SELECT approve_statement_close('cedar','2034-06-01','2034-06-30','fixture','june',100000);
SQL

cutoff="read_check_cutoff('cedar','2034-06-30','2034-07-31')"
estimate="SELECT approved_balance, approved_balance + (SELECT sum(forecast_delta) FROM $cutoff)
  FROM read_statement_closes('cedar') WHERE period_end = '2034-06-30' AND NOT needs_review"
rows="SELECT check_id,check_state,assumed_on,posted_on,forecast_on,forecast_delta
  FROM $cutoff WHERE check_id IS NOT NULL ORDER BY check_id"
expect '100000|87500' "$estimate"
expect $'in-june|posted-in-close|2034-06-27|2034-06-26||\nmailed|outstanding|2034-07-03||2034-07-03|-12500' "$rows"
expect 'outstanding' "SELECT check_state FROM read_check_cutoff('other','2034-06-30','2034-07-31')"
expect 'assumption-needs-review|' "SELECT check_state,forecast_delta FROM read_check_cutoff('cedar','2034-07-03','2034-07-31') WHERE check_id = 'mailed'"
expect 'replayed' "SELECT record_check_intent('cedar','mailed','2034-07-03')"
reject "SELECT record_check_intent('cedar','mailed','2034-07-05')" 'conflicting clearing assumption'
reject "SELECT record_check_observation('other','synthetic-statement','checks',2)" 'not found in selected account'

run <<'SQL'
INSERT INTO workbook_entries VALUES ('synthetic-statement','checks',3,'cedar','2034-07-02','July check',-12500);
SQL
expect 'accepted' "SELECT record_check_observation('cedar','synthetic-statement','checks',3)"
expect 'unresolved-posting' "SELECT check_state FROM $cutoff WHERE check_id IS NULL"
reject "SELECT confirm_check_match('cedar','synthetic-statement','checks',3,'in-june')" 'Conflicting or invalid check match'
expect 'accepted' "SELECT confirm_check_match('cedar','synthetic-statement','checks',3,'mailed')"
expect '100000|87500' "$estimate"
expect $'in-june|posted-in-close|2034-06-27|2034-06-26||\nmailed|posted|2034-07-03|2034-07-02|2034-07-02|-12500' "$rows"
expect 'replayed' "SELECT record_check_observation('cedar','synthetic-statement','checks',3)"
expect 'replayed' "SELECT confirm_check_match('cedar','synthetic-statement','checks',3,'mailed')"
expect 'replayed' "SELECT approve_statement_close('cedar','2034-06-01','2034-06-30','fixture','june',100000)"
expect '100000|87500' "$estimate"
reject "SELECT edit_scheduled_entry('cedar','mailed','2034-06-29',1,'Different cents',-12501)" 'foreign key constraint'

run <<'SQL'
SELECT create_scheduled_entry('cedar','a','2034-07-06',1,'Identical candidate',-2000);
SELECT create_scheduled_entry('cedar','b','2034-07-06',2,'Identical candidate',-2000);
SELECT record_check_intent('cedar','a','2034-07-08');
SELECT record_check_intent('cedar','b','2034-07-08');
INSERT INTO workbook_entries VALUES ('synthetic-statement','checks',4,'cedar','2034-07-07','Identical candidate',-2000),
  ('synthetic-statement','checks',5,'cedar','2034-07-08','Cannot also clear mailed',-12500);
SELECT record_check_observation('cedar','synthetic-statement','checks',4);
SELECT record_check_observation('cedar','synthetic-statement','checks',5);
SQL
reject "SELECT confirm_check_match('cedar','synthetic-statement','checks',5,'mailed')" 'duplicate key value'
expect $'a|outstanding\nb|outstanding\nreview|unresolved-posting\nreview|unresolved-posting' "SELECT coalesce(check_id,'review'),check_state
  FROM $cutoff WHERE check_id IN ('a','b') OR check_id IS NULL ORDER BY 1,2"
echo 'PER-69: exact checkpoint and forecast cents, confirmed replacement, ambiguity, isolated account, replay and new PostgreSQL connections verified.'
