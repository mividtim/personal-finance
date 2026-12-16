#!/usr/bin/env bash
# Run from the repository root against a fresh PostgreSQL service container.
set -euo pipefail
container=${1:?Pass the disposable PostgreSQL container ID}
db=(docker exec -i "$container")
sql=("${db[@]}" psql -X -v ON_ERROR_STOP=1 -U postgres -d ledger_smoke)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

"${sql[@]}" -c 'SELECT version()'
test "$("${sql[@]}" -Atc "SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace")" = 0

# db/001.sql tracks its state through schema objects, without a version table.
for pass in 1 2; do
  echo "Applying db/001.sql (pass $pass)"
  "${sql[@]}" < db/001.sql
  "${sql[@]}" <<'SQL'
DO $$
BEGIN
  IF (SELECT array_agg(tablename::text ORDER BY tablename) FROM pg_tables WHERE schemaname='public')
      IS DISTINCT FROM ARRAY['accounts','checkpoints','transfers','workbook_entries'] THEN
    RAISE EXCEPTION 'Unexpected ledger table set';
  END IF;
  IF (SELECT array_agg(conname::text ORDER BY conname) FROM pg_constraint
      WHERE connamespace='public'::regnamespace AND convalidated)
      IS DISTINCT FROM ARRAY['accounts_currency_check','accounts_id_currency_key','accounts_pkey',
        'checkpoints_account_fkey','checkpoints_pkey','transfers_amount_check','transfers_check',
        'transfers_pkey','transfers_source_id_currency_fkey','transfers_target_id_currency_fkey',
        'workbook_entries_account_fkey','workbook_entries_pkey','workbook_entries_source_row_check'] THEN
    RAISE EXCEPTION 'Unexpected ledger constraints';
  END IF;
  IF to_regclass('public.workbook_history') IS NULL
      OR NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='public.workbook_entries'::regclass
        AND tgname='workbook_change' AND tgfoid='public.invalidate_workbook_checkpoints()'::regprocedure)
      OR to_regclass('public.incoming') IS NULL OR to_regclass('public.outgoing') IS NULL
      OR NOT EXISTS (SELECT FROM pg_views WHERE schemaname='public' AND viewname='postings')
      OR NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='public.transfers'::regclass
        AND tgname='transfer_change' AND tgfoid='public.invalidate_checkpoints()'::regprocedure)
      THEN RAISE EXCEPTION 'Missing ledger index, view or trigger'; END IF;
END $$;
SQL
  "${db[@]}" pg_dump -U postgres -d ledger_smoke --schema-only --schema=public \
    --restrict-key=LedgerSmokeComparison > "$tmp/schema-$pass"
  echo "Verified ledger objects and constraints after pass $pass"
done
diff -u "$tmp/schema-1" "$tmp/schema-2"
echo "Both applications completed with identical ledger schemas."

echo "Running ledger fixture at $(git rev-parse HEAD)"
"${sql[@]}" <<'SQL'
BEGIN;
INSERT INTO accounts VALUES ('source', 'USD'), ('target', 'USD');
INSERT INTO checkpoints (account, through_day, balance) VALUES
  ('source', '2030-01-01', 1000), ('target', '2030-01-01', 200);

INSERT INTO transfers (id, source_id, target_id, currency, amount, effective)
VALUES ('payment', 'source', 'target', 'USD', 75, '2030-01-10');

DO $$
BEGIN
  IF (SELECT array_agg(account || '=' || delta ORDER BY account) FROM postings
      WHERE id = 'payment') IS DISTINCT FROM ARRAY['source=-75', 'target=75'] THEN
    RAISE EXCEPTION 'Expected the two signed payment legs';
  END IF;
END $$;
\echo PASS balanced transfer: source -75, target +75

DO $$
BEGIN
  -- The exception block is a subtransaction. A later failure must also undo
  -- the valid write that precedes it inside this block.
  BEGIN
    INSERT INTO transfers VALUES ('staged', 'source', 'target', 'USD', 20, '2030-01-11', 0);
    INSERT INTO transfers VALUES ('bad', 'source', 'missing', 'USD', 10, '2030-01-11', 0);
    RAISE EXCEPTION 'Expected the missing target to fail';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  IF EXISTS (SELECT FROM transfers WHERE id IN ('staged', 'bad'))
      OR (SELECT count(*) FROM postings) <> 2 THEN
    RAISE EXCEPTION 'Failed transaction left ledger changes';
  END IF;
END $$;
\echo PASS rollback: missing target rejected, staged and failed transfers absent, two original postings remain

DO $$
BEGIN
  BEGIN
    INSERT INTO transfers VALUES ('payment', 'source', 'target', 'USD', 75, '2030-01-10', 0);
    RAISE EXCEPTION 'Expected duplicate payment to fail';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  IF (SELECT count(*) FROM transfers) <> 1 OR
      (SELECT array_agg(account || '=' || delta ORDER BY account) FROM postings
       WHERE id = 'payment') IS DISTINCT FROM ARRAY['source=-75', 'target=75'] THEN
    RAISE EXCEPTION 'Duplicate changed the original payment';
  END IF;
END $$;
\echo PASS duplicate submission: rejected, original transfer and both legs preserved

INSERT INTO checkpoints (account, through_day, balance) VALUES
  ('source', '2030-01-10', 925), ('target', '2030-01-10', 275);
INSERT INTO transfers VALUES ('backdated', 'target', 'source', 'USD', 15, '2030-01-05', 0);

