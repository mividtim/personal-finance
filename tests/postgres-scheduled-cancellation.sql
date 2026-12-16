DO $$
DECLARE
  prior jsonb;
  current_state jsonb;
  original_row jsonb;
  refusal record;
BEGIN
  CREATE VIEW unchanged_financial_state AS
    SELECT jsonb_build_array(
      (SELECT jsonb_agg(to_jsonb(w) ORDER BY workbook,sheet,source_row) FROM workbook_entries w),
      (SELECT jsonb_agg(to_jsonb(c) ORDER BY account,through_day) FROM checkpoints c),
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY account,id) FROM scheduled_create_receipts r),
      (SELECT jsonb_agg(to_jsonb(o) ORDER BY workbook,sheet,source_row) FROM check_observation o),
      (SELECT jsonb_agg(to_jsonb(i) ORDER BY account,check_id) FROM check_intent i)) AS snapshot;
  SELECT snapshot INTO prior FROM unchanged_financial_state;
  SELECT to_jsonb(s) INTO original_row FROM read_active_scheduled_entries('fictional-checking') s
    WHERE s.id = 'payment';
  IF original_row IS NULL THEN RAISE EXCEPTION 'Existing payment was not active'; END IF;

  IF set_scheduled_cancellation('fictional-checking','payment',true) <> 'accepted' THEN
    RAISE EXCEPTION 'Cancellation not accepted';
  END IF;
  IF set_scheduled_cancellation('fictional-checking','payment',true) <> 'replayed' THEN
    RAISE EXCEPTION 'Cancellation replay not accepted';
  END IF;
  IF EXISTS (SELECT FROM read_active_scheduled_entries('fictional-checking') WHERE id='payment')
     OR NOT EXISTS (SELECT FROM read_active_scheduled_entries('other') WHERE id='payment')
     OR (SELECT to_jsonb(s) - 'cancelled' FROM read_scheduled_entries('fictional-checking') s
         WHERE id='payment') IS DISTINCT FROM original_row THEN
    RAISE EXCEPTION 'Incorrect cancel, replay, isolation or retained fields';
  END IF;
  IF submit_scheduled_create('fictional-checking','payment','2034-07-01',4,
      'Fixture payment canary',-9007199254740993)
      IS DISTINCT FROM jsonb_build_object('entry',(SELECT original FROM scheduled_create_receipts
        WHERE account='fictional-checking' AND id='payment'))
    OR EXISTS (SELECT FROM read_active_scheduled_entries('fictional-checking') WHERE id='payment') THEN
    RAISE EXCEPTION 'Create retry changed cancelled state or receipt';
  END IF;
  BEGIN
    PERFORM record_check_intent('fictional-checking','payment','2034-07-03');
    RAISE EXCEPTION 'Cancelled entry became a tracked check';
  EXCEPTION WHEN foreign_key_violation THEN
    IF SQLERRM NOT LIKE '%check_intent_active_schedule%' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM edit_scheduled_entry('fictional-checking','payment','2034-07-03',5,'Changed',-1);
    RAISE EXCEPTION 'Cancelled fields edited';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  FOR refusal IN SELECT * FROM (VALUES
      ('fictional-checking','tracked',true), ('fictional-checking','matched',true),
      ('fictional-checking','matched',false), ('fictional-checking','payment',NULL::boolean)
    ) AS v(account,id,desired)
  LOOP
    BEGIN
      PERFORM set_scheduled_cancellation(refusal.account,refusal.id,refusal.desired);
      RAISE EXCEPTION 'Invalid or reconciled transition accepted';
    EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  END LOOP;
  FOR refusal IN SELECT * FROM (VALUES ('other','tracked'), ('fictional-checking','missing')) v(account,id)
  LOOP
    BEGIN
      PERFORM set_scheduled_cancellation(refusal.account,refusal.id,true);
      RAISE EXCEPTION 'Missing or other-account ID accepted';
    EXCEPTION WHEN no_data_found THEN NULL; END;
  END LOOP;
  SELECT snapshot INTO current_state FROM unchanged_financial_state;
  IF current_state IS DISTINCT FROM prior THEN RAISE EXCEPTION 'Financial state changed on cancel'; END IF;
END $$;
