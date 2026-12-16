BEGIN;
-- Keep mailed check intent separate from both the posted ledger and checkpoint.
-- Pin the amount/date of an explicitly tracked check; amendments require a
-- separately designed reconciliation operation, not an ordinary schedule edit.
CREATE UNIQUE INDEX IF NOT EXISTS scheduled_check_identity
  ON scheduled_entries (account, id, effective, delta);
CREATE UNIQUE INDEX IF NOT EXISTS posted_check_identity
  ON workbook_entries (workbook, sheet, source_row, account, effective, delta);

CREATE TABLE IF NOT EXISTS check_intent (
  account text NOT NULL,
  check_id text NOT NULL,
  issued_on date NOT NULL,
  assumed_on date NOT NULL CHECK (assumed_on BETWEEN issued_on AND DATE '9999-12-31'),
  delta bigint NOT NULL CHECK (delta < 0),
  PRIMARY KEY (account, check_id),
  UNIQUE (account, check_id, delta),
  FOREIGN KEY (account, check_id, issued_on, delta)
    REFERENCES scheduled_entries(account, id, effective, delta)
);

-- A posted observation points to an existing normalized ledger posting, not
-- a second financial movement. Its stable identity is the existing source key.
-- Unlinked observations stay in review; amount/date alone never resolve them.
CREATE TABLE IF NOT EXISTS check_observation (
  workbook text NOT NULL,
  sheet text NOT NULL,
  source_row integer NOT NULL,
  account text NOT NULL,
  posted_on date NOT NULL CHECK (posted_on BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
  delta bigint NOT NULL CHECK (delta < 0),
  match_id text,
  PRIMARY KEY (workbook, sheet, source_row),
  UNIQUE (account, match_id),
  FOREIGN KEY (workbook, sheet, source_row, account, posted_on, delta)
    REFERENCES workbook_entries(workbook, sheet, source_row, account, effective, delta),
  FOREIGN KEY (account, match_id, delta)
    REFERENCES check_intent(account, check_id, delta)
);

CREATE OR REPLACE FUNCTION record_check_intent(a text, i text, assumed date)
RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO check_intent(account, check_id, issued_on, assumed_on, delta)
    SELECT account, id, effective, assumed, delta FROM scheduled_entries
    WHERE account = a AND id = i
    ON CONFLICT (account, check_id) DO NOTHING;
  IF FOUND THEN RETURN 'accepted'; END IF;
  IF EXISTS (SELECT FROM check_intent WHERE account = a AND check_id = i AND assumed_on = assumed)
    THEN RETURN 'replayed'; END IF;
  RAISE EXCEPTION 'Check identity missing or conflicting clearing assumption' USING ERRCODE = '22023';
END $$;

CREATE OR REPLACE FUNCTION record_check_observation(a text, w text, s text, r integer)
RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO check_observation(workbook, sheet, source_row, account, posted_on, delta)
    SELECT workbook, sheet, source_row, account, effective, delta FROM workbook_entries
    WHERE account = a AND workbook = w AND sheet = s AND source_row = r
    ON CONFLICT (workbook, sheet, source_row) DO NOTHING;
  IF FOUND THEN RETURN 'accepted'; END IF;
  IF EXISTS (SELECT FROM check_observation WHERE account = a AND workbook = w AND sheet = s AND source_row = r)
    THEN RETURN 'replayed'; END IF;
  RAISE EXCEPTION 'Posted observation not found in selected account' USING ERRCODE = '22023';
END $$;

-- Caller supplies an independently confirmed identity link (e.g. explicit
-- synthetic review), not the result of a guessed amount/date match.
CREATE OR REPLACE FUNCTION confirm_check_match(a text, w text, s text, r integer, i text)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE seen check_observation%ROWTYPE;
BEGIN
  SELECT * INTO seen FROM check_observation
    WHERE account = a AND workbook = w AND sheet = s AND source_row = r FOR UPDATE;
  IF NOT FOUND OR i IS NULL THEN
    RAISE EXCEPTION 'Posted observation or check ID missing' USING ERRCODE = '22023';
  END IF;
  IF seen.match_id = i THEN RETURN 'replayed'; END IF;
  IF seen.match_id IS NOT NULL OR NOT EXISTS (SELECT FROM check_intent
    WHERE account = a AND check_id = i AND delta = seen.delta AND issued_on <= seen.posted_on)
  THEN
    RAISE EXCEPTION 'Conflicting or invalid check match' USING ERRCODE = '22023';
  END IF;
  UPDATE check_observation SET match_id = i WHERE workbook = w AND sheet = s AND source_row = r;
  RETURN 'accepted';
END $$;

-- Application-facing inputs, not a complete account forecast. Consumers
-- exclude these tracked IDs from generic scheduled input, add only non-NULL
-- forecast deltas once, and show review/overdue rather than assuming cleared.
-- Tracked observation records must not be added again by a general posted feed.
-- If review is present, a check-inclusive estimate is unresolved.
CREATE OR REPLACE FUNCTION read_check_cutoff(a text, cutoff date, horizon date)
RETURNS TABLE (check_id text, issued_on date, assumed_on date, posted_on date,
  posting_key text, check_state text, forecast_on date, forecast_delta bigint)
LANGUAGE sql STABLE AS $$
  SELECT i.check_id, i.issued_on, i.assumed_on, o.posted_on,
    CASE WHEN o.posted_on IS NOT NULL THEN jsonb_build_array(o.workbook,o.sheet,o.source_row)::text END,
    CASE WHEN o.posted_on <= cutoff THEN 'posted-in-close'
         WHEN o.posted_on IS NOT NULL THEN 'posted'
         WHEN i.assumed_on <= cutoff THEN 'assumption-needs-review'
         ELSE 'outstanding' END,
    CASE WHEN o.posted_on BETWEEN cutoff + 1 AND horizon THEN o.posted_on
         WHEN o.posted_on IS NULL AND i.assumed_on BETWEEN cutoff + 1 AND horizon THEN i.assumed_on END,
    CASE WHEN o.posted_on BETWEEN cutoff + 1 AND horizon THEN o.delta
         WHEN o.posted_on IS NULL AND i.assumed_on BETWEEN cutoff + 1 AND horizon THEN i.delta END
  FROM check_intent i
  LEFT JOIN check_observation o ON o.account = i.account AND o.match_id = i.check_id
  WHERE i.account = a AND cutoff <= horizon
  UNION ALL
  SELECT NULL, NULL, NULL, o.posted_on, jsonb_build_array(o.workbook,o.sheet,o.source_row)::text,
    'unresolved-posting', NULL, NULL
  FROM check_observation o
  WHERE o.account = a AND o.match_id IS NULL AND cutoff <= horizon AND o.posted_on <= horizon;
$$;
COMMIT;
