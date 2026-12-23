\set ON_ERROR_STOP on
INSERT INTO accounts(id,currency) VALUES ('fictional-checking','USD'),('unrelated-checking','USD');
INSERT INTO checkpoints(account,through_day,balance) VALUES
 ('fictional-checking','2034-12-30',9007199254740993),('unrelated-checking','2034-12-30',500);
SELECT approve_statement_close('fictional-checking','2034-12-31','2034-12-31','synthetic','close',9007199254740993);
SELECT approve_statement_close('unrelated-checking','2034-12-31','2034-12-31','synthetic','other',500);
INSERT INTO scheduled_entries(account,id,effective,position,description,delta,cancelled) VALUES
 ('fictional-checking','manual','2035-01-02',1,'Fictional manual',-103,false),
 ('fictional-checking','matched','2034-12-28',1,'Fictional matched',-121,false),
 ('fictional-checking','outstanding','2034-12-29',1,'Fictional outstanding',-229,false),
 ('fictional-checking','future','2036-01-01',1,'Outside period',-301,false),
 ('fictional-checking','cancelled','2035-01-02',2,'Fictional cancelled',-1000,true),
 ('unrelated-checking','protected-other','2035-01-02',1,'Outside scope',-99999,false);
INSERT INTO workbook_entries(workbook,sheet,source_row,account,effective,description,delta) VALUES
 ('fictional','posted',2,'fictional-checking','2035-01-03','Fictional posted check',-121);
SELECT record_check_intent('fictional-checking','matched','2035-01-01');
SELECT record_check_intent('fictional-checking','outstanding','2035-01-05');
SELECT record_check_intent('fictional-checking','future','2036-01-02');
SELECT record_check_observation('fictional-checking','fictional','posted',2);
SELECT confirm_check_match('fictional-checking','fictional','posted',2,'matched');

CREATE ROLE candidate_legacy NOINHERIT;
\i :legacy_sql
ALTER POLICY fixture_schedule ON public.scheduled_entries TO candidate_legacy
  USING (account = 'fictional-checking' AND effective BETWEEN DATE '2034-01-01' AND DATE '2034-12-31');

-- Simulate a DBA whose default function grants would silently opt in a caller.
CREATE ROLE no_forecast NOINHERIT;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO no_forecast;
\set ON_ERROR_STOP off
\ir ../db/optional/candidate-forecast-read.sql
\set ON_ERROR_STOP on
SELECT :'LAST_ERROR_SQLSTATE' = 'P1081' AS refused_default_grant \gset
\if :refused_default_grant
\else
  DO $$ BEGIN RAISE EXCEPTION 'Expected refusal of named default EXECUTE'; END $$;
\endif
DO $$ BEGIN
  IF to_regprocedure('public.candidate_forecast_snapshot(text,date,date,date,date)') IS NOT NULL
    OR to_regrole('easywind_forecast_reader_definer') IS NOT NULL
    OR EXISTS (SELECT FROM pg_policy WHERE polname = 'candidate_forecast_read')
  THEN RAISE EXCEPTION 'Refused provisioning left objects behind'; END IF;
END $$;
\echo Verified named default EXECUTE refusal and atomic rollback
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM no_forecast;
\ir ../db/optional/candidate-forecast-read.sql
CREATE ROLE forecast_app NOINHERIT;
GRANT USAGE ON SCHEMA public TO forecast_app, no_forecast;
GRANT EXECUTE ON FUNCTION public.candidate_forecast_snapshot(text,date,date,date,date) TO forecast_app;

