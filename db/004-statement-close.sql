BEGIN;
-- Keep the existing balance and review flag authoritative. Provenance is immutable
-- through the approval operation and attached to the existing account/day key.
CREATE TABLE IF NOT EXISTS statement_close_provenance (
  account text NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  source text NOT NULL CHECK (btrim(source) <> ''),
  source_object text NOT NULL CHECK (btrim(source_object) <> ''),
  version smallint NOT NULL DEFAULT 1 CHECK (version = 1),
  approved_balance bigint NOT NULL,
  PRIMARY KEY (account, period_end),
  UNIQUE (account, source, source_object),
  FOREIGN KEY (account, period_end) REFERENCES checkpoints(account, through_day),
  CHECK (period_start BETWEEN DATE '0001-01-02' AND period_end
    AND period_end <= DATE '9999-12-31')
);

-- This is an internal operation, not an authorization boundary. The caller
-- supplies an independently obtained close from an explicitly approved statement.
-- The prior day's valid checkpoint is the opening; scheduled intent is excluded.
CREATE OR REPLACE FUNCTION approve_statement_close(
  selected_account text, start_day date, end_day date,
  statement_source text, statement_object text, expected_close numeric
) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  old_approval statement_close_provenance%ROWTYPE;
  opening bigint;
  calculated numeric;
BEGIN
  IF selected_account IS NULL OR btrim(selected_account) = ''
    OR start_day IS NULL OR end_day IS NULL
    OR start_day NOT BETWEEN DATE '0001-01-02' AND end_day
    OR end_day > DATE '9999-12-31'
    OR statement_source IS NULL OR btrim(statement_source) = ''
    OR statement_object IS NULL OR btrim(statement_object) = ''
    OR expected_close IS NULL OR expected_close <> trunc(expected_close)
    OR expected_close NOT BETWEEN '-9223372036854775808'::numeric AND '9223372036854775807'::numeric
  THEN
    RAISE EXCEPTION 'Invalid statement close input' USING ERRCODE = '22023';
  END IF;

  -- A postings edit must finish before calculation, or invalidate the new
  -- checkpoint afterwards. Serialize approvals and direct checkpoint writes.
  -- READ COMMITTED lets the reads after these locks see prior committed writes.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Statement approval requires READ COMMITTED' USING ERRCODE = '0A000';
  END IF;
  LOCK TABLE transfers, workbook_entries IN SHARE MODE;
  LOCK TABLE checkpoints IN SHARE ROW EXCLUSIVE MODE;

  SELECT * INTO old_approval FROM statement_close_provenance
    WHERE account = selected_account AND source = statement_source
      AND source_object = statement_object;
  IF FOUND THEN
    IF old_approval.period_start = start_day AND old_approval.period_end = end_day
      AND old_approval.approved_balance = expected_close
      AND EXISTS (SELECT FROM checkpoints WHERE account = selected_account
        AND through_day = end_day AND balance = expected_close)
    THEN
      -- Do not reset needs_review, even for an exact replay.
      RETURN 'replayed';
    END IF;
    RAISE EXCEPTION 'Conflicting statement source replay' USING ERRCODE = '23505';
  END IF;
  IF EXISTS (SELECT FROM checkpoints WHERE account = selected_account AND through_day = end_day) THEN
    RAISE EXCEPTION 'Checkpoint already exists for account and close date' USING ERRCODE = '23505';
  END IF;

  SELECT balance INTO opening FROM checkpoints
    WHERE account = selected_account AND through_day = start_day - 1 AND NOT needs_review;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Valid prior-day opening checkpoint required' USING ERRCODE = '22023';
  END IF;
  SELECT opening::numeric + COALESCE(sum(delta), 0) INTO calculated FROM postings
    WHERE account = selected_account AND effective BETWEEN start_day AND end_day;
  IF calculated <> expected_close THEN
    RAISE EXCEPTION 'Statement close does not reconcile to ledger' USING ERRCODE = '22023';
  END IF;

  INSERT INTO checkpoints (account, through_day, balance)
    VALUES (selected_account, end_day, calculated::bigint);
  INSERT INTO statement_close_provenance
    (account, period_start, period_end, source, source_object, approved_balance)
    VALUES (selected_account, start_day, end_day, statement_source, statement_object, calculated::bigint);
  RETURN 'accepted';
END $$;

CREATE OR REPLACE FUNCTION read_statement_closes(selected_account text)
RETURNS TABLE (period_start date, period_end date, source text, source_object text,
  version smallint, approved_balance bigint, needs_review boolean)
LANGUAGE sql STABLE AS $$
  SELECT p.period_start, p.period_end, p.source, p.source_object, p.version,
    p.approved_balance, c.needs_review OR c.balance <> p.approved_balance
  FROM statement_close_provenance p
  JOIN checkpoints c ON c.account = p.account AND c.through_day = p.period_end
  WHERE p.account = selected_account
  ORDER BY p.period_end;
$$;
COMMIT;