DO $$
BEGIN
  IF (SELECT array_agg(account || '=' || balance ORDER BY account) FROM checkpoints
      WHERE through_day = '2030-01-10' AND needs_review)
      IS DISTINCT FROM ARRAY['source=925', 'target=275'] THEN
    RAISE EXCEPTION 'Expected both January 10 checkpoints to retain their values for review';
  END IF;
  IF (SELECT array_agg(replayed ORDER BY account) FROM (
        SELECT c.account, c.balance + coalesce(sum(p.delta), 0) AS replayed
        FROM checkpoints c LEFT JOIN postings p ON p.account = c.account
          AND p.effective > c.through_day AND p.effective <= DATE '2030-01-10'
        WHERE c.through_day = DATE '2030-01-01' AND NOT c.needs_review
        GROUP BY c.account, c.balance
      ) balances) IS DISTINCT FROM ARRAY[940, 260]::numeric[] THEN
    RAISE EXCEPTION 'Unexpected balances replayed from January 1 checkpoints';
  END IF;
END $$;
\echo PASS backdated transfer: January 10 checkpoints flagged, replay from January 1 yields source 940 and target 260
ROLLBACK;
SQL

echo "Applying db/002-scheduled-entries.sql twice"
for pass in 1 2; do
  "${sql[@]}" < db/002-scheduled-entries.sql
  "${db[@]}" pg_dump -U postgres -d ledger_smoke --schema-only --schema=public \
    --restrict-key=LedgerSmokeComparison > "$tmp/scheduled-$pass"
done
diff -u "$tmp/scheduled-1" "$tmp/scheduled-2"

# Each psql invocation below opens a different connection to the same database.
"${sql[@]}" <<'SQL'
INSERT INTO accounts VALUES ('cedar-checking', 'USD'), ('maple-checking', 'USD');
INSERT INTO transfers VALUES ('fixture-transfer', 'cedar-checking', 'maple-checking', 'USD', 125, '2030-03-01', 0);
INSERT INTO workbook_entries VALUES ('fixture', 'checking', 2, 'cedar-checking', '2030-03-01', 'Posted', -25);
INSERT INTO checkpoints VALUES ('cedar-checking', '2030-03-31', 789, false);
SELECT create_scheduled_entry('cedar-checking', 'rent', DATE '2030-03-02', 2, 'Rent', -120001);
SELECT create_scheduled_entry('cedar-checking', 'pay', DATE '2030-03-02', 2, 'Pay', 9007199254740993);
SELECT create_scheduled_entry('cedar-checking', 'fee', DATE '2030-03-02', 1, 'Fee', -1);
SELECT create_scheduled_entry('maple-checking', 'rent', DATE '2030-03-01', 1, 'Other account', -50001);
SQL

"${sql[@]}" <<'SQL'
DO $$
BEGIN
  IF (SELECT array_agg(id || ':' || delta ORDER BY ordinal)
       FROM read_scheduled_entries('cedar-checking') WITH ORDINALITY AS r(account,id,effective,position,description,delta,ordinal))
      IS DISTINCT FROM ARRAY['fee:-1','pay:9007199254740993','rent:-120001'] THEN
    RAISE EXCEPTION 'Reconnected read lost precision, account scope or order';
  END IF;
END $$;
\echo PASS fresh client: same-day position and ID order; exact signed cents beyond JS safe range
SELECT edit_scheduled_entry('cedar-checking', 'rent', DATE '2030-03-01', 0, 'Adjusted rent', -120003);
DO $$
BEGIN
  BEGIN
    PERFORM edit_scheduled_entry('cedar-checking', 'rent', DATE '2030-03-04', 99, '', -1);
    RAISE EXCEPTION 'Invalid edit was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    PERFORM edit_scheduled_entry('maple-checking', 'pay', DATE '2030-03-04', 99, 'Wrong account', -1);
    RAISE EXCEPTION 'Cross-account edit was accepted';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;
  BEGIN
    PERFORM create_scheduled_entry('cedar-checking', 'rent', DATE '2030-03-04', 99, 'Duplicate', -1);
    RAISE EXCEPTION 'Duplicate identity was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
END $$;
SQL

"${sql[@]}" <<'SQL'
DO $$
BEGIN
  IF (SELECT array_agg(id || ':' || effective || ':' || position || ':' || description || ':' || delta ORDER BY ordinal)
       FROM read_scheduled_entries('cedar-checking') WITH ORDINALITY AS r(account,id,effective,position,description,delta,ordinal))
      IS DISTINCT FROM ARRAY['rent:2030-03-01:0:Adjusted rent:-120003','fee:2030-03-02:1:Fee:-1','pay:2030-03-02:2:Pay:9007199254740993']
      OR (SELECT array_agg(id || ':' || delta) FROM read_scheduled_entries('maple-checking'))
         IS DISTINCT FROM ARRAY['rent:-50001'] THEN
    RAISE EXCEPTION 'Reload found lost edits, duplicates or account leakage';
  END IF;
  IF (SELECT array_agg(account || ':' || delta ORDER BY account, delta) FROM postings)
        IS DISTINCT FROM ARRAY['cedar-checking:-125','cedar-checking:-25','maple-checking:125']
     OR (SELECT array_agg(account || ':' || through_day || ':' || balance || ':' || needs_review) FROM checkpoints)
        IS DISTINCT FROM ARRAY['cedar-checking:2030-03-31:789:false'] THEN
    RAISE EXCEPTION 'Scheduled writes mutated posted or reconciled history';
  END IF;
END $$;
\echo PASS fresh reload: edit kept identity, rejected writes preserved state, accounts separated, postings and checkpoint unchanged
SQL
