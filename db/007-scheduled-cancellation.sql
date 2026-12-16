BEGIN;

-- State is independent of postings and creation receipts. Existing rows and
-- ordinary inserts stay active. The constant false on check_intent makes
-- exclusion mutual even when cancellation and check tracking race.
ALTER TABLE scheduled_entries ADD COLUMN IF NOT EXISTS cancelled boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS scheduled_entries_cancel_identity
  ON scheduled_entries (account, id, cancelled);

ALTER TABLE check_intent ADD COLUMN IF NOT EXISTS scheduled_cancelled boolean
  NOT NULL DEFAULT false CHECK (NOT scheduled_cancelled);
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint
      WHERE conrelid = 'check_intent'::regclass AND conname = 'check_intent_active_schedule') THEN
    ALTER TABLE check_intent ADD CONSTRAINT check_intent_active_schedule
      FOREIGN KEY (account, check_id, scheduled_cancelled)
      REFERENCES scheduled_entries (account, id, cancelled);
  END IF;
END $$;

-- Preserve all original schedule fields while cancelled, including through
-- the existing edit API. Ordinary active-row editing retains its existing ACL.
CREATE OR REPLACE FUNCTION guard_cancelled_schedule_edit()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.cancelled OR NEW.cancelled) AND
      ROW(NEW.account, NEW.id, NEW.effective, NEW.position, NEW.description, NEW.delta)
      IS DISTINCT FROM
      ROW(OLD.account, OLD.id, OLD.effective, OLD.position, OLD.description, OLD.delta) THEN
    RAISE EXCEPTION 'Cancelled schedule fields cannot be changed' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER cancelled_schedule_edit
  BEFORE UPDATE ON scheduled_entries FOR EACH ROW EXECUTE FUNCTION guard_cancelled_schedule_edit();

CREATE OR REPLACE FUNCTION set_scheduled_cancellation(a text, i text, desired boolean)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE prior boolean;
BEGIN
  IF desired IS NULL THEN
    RAISE EXCEPTION 'Cancellation state is required' USING ERRCODE = '22023';
  END IF;
  SELECT cancelled INTO prior FROM scheduled_entries
    WHERE account = a AND id = i FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Scheduled entry not found in selected account' USING ERRCODE = 'P0002';
  END IF;
  -- Confirmed posted matches require check_intent by FK. Independent ledger
  -- postings have no schedule identity and are not inferred by date or cents.
  IF EXISTS (SELECT FROM check_intent WHERE account = a AND check_id = i) THEN
    RAISE EXCEPTION 'Tracked schedule cannot change cancellation state' USING ERRCODE = '22023';
  END IF;
  IF prior = desired THEN RETURN 'replayed'; END IF;
  UPDATE scheduled_entries SET cancelled = desired WHERE account = a AND id = i;
  RETURN 'accepted';
END $$;

CREATE OR REPLACE FUNCTION read_active_scheduled_entries(a text)
RETURNS TABLE (account text, id text, effective date, "position" bigint, description text, delta bigint)
LANGUAGE sql STABLE AS $$
  SELECT s.account, s.id, s.effective, s.position, s.description, s.delta
  FROM scheduled_entries s WHERE s.account = a AND NOT s.cancelled
  ORDER BY s.effective, s.position, s.id COLLATE "C";
$$;

REVOKE ALL ON FUNCTION guard_cancelled_schedule_edit(), set_scheduled_cancellation(text,text,boolean),
  read_active_scheduled_entries(text) FROM PUBLIC;
COMMIT;
