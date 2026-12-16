BEGIN;
-- Scheduled intent is independent of postings and reviewed checkpoints.
CREATE TABLE IF NOT EXISTS scheduled_entries (
  account text NOT NULL REFERENCES accounts(id),
  id text NOT NULL CHECK (btrim(id) <> ''),
  effective date NOT NULL CHECK (effective BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
  position bigint NOT NULL,
  description text NOT NULL CHECK (btrim(description) <> ''),
  delta bigint NOT NULL,
  PRIMARY KEY (account, id)
);
CREATE INDEX IF NOT EXISTS scheduled_entries_order
  ON scheduled_entries (account, effective, position, id COLLATE "C");

-- All amounts are signed minor units in the selected account's currency.
-- Creation rejects duplicate identities; edits never insert or change identity.
CREATE OR REPLACE FUNCTION create_scheduled_entry(
  selected_account text, entry_id text, entry_day date, entry_position bigint,
  entry_description text, entry_delta bigint
) RETURNS void LANGUAGE sql AS $$
  INSERT INTO scheduled_entries (account, id, effective, position, description, delta)
  VALUES (selected_account, entry_id, entry_day, entry_position, entry_description, entry_delta);
$$;

CREATE OR REPLACE FUNCTION edit_scheduled_entry(
  selected_account text, entry_id text, entry_day date, entry_position bigint,
  entry_description text, entry_delta bigint
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE scheduled_entries
    SET effective = entry_day, position = entry_position, description = entry_description, delta = entry_delta
    WHERE account = selected_account AND id = entry_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Scheduled entry not found in selected account' USING ERRCODE = 'P0002';
  END IF;
END;
$$;

-- Callers composing this set with other queries must preserve the same order.
CREATE OR REPLACE FUNCTION read_scheduled_entries(selected_account text)
RETURNS SETOF scheduled_entries LANGUAGE sql STABLE AS $$
  SELECT * FROM scheduled_entries WHERE account = selected_account
    ORDER BY effective, position, id COLLATE "C";
$$;
COMMIT;
