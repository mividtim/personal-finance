INSERT INTO accounts VALUES ('cedar','USD'), ('other','USD');
INSERT INTO checkpoints VALUES
  ('cedar','2034-02-28',9007199254740993,false),
  ('other','2034-02-28',9007199254740993,false),
  ('other','2034-03-31',3,false);
DO $$
DECLARE
  rows jsonb := '[[2,"2034-03-01","cedar","credit","53"],[4,"2034-03-31","cedar","debit","-3"]]';
  other_rows jsonb := '[[2,"2034-03-01","other","credit","50"]]';
  invalid_rows jsonb;
  snapshot jsonb;
  closing bigint := 9007199254741043;
BEGIN
  IF stage_csv_period('cedar','march','2034-03-01','2034-03-31',closing-50,closing,rows) <> 'accepted'
  THEN RAISE EXCEPTION 'Expected acceptance'; END IF;
  IF (SELECT count(*) FROM workbook_entries) <> 2
    OR (SELECT count(*) FROM csv_period_batches) <> 1
    OR NOT EXISTS (SELECT FROM read_statement_closes('cedar') WHERE approved_balance=closing
      AND period_end='2034-03-31' AND NOT needs_review)
  THEN RAISE EXCEPTION 'Incorrect durable close or row counts'; END IF;
  CREATE TEMP VIEW stage_snapshot AS SELECT jsonb_build_array(
    (SELECT jsonb_agg(to_jsonb(w) ORDER BY workbook,sheet,source_row) FROM workbook_entries w),
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY account,through_day) FROM checkpoints c),
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY account,period_end) FROM statement_close_provenance p),
    (SELECT jsonb_agg(to_jsonb(b) ORDER BY account,batch_key) FROM csv_period_batches b)) AS state;
  SELECT state INTO snapshot FROM stage_snapshot;
  IF stage_csv_period('cedar','march','2034-03-01','2034-03-31',closing-50,closing,
    jsonb_build_array(rows->1,rows->0)) <> 'replayed' THEN RAISE EXCEPTION 'Expected replay'; END IF;

  FOR invalid_rows IN SELECT value FROM jsonb_array_elements(jsonb_build_array(
    '[]'::jsonb, '[null]'::jsonb, jsonb_set(rows,'{0,2}','"other"'),
    jsonb_set(rows,'{0,1}','"2034-02-30"'), jsonb_set(rows,'{0,1}','"2034-02-28"'),
    jsonb_set(rows,'{0,4}','"53.1"'), jsonb_set(rows,'{0,4}','53'),
    jsonb_set(rows,'{1,0}','2'), jsonb_build_array(rows->0,jsonb_set(rows->0,'{0}','3')),
    jsonb_set(rows,'{0,3}','""')
  )) LOOP
    BEGIN
      PERFORM stage_csv_period('cedar','invalid','2034-03-01','2034-03-31',closing-50,closing,invalid_rows);
      RAISE EXCEPTION 'Invalid batch accepted: %', invalid_rows;
    EXCEPTION WHEN invalid_parameter_value OR datetime_field_overflow THEN NULL;
    END;
  END LOOP;

  BEGIN
    PERFORM stage_csv_period('cedar','bad-math','2034-03-01','2034-03-31',closing-50,closing+1,rows);
    RAISE EXCEPTION 'Wrong close accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  BEGIN
    PERFORM stage_csv_period('cedar','bad-opening','2034-03-01','2034-03-31',closing-49,closing+1,rows);
    RAISE EXCEPTION 'Wrong opening accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  BEGIN
    PERFORM stage_csv_period('cedar','march','2034-03-01','2034-03-31',closing-50,closing,
      jsonb_set(rows,'{0,3}','"changed"'));
    RAISE EXCEPTION 'Conflicting replay accepted';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  BEGIN
    PERFORM stage_csv_period('cedar','different-key','2034-03-01','2034-03-31',closing-50,closing,rows);
    RAISE EXCEPTION 'Existing postings accepted';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  BEGIN
    -- Existing native close causes failure after insertion and trigger execution.
    PERFORM stage_csv_period('other','march','2034-03-01','2034-03-31',closing-50,closing,other_rows);
    RAISE EXCEPTION 'Occupied close accepted';
  EXCEPTION WHEN unique_violation THEN
    IF SQLERRM <> 'Checkpoint already exists for account and close date' THEN RAISE; END IF;
  END;
  IF (SELECT state FROM stage_snapshot) IS DISTINCT FROM snapshot THEN
    RAISE EXCEPTION 'Replay/refusal altered ledger, checkpoint or provenance';
  END IF;
  UPDATE checkpoints SET needs_review=true WHERE account='cedar' AND through_day='2034-03-31';
  IF stage_csv_period('cedar','march','2034-03-01','2034-03-31',closing-50,closing,rows) <> 'replayed'
    OR NOT (SELECT needs_review FROM read_statement_closes('cedar'))
  THEN RAISE EXCEPTION 'Replay revived flagged close'; END IF;
  RAISE NOTICE 'Exact CSV staging, replay, input refusal, account isolation and late rollback verified.';
END $$;