SET ROLE forecast_app;
BEGIN READ ONLY;
DO $$
DECLARE r jsonb; total numeric; q date[];
BEGIN
  r := public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-31',NULL,NULL);
  IF r->'scope' IS DISTINCT FROM '{"account":"fictional-checking","firstClose":"2033-12-31","lastDay":"2035-12-31","maxProjectedDays":366,"version":1}'::jsonb
    OR r->'closes' IS DISTINCT FROM '[{"date":"2034-12-31","balance":"9007199254740993"}]'::jsonb
  THEN RAISE EXCEPTION 'Exact scope or picker differs'; END IF;

  r := public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-31','2034-12-31','2035-01-05');
  SELECT sum((e->>'delta')::numeric) INTO total
  FROM jsonb_array_elements((r->'scheduled') || (r->'checks')) e;
  IF total IS DISTINCT FROM -453 OR (r->>'openingBalance')::numeric + total IS DISTINCT FROM 9007199254740540
    OR (r->>'needsReview')::boolean IS DISTINCT FROM false
    OR r->'scheduled' IS DISTINCT FROM '[{"id":"manual","date":"2035-01-02","position":"1","description":"Fictional manual","delta":"-103"}]'::jsonb
    OR r->'checks' IS DISTINCT FROM '[{"id":"matched","state":"posted","date":"2035-01-03","delta":"-121"},{"id":"outstanding","state":"outstanding","date":"2035-01-05","delta":"-229"}]'::jsonb
  THEN RAISE EXCEPTION 'Wrong exact out-of-year snapshot'; END IF;
  r := public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-31','2034-12-31','2035-01-02');
  IF EXISTS (SELECT FROM jsonb_array_elements(r->'checks') e WHERE e->>'delta' IS NOT NULL)
  THEN RAISE EXCEPTION 'Check leaked past requested horizon'; END IF;

  BEGIN PERFORM public.candidate_forecast_snapshot('unrelated-checking','2033-12-31','2035-12-31',NULL,NULL);
    RAISE EXCEPTION 'Other account accepted'; EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  BEGIN PERFORM public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-30',NULL,NULL);
    RAISE EXCEPTION 'Mismatched scope accepted'; EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  FOREACH q SLICE 1 IN ARRAY ARRAY[ARRAY['2034-12-31'::date,NULL],ARRAY['2034-12-31'::date,'2036-01-01'],
    ARRAY['2033-12-31'::date,'2035-01-02'],ARRAY['2034-12-30'::date,'2035-01-02']]
  LOOP
    BEGIN PERFORM public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-31',q[1],q[2]);
      RAISE EXCEPTION 'Invalid range or unapproved close accepted'; EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  END LOOP;
  BEGIN PERFORM id FROM public.scheduled_entries;
    RAISE EXCEPTION 'Raw read allowed'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
COMMIT;
DO $$ BEGIN
  BEGIN UPDATE public.scheduled_entries SET delta = 0;
    RAISE EXCEPTION 'Direct write allowed'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM public.edit_scheduled_entry('fictional-checking','manual','2035-01-02',1,'No',0);
    RAISE EXCEPTION 'Edit execute allowed'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
SET ROLE no_forecast;
DO $$ BEGIN
  BEGIN PERFORM public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-31',NULL,NULL);
    RAISE EXCEPTION 'Public function execution allowed'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
SET ROLE candidate_legacy;
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.read_scheduled_entries('fictional-checking') WHERE effective >= DATE '2035-01-01')
    OR EXISTS (SELECT FROM public.read_check_cutoff('fictional-checking','2034-12-31','2035-01-05'))
  THEN RAISE EXCEPTION 'Legacy default widened'; END IF;
  BEGIN PERFORM public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-31',NULL,NULL);
    RAISE EXCEPTION 'Legacy role silently opted in'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;

BEGIN;
DROP POLICY candidate_forecast_read ON public.scheduled_entries;
SET ROLE forecast_app;
DO $$ BEGIN
  BEGIN PERFORM public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-31',NULL,NULL);
    RAISE EXCEPTION 'RLS drift returned misleading result'; EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL; END;
END $$;
ROLLBACK;

UPDATE public.checkpoints SET needs_review = true WHERE account = 'fictional-checking' AND through_day = '2034-12-31';
SET ROLE forecast_app;
DO $$ BEGIN
  IF public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-31',NULL,NULL)->'closes'
    IS DISTINCT FROM '[]'::jsonb THEN RAISE EXCEPTION 'Invalidated close visible'; END IF;
  BEGIN PERFORM public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-31','2034-12-31','2035-01-05');
    RAISE EXCEPTION 'Invalidated close accepted'; EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
END $$;
RESET ROLE;
