BEGIN;
CREATE TABLE IF NOT EXISTS accounts (
  id text PRIMARY KEY,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  UNIQUE(id,currency)
);
CREATE TABLE IF NOT EXISTS checkpoints (
  account text REFERENCES accounts(id),
  through_day date,
  balance bigint NOT NULL,
  needs_review boolean NOT NULL DEFAULT false,
  PRIMARY KEY(account,through_day)
);
-- A single transfer row guarantees equal, opposite postings even on edits.
CREATE TABLE IF NOT EXISTS transfers (
  id text PRIMARY KEY,
  source_id text NOT NULL,
  target_id text NOT NULL,
  currency text NOT NULL,
  amount bigint NOT NULL CHECK (amount > 0),
  effective date NOT NULL,
  position bigint NOT NULL DEFAULT 0,
  CHECK (source_id <> target_id),
  FOREIGN KEY(source_id,currency) REFERENCES accounts(id,currency),
  FOREIGN KEY(target_id,currency) REFERENCES accounts(id,currency)
);
CREATE INDEX IF NOT EXISTS outgoing ON transfers(source_id,effective,position,id);
CREATE INDEX IF NOT EXISTS incoming ON transfers(target_id,effective,position,id);
-- Normalized workbook rows describe one account movement, including zero.
CREATE TABLE IF NOT EXISTS workbook_entries (
  workbook text NOT NULL,
  sheet text NOT NULL,
  source_row integer NOT NULL CHECK (source_row >= 2),
  account text NOT NULL REFERENCES accounts(id),
  effective date NOT NULL,
  description text NOT NULL,
  delta bigint NOT NULL,
  PRIMARY KEY(workbook,sheet,source_row)
);
CREATE INDEX IF NOT EXISTS workbook_history ON workbook_entries(account,effective,source_row);
CREATE OR REPLACE VIEW postings AS
  SELECT id,source_id AS account,effective,position,-amount AS delta FROM transfers
  UNION ALL
  SELECT id,target_id,effective,position,amount FROM transfers
  UNION ALL
  SELECT jsonb_build_array(workbook,sheet,source_row)::text,account,effective,source_row,delta
    FROM workbook_entries;
CREATE OR REPLACE FUNCTION invalidate_checkpoints() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    UPDATE checkpoints SET needs_review=true
      WHERE account IN (OLD.source_id,OLD.target_id) AND through_day >= OLD.effective;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    UPDATE checkpoints SET needs_review=true
      WHERE account IN (NEW.source_id,NEW.target_id) AND through_day >= NEW.effective;
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER transfer_change AFTER INSERT OR UPDATE OR DELETE ON transfers
  FOR EACH ROW EXECUTE FUNCTION invalidate_checkpoints();
CREATE OR REPLACE FUNCTION invalidate_workbook_checkpoints() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    UPDATE checkpoints SET needs_review=true WHERE account=OLD.account AND through_day >= OLD.effective;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    UPDATE checkpoints SET needs_review=true WHERE account=NEW.account AND through_day >= NEW.effective;
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER workbook_change AFTER INSERT OR UPDATE OR DELETE ON workbook_entries
  FOR EACH ROW EXECUTE FUNCTION invalidate_workbook_checkpoints();
COMMIT;
