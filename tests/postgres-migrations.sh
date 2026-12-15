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
      IS DISTINCT FROM ARRAY['accounts','checkpoints','transfers'] THEN
    RAISE EXCEPTION 'Unexpected ledger table set';
  END IF;
  IF (SELECT array_agg(conname::text ORDER BY conname) FROM pg_constraint
      WHERE connamespace='public'::regnamespace AND convalidated)
      IS DISTINCT FROM ARRAY['accounts_currency_check','accounts_id_currency_key','accounts_pkey',
        'checkpoints_account_fkey','checkpoints_pkey','transfers_amount_check','transfers_check',
        'transfers_pkey','transfers_source_id_currency_fkey','transfers_target_id_currency_fkey'] THEN
    RAISE EXCEPTION 'Unexpected ledger constraints';
  END IF;
  IF to_regclass('public.incoming') IS NULL OR to_regclass('public.outgoing') IS NULL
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
