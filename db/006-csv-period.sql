BEGIN;
CREATE TABLE IF NOT EXISTS csv_period_batches (
  account text NOT NULL,
  batch_key text NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  opening bigint NOT NULL,
  closing bigint NOT NULL,
  normalized_rows jsonb NOT NULL,
  PRIMARY KEY (account, batch_key),
  FOREIGN KEY (account, period_end) REFERENCES statement_close_provenance(account, period_end)
);

-- Internal, invoker-rights operation. normalized_rows follows the CSV normalizer:
-- [record number, ISO day, account, description, signed integer cents as text].
-- A stable source/batch key is supplied by the caller. Pass the whole valid
-- single-account batch, not a selection made by silently discarding invalid rows.
CREATE OR REPLACE FUNCTION stage_csv_period(
  selected_account text, batch text, start_day date, end_day date,
  stated_open numeric, stated_close numeric, normalized_rows jsonb
) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  item jsonb;
  canonical jsonb;
  original csv_period_batches%ROWTYPE;
  source_workbook text := jsonb_build_array('csv-period-v1', selected_account, batch)::text;
  total numeric;
BEGIN
  IF selected_account IS NULL OR btrim(selected_account) = '' OR length(selected_account) > 512
    OR batch IS NULL OR btrim(batch) = '' OR length(batch) > 512
    OR start_day IS NULL OR end_day IS NULL OR end_day > DATE '9999-12-31'
    OR start_day NOT BETWEEN DATE '0001-01-02' AND end_day
    OR stated_open IS NULL OR stated_open <> trunc(stated_open)
    OR stated_open NOT BETWEEN '-9223372036854775808'::numeric AND '9223372036854775807'::numeric
    OR stated_close IS NULL OR stated_close <> trunc(stated_close)
    OR stated_close NOT BETWEEN '-9223372036854775808'::numeric AND '9223372036854775807'::numeric
    OR jsonb_typeof(normalized_rows) IS DISTINCT FROM 'array'
  THEN RAISE EXCEPTION 'Invalid CSV period input' USING ERRCODE = '22023'; END IF;
  IF jsonb_array_length(normalized_rows) NOT BETWEEN 1 AND 400 THEN
    RAISE EXCEPTION 'CSV period requires 1 to 400 rows' USING ERRCODE = '22023';
  END IF;

  FOR item IN SELECT value FROM jsonb_array_elements(normalized_rows) LOOP
    IF jsonb_typeof(item) <> 'array' THEN
      RAISE EXCEPTION 'Invalid normalized CSV row' USING ERRCODE = '22023';
    END IF;
    IF jsonb_array_length(item) <> 5
      OR jsonb_typeof(item->0) IS DISTINCT FROM 'number'
      OR (item->>0) !~ '^[1-9][0-9]{0,9}$'
      OR jsonb_typeof(item->1) IS DISTINCT FROM 'string'
      OR (item->>1) !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      OR (item->>2) IS DISTINCT FROM selected_account
      OR jsonb_typeof(item->2) IS DISTINCT FROM 'string'
      OR jsonb_typeof(item->3) IS DISTINCT FROM 'string' OR btrim(item->>3) = '' OR length(item->>3) > 512
      OR jsonb_typeof(item->4) IS DISTINCT FROM 'string'
      OR (item->>4) !~ '^(0|-?[1-9][0-9]{0,18})$'
    THEN RAISE EXCEPTION 'Invalid normalized CSV row' USING ERRCODE = '22023'; END IF;
    IF (item->>0)::numeric NOT BETWEEN 2 AND 2147483647
      OR (item->>1)::date NOT BETWEEN start_day AND end_day
      OR (item->>4)::numeric NOT BETWEEN '-9223372036854775808'::numeric AND '9223372036854775807'::numeric
    THEN RAISE EXCEPTION 'CSV row outside supported range' USING ERRCODE = '22023'; END IF;
  END LOOP;

  IF EXISTS (SELECT FROM jsonb_array_elements(normalized_rows) r GROUP BY r->0 HAVING count(*) > 1)
    OR EXISTS (SELECT FROM jsonb_array_elements(normalized_rows) r
      GROUP BY r->1, r->2, r->3, r->4 HAVING count(*) > 1)
  THEN RAISE EXCEPTION 'Ambiguous duplicate CSV rows' USING ERRCODE = '22023'; END IF;
  SELECT jsonb_agg(r ORDER BY (r->>0)::integer), sum((r->>4)::numeric)
    INTO canonical, total FROM jsonb_array_elements(normalized_rows) r;
  IF stated_open + total <> stated_close THEN
    RAISE EXCEPTION 'CSV period does not reconcile to the entered balances' USING ERRCODE = '22023';
  END IF;

  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'CSV period staging requires READ COMMITTED' USING ERRCODE = '0A000';
  END IF;
  -- Preserve native approval's lock order. EXCLUSIVE prevents two writers
  -- from both getting a compatible read lock and then trying to upgrade.
  LOCK TABLE transfers IN SHARE MODE;
  LOCK TABLE workbook_entries IN EXCLUSIVE MODE;
  LOCK TABLE checkpoints IN SHARE ROW EXCLUSIVE MODE;

  SELECT * INTO original FROM csv_period_batches b WHERE b.account = selected_account AND b.batch_key = batch;
  IF FOUND THEN
    IF original.period_start = start_day AND original.period_end = end_day
      AND original.opening = stated_open AND original.closing = stated_close
      AND original.normalized_rows = canonical
      AND (SELECT jsonb_agg(jsonb_build_array(w.source_row,w.effective,w.account,w.description,w.delta::text)
             ORDER BY w.source_row) FROM workbook_entries w
           WHERE w.workbook = source_workbook AND w.sheet = 'csv') = canonical
      THEN
      IF EXISTS (SELECT FROM statement_close_provenance p WHERE p.account = selected_account
        AND p.source = 'csv-period-v1' AND p.source_object = batch)
        AND approve_statement_close(selected_account,start_day,end_day,'csv-period-v1',batch,stated_close) = 'replayed'
      THEN RETURN 'replayed'; END IF;
    END IF;
    RAISE EXCEPTION 'Conflicting or changed CSV batch replay' USING ERRCODE = '23505';
  END IF;

  IF NOT EXISTS (SELECT FROM checkpoints c WHERE c.account = selected_account
    AND c.through_day = start_day - 1 AND NOT c.needs_review AND c.balance = stated_open)
  THEN RAISE EXCEPTION 'Entered opening must match valid prior-day checkpoint' USING ERRCODE = '22023'; END IF;
  -- v1 does not guess whether an existing posting is a duplicate, a match
  -- or an unrelated entry; even offsetting pre-existing entries are refused.
  IF EXISTS (SELECT FROM postings p WHERE p.account = selected_account
    AND p.effective BETWEEN start_day AND end_day)
    OR EXISTS (SELECT FROM workbook_entries w WHERE w.workbook = source_workbook AND w.sheet = 'csv')
    OR EXISTS (SELECT FROM statement_close_provenance p WHERE p.account = selected_account
      AND p.source = 'csv-period-v1' AND p.source_object = batch)
  THEN RAISE EXCEPTION 'CSV period or source already contains ledger data' USING ERRCODE = '23505'; END IF;

  INSERT INTO workbook_entries (workbook,sheet,source_row,account,effective,description,delta)
    SELECT source_workbook,'csv',(r->>0)::integer,selected_account,(r->>1)::date,r->>3,(r->>4)::bigint
      FROM jsonb_array_elements(canonical) r;
  IF approve_statement_close(selected_account,start_day,end_day,'csv-period-v1',batch,stated_close) <> 'accepted'
  THEN RAISE EXCEPTION 'CSV period failed native approval' USING ERRCODE = '23505'; END IF;
  INSERT INTO csv_period_batches VALUES (selected_account,batch,start_day,end_day,stated_open,stated_close,canonical);
  RETURN 'accepted';
END $$;
COMMIT;
