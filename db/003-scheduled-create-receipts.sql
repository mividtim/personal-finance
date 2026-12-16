BEGIN;
-- A create's receipt is immutable even if its scheduled row is subsequently edited.
CREATE TABLE IF NOT EXISTS scheduled_create_receipts (
  account text NOT NULL REFERENCES accounts(id),
  id text NOT NULL,
  original jsonb NOT NULL,
  PRIMARY KEY (account, id)
);

CREATE OR REPLACE FUNCTION submit_scheduled_create(
  selected_account text, entry_id text, entry_day date, entry_position bigint,
  entry_description text, entry_delta bigint
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  submitted jsonb := jsonb_build_object(
    'id', entry_id, 'date', to_char(entry_day, 'YYYY-MM-DD'),
    'position', entry_position::text, 'description', entry_description,
    'delta', entry_delta::text);
  existing jsonb;
BEGIN
  INSERT INTO scheduled_create_receipts(account, id, original)
  VALUES (selected_account, entry_id, submitted)
  ON CONFLICT (account, id) DO NOTHING;
  IF FOUND THEN
    PERFORM create_scheduled_entry(selected_account, entry_id, entry_day,
      entry_position, entry_description, entry_delta);
    RETURN jsonb_build_object('entry', submitted);
  END IF;
  -- READ COMMITTED's next statement sees the receipt of a concurrent winner.
  SELECT original INTO STRICT existing FROM scheduled_create_receipts
  WHERE account = selected_account AND id = entry_id;
  IF existing IS DISTINCT FROM submitted THEN
    RETURN jsonb_build_object('conflict', true);
  END IF;
  RETURN jsonb_build_object('entry', existing);
EXCEPTION WHEN unique_violation THEN
  -- A pre-receipt row with that ID already exists. Roll back the receipt.
  RETURN jsonb_build_object('conflict', true);
END;
$$;
COMMIT;
