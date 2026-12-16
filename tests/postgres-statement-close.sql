INSERT INTO accounts VALUES ('fixture-checking','USD'), ('fixture-other','USD');
INSERT INTO transfers VALUES ('historical-transfer','fixture-other','fixture-checking','USD',21,'2034-03-02',0);
INSERT INTO workbook_entries VALUES
 ('fictional','Checking',2,'fixture-checking','2034-03-01','Synthetic credit',50),
 ('fictional','Checking',3,'fixture-checking','2034-03-03','Synthetic debit',-1),
 ('fictional','Checking',4,'fixture-checking','2034-04-01','Outside statement',650),
 ('fictional','Checking',5,'fixture-other','2034-03-01','Other account',900);
INSERT INTO checkpoints VALUES
 ('fixture-checking','2034-02-28',9007199254740993,false),
 ('fixture-other','2034-02-28',500,false),
 ('fixture-other','2034-03-31',1379,false);
DO $$
DECLARE
  item record;
  other_before jsonb;
  checks_before jsonb;
  provenance_before jsonb;
BEGIN
  SELECT jsonb_agg(to_jsonb(c) ORDER BY through_day) INTO other_before FROM checkpoints c
    WHERE account = 'fixture-other';
  IF approve_statement_close('fixture-checking','2034-03-01','2034-03-31','fixture','march',9007199254741063)
    <> 'accepted' THEN RAISE EXCEPTION 'Expected accepted'; END IF;
  SELECT * INTO STRICT item FROM read_statement_closes('fixture-checking');
  IF ROW(item.period_start,item.period_end,item.source,item.source_object,item.version,
      item.approved_balance,item.needs_review)
    IS DISTINCT FROM ROW(DATE '2034-03-01',DATE '2034-03-31','fixture'::text,'march'::text,
      1::smallint,9007199254741063::bigint,false)
    THEN RAISE EXCEPTION 'Unexpected provenance: %', item; END IF;
  IF EXISTS (SELECT FROM read_statement_closes('fixture-other')) THEN
    RAISE EXCEPTION 'Account-scoped read leaked'; END IF;

  SELECT jsonb_agg(to_jsonb(c) ORDER BY account,through_day) INTO checks_before FROM checkpoints c;
  SELECT jsonb_agg(to_jsonb(p) ORDER BY account,period_end) INTO provenance_before FROM statement_close_provenance p;
  IF approve_statement_close('fixture-checking','2034-03-01','2034-03-31','fixture','march',9007199254741063)
    <> 'replayed' THEN RAISE EXCEPTION 'Expected exact replay'; END IF;
  BEGIN
    PERFORM approve_statement_close('fixture-checking','2034-03-01','2034-03-30','fixture','march',9007199254741063);
    RAISE EXCEPTION 'Changed period accepted';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  BEGIN
    PERFORM approve_statement_close('fixture-checking','2034-03-01','2034-03-31','fixture','march',9007199254741064);
    RAISE EXCEPTION 'Changed amount accepted';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  BEGIN
    PERFORM approve_statement_close('fixture-checking','2034-03-01','2034-03-31','fixture','other-source-object',9007199254741063);
    RAISE EXCEPTION 'Provenance conflict accepted';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  BEGIN
    PERFORM approve_statement_close('fixture-other','2034-03-01','2034-03-31','fixture','march',1379);
    RAISE EXCEPTION 'Existing ordinary checkpoint overwritten';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  BEGIN
    PERFORM approve_statement_close('fixture-checking','2034-04-01','2034-04-30','fixture','april',9007199254741714);
    RAISE EXCEPTION 'Unbalanced April close accepted';
  EXCEPTION WHEN invalid_parameter_value THEN
    IF SQLERRM <> 'Statement close does not reconcile to ledger' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM approve_statement_close('fixture-checking','2034-04-01','2034-04-30','fixture','april',9007199254741713.1);
    RAISE EXCEPTION 'Fractional cents accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  IF checks_before IS DISTINCT FROM (SELECT jsonb_agg(to_jsonb(c) ORDER BY account,through_day) FROM checkpoints c)
    OR provenance_before IS DISTINCT FROM (SELECT jsonb_agg(to_jsonb(p) ORDER BY account,period_end) FROM statement_close_provenance p)
    THEN RAISE EXCEPTION 'Refusal or replay changed state'; END IF;

  UPDATE workbook_entries SET delta = 51 WHERE workbook='fictional' AND sheet='Checking' AND source_row=2;
  IF NOT (SELECT needs_review FROM read_statement_closes('fixture-checking')) THEN
    RAISE EXCEPTION 'Historical edit did not invalidate approval'; END IF;
  IF approve_statement_close('fixture-checking','2034-03-01','2034-03-31','fixture','march',9007199254741063) <> 'replayed'
    OR NOT (SELECT needs_review FROM read_statement_closes('fixture-checking'))
    THEN RAISE EXCEPTION 'Replay revived stale approval'; END IF;
  BEGIN
    PERFORM approve_statement_close('fixture-checking','2034-04-01','2034-04-30','fixture','april',9007199254741713);
    RAISE EXCEPTION 'Used flagged opening';
  EXCEPTION WHEN invalid_parameter_value THEN
    IF SQLERRM <> 'Valid prior-day opening checkpoint required' THEN RAISE; END IF;
  END;
  IF other_before IS DISTINCT FROM (SELECT jsonb_agg(to_jsonb(c) ORDER BY through_day) FROM checkpoints c
    WHERE account = 'fixture-other') THEN RAISE EXCEPTION 'Competing account changed'; END IF;
  RAISE NOTICE 'Accepted v1 close 9007199254741063 on 2034-03-31; exact replay, atomic conflicts/refusals, historical invalidation and competing account isolation passed.';
END $$;

