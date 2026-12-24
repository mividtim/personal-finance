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
ALTER TABLE public.check_intent ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_observation ENABLE ROW LEVEL SECURITY;
\ir ../db/optional/candidate-scope.sql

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
CREATE ROLE forecast_app LOGIN NOINHERIT;
INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day)
  VALUES ('forecast_app','forecast','fictional-checking','2033-12-31','2035-12-31');
GRANT USAGE ON SCHEMA public TO forecast_app, no_forecast;
GRANT EXECUTE ON FUNCTION public.candidate_forecast_snapshot(text,date,date,date,date) TO forecast_app;

SET SESSION AUTHORIZATION forecast_app;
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
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION no_forecast;
DO $$ BEGIN
  BEGIN PERFORM public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-31',NULL,NULL);
    RAISE EXCEPTION 'Public function execution allowed'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION candidate_legacy;
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.read_scheduled_entries('fictional-checking') WHERE effective >= DATE '2035-01-01')
    OR EXISTS (SELECT FROM public.read_check_cutoff('fictional-checking','2034-12-31','2035-01-05'))
  THEN RAISE EXCEPTION 'Legacy default widened'; END IF;
  BEGIN PERFORM public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-31',NULL,NULL);
    RAISE EXCEPTION 'Legacy role silently opted in'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET SESSION AUTHORIZATION;

BEGIN;
DROP POLICY candidate_forecast_read ON public.scheduled_entries;
SET SESSION AUTHORIZATION forecast_app;
DO $$ BEGIN
  BEGIN PERFORM public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-31',NULL,NULL);
    RAISE EXCEPTION 'RLS drift returned misleading result'; EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL; END;
END $$;
ROLLBACK;

UPDATE public.checkpoints SET needs_review = true WHERE account = 'fictional-checking' AND through_day = '2034-12-31';
SET SESSION AUTHORIZATION forecast_app;
DO $$ BEGIN
  IF public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-31',NULL,NULL)->'closes'
    IS DISTINCT FROM '[]'::jsonb THEN RAISE EXCEPTION 'Invalidated close visible'; END IF;
  BEGIN PERFORM public.candidate_forecast_snapshot('fictional-checking','2033-12-31','2035-12-31','2034-12-31','2035-01-05');
    RAISE EXCEPTION 'Invalidated close accepted'; EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
END $$;
RESET SESSION AUTHORIZATION;

-- Separate DBA-provisioned windows exercise real login identity and account boundaries.
\ir ../db/optional/candidate-schedule-edit.sql
CREATE ROLE forecast_river LOGIN NOINHERIT;
CREATE ROLE forecast_harbor LOGIN NOINHERIT;
CREATE ROLE schedule_river LOGIN NOINHERIT;
CREATE ROLE schedule_harbor LOGIN NOINHERIT;
CREATE ROLE scope_absent LOGIN NOINHERIT;
INSERT INTO accounts VALUES ('synthetic-river','USD'), ('synthetic-harbor','USD'), ('synthetic-euro','EUR');
INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day) VALUES
  ('forecast_river','forecast','synthetic-river','2041-01-01','2042-03-01'),
  ('forecast_harbor','forecast','synthetic-harbor','2052-01-01','2053-03-01'),
  ('schedule_river','schedule','synthetic-river','2041-02-01','2041-02-28'),
  ('schedule_harbor','schedule','synthetic-harbor','2052-03-01','2052-03-31');

DO $$ BEGIN
  BEGIN
    INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day)
      VALUES ('scope_absent','forecast','synthetic-euro','2041-01-01','2042-03-01');
    RAISE EXCEPTION 'Non-USD account provisioned';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  BEGIN
    INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day)
      VALUES ('scope_absent','forecast','missing','2041-01-01','2042-03-01');
    RAISE EXCEPTION 'Missing account provisioned';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  BEGIN
    INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day)
      VALUES ('scope_absent','schedule','synthetic-river','-infinity','infinity');
    RAISE EXCEPTION 'Nonfinite scope provisioned';
  EXCEPTION WHEN check_violation THEN NULL; END;
END $$;

INSERT INTO checkpoints (account, through_day, balance)
SELECT 'synthetic-river', DATE '2041-01-01' + i, 9007199254740993 FROM generate_series(0,24) i
UNION ALL SELECT 'synthetic-harbor', DATE '2052-01-01', 700;
INSERT INTO statement_close_provenance (account,period_start,period_end,source,source_object,approved_balance)
SELECT account,through_day,through_day,'test',through_day::text,balance FROM checkpoints
WHERE account IN ('synthetic-river','synthetic-harbor');
INSERT INTO scheduled_entries (account,id,effective,position,description,delta) VALUES
  ('synthetic-river','inside','2041-02-01',1,'River inside',-3),
  ('synthetic-river','outside','2041-01-20',1,'River outside schedule window',-5),
  ('synthetic-harbor','inside','2052-03-01',1,'Harbor inside',-7),
  ('synthetic-harbor','harbor-only','2052-03-03',1,'Harbor only',-11);

GRANT USAGE ON SCHEMA public TO forecast_river, forecast_harbor, schedule_river, schedule_harbor, scope_absent;
GRANT EXECUTE ON FUNCTION public.candidate_forecast_snapshot(text,date,date,date,date)
  TO forecast_river, forecast_harbor, scope_absent;
GRANT EXECUTE ON FUNCTION public.candidate_edit_scheduled_entry(text,date,bigint,text,bigint)
  TO schedule_river, schedule_harbor, scope_absent;
GRANT forecast_river TO scope_absent;

SET SESSION AUTHORIZATION scope_absent;
SET ROLE forecast_river;
DO $$ BEGIN
  BEGIN PERFORM public.candidate_forecast_snapshot('synthetic-river','2041-01-01','2042-03-01',NULL,NULL);
    RAISE EXCEPTION 'SET ROLE supplied a scope'; EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL; END;
  BEGIN UPDATE easywind_scope.capability SET first_day = '2040-01-01';
    RAISE EXCEPTION 'Caller changed scope'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
RESET SESSION AUTHORIZATION;

SET SESSION AUTHORIZATION forecast_river;
DO $$
DECLARE r jsonb;
BEGIN
  r := public.candidate_forecast_snapshot('synthetic-river','2041-01-01','2042-03-01',NULL,NULL);
  IF jsonb_array_length(r->'closes') <> 24 OR r->'closes'->23->>'date' <> '2041-01-02'
  THEN RAISE EXCEPTION 'Expected newest 24 of 25 approved closes'; END IF;
  r := public.candidate_forecast_snapshot('synthetic-river','2041-01-01','2042-03-01','2041-01-01','2042-01-02');
  IF r->>'openingBalance' <> '9007199254740993' OR jsonb_array_length(r->'scheduled') <> 2
  THEN RAISE EXCEPTION 'Wrong account or exact cents in 366-day forecast'; END IF;
  BEGIN PERFORM public.candidate_forecast_snapshot('synthetic-river','2041-01-01','2042-03-01','2041-01-01','2042-01-03');
    RAISE EXCEPTION '367-day forecast accepted'; EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  BEGIN PERFORM public.candidate_forecast_snapshot('synthetic-harbor','2052-01-01','2053-03-01',NULL,NULL);
    RAISE EXCEPTION 'Other configured account accepted'; EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  BEGIN PERFORM public.candidate_edit_scheduled_entry('inside','2041-02-02',1,'Wrong role',0);
    RAISE EXCEPTION 'Forecast login edited schedule'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET SESSION AUTHORIZATION;

SET SESSION AUTHORIZATION forecast_harbor;
DO $$ BEGIN
  IF public.candidate_forecast_snapshot('synthetic-harbor','2052-01-01','2053-03-01','2052-01-01','2052-03-02')
    ->'scheduled'->0->>'delta' IS DISTINCT FROM '-7'
  THEN RAISE EXCEPTION 'Second login did not use its account and dates'; END IF;
END $$;
RESET SESSION AUTHORIZATION;

BEGIN;
ALTER TABLE public.scheduled_entries DISABLE ROW LEVEL SECURITY;
SET SESSION AUTHORIZATION forecast_river;
DO $$ BEGIN
  BEGIN PERFORM public.candidate_forecast_snapshot('synthetic-river','2041-01-01','2042-03-01',NULL,NULL);
    RAISE EXCEPTION 'Disabled forecast RLS accepted'; EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL; END;
END $$;
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION schedule_river;
DO $$ BEGIN
  BEGIN PERFORM public.candidate_edit_scheduled_entry('inside','2041-02-02',1,'Disabled RLS',0);
    RAISE EXCEPTION 'Disabled schedule RLS accepted'; EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL; END;
END $$;
RESET SESSION AUTHORIZATION;
ROLLBACK;

BEGIN;
ALTER POLICY candidate_forecast_read ON public.scheduled_entries USING (true);
SET SESSION AUTHORIZATION forecast_river;
DO $$ BEGIN
  BEGIN PERFORM public.candidate_forecast_snapshot('synthetic-river','2041-01-01','2042-03-01',NULL,NULL);
    RAISE EXCEPTION 'Changed forecast policy accepted'; EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL; END;
END $$;
RESET SESSION AUTHORIZATION;
ROLLBACK;

-- A positive precheck still reaches a database WITH CHECK on the final row.
CREATE FUNCTION public.test_scope_schedule_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.description = 'Synthetic RLS test' THEN NEW.effective := DATE '2041-03-01'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER scope_schedule_rewrite BEFORE UPDATE ON public.scheduled_entries
  FOR EACH ROW EXECUTE FUNCTION public.test_scope_schedule_rewrite();

SET SESSION AUTHORIZATION schedule_river;
DO $$ BEGIN
  BEGIN PERFORM public.candidate_edit_scheduled_entry('outside','2041-02-02',1,'Outside source',0);
    RAISE EXCEPTION 'Out-of-window old row accepted'; EXCEPTION WHEN no_data_found THEN NULL; END;
  BEGIN PERFORM public.candidate_edit_scheduled_entry('harbor-only','2041-02-02',1,'Other account',0);
    RAISE EXCEPTION 'Other account edit accepted'; EXCEPTION WHEN no_data_found THEN NULL; END;
  BEGIN PERFORM public.candidate_edit_scheduled_entry('inside','2041-03-01',1,'Outside target',0);
    RAISE EXCEPTION 'Out-of-window requested date accepted'; EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  BEGIN PERFORM public.candidate_edit_scheduled_entry('inside','2041-02-02',1,'Synthetic RLS test',0);
    RAISE EXCEPTION 'Out-of-window final row accepted'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN UPDATE public.scheduled_entries SET delta = 0;
    RAISE EXCEPTION 'Schedule login obtained raw write'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  IF (SELECT array_agg(delta ORDER BY account,id) FROM scheduled_entries
    WHERE account IN ('synthetic-river','synthetic-harbor')) IS DISTINCT FROM ARRAY[-11,-7,-3,-5]::bigint[]
  THEN RAISE EXCEPTION 'Denied edits changed scheduled data'; END IF;
END $$;
SET SESSION AUTHORIZATION schedule_river;
SELECT public.candidate_edit_scheduled_entry('inside','2041-02-28',1,'River updated',-4);
RESET SESSION AUTHORIZATION;
SET SESSION AUTHORIZATION schedule_harbor;
SELECT public.candidate_edit_scheduled_entry('inside','2052-03-31',1,'Harbor updated',-8);
RESET SESSION AUTHORIZATION;
DO $$ BEGIN
  IF (SELECT array_agg(effective ORDER BY account) FROM scheduled_entries
    WHERE account IN ('synthetic-river','synthetic-harbor') AND id = 'inside')
    IS DISTINCT FROM ARRAY[DATE '2052-03-31',DATE '2041-02-28']
  THEN RAISE EXCEPTION 'Configured edits missed their own accounts'; END IF;
END $$;
\echo Verified two DBA-provisioned forecast and schedule scopes, session identity, RLS drift and old/new row enforcement.

-- Preserve real effects from earlier checks without enumerating their history.
INSERT INTO scheduled_entries (account,id,effective,position,description,delta) VALUES
  ('synthetic-river','in-window-check','2041-01-03',1,'In-window check',-12),
  ('synthetic-river','carried-check','2040-12-14',1,'Carried check',-23),
  ('synthetic-river','settled-before-scope','2040-12-15',1,'Settled private detail',-31),
  ('synthetic-river','clears-after-scope','2041-01-02',1,'Posting outside scope',-41);
SELECT record_check_intent('synthetic-river','in-window-check','2041-01-06');
SELECT record_check_intent('synthetic-river','carried-check','2041-01-05');
SELECT record_check_intent('synthetic-river','settled-before-scope','2040-12-20');
SELECT record_check_intent('synthetic-river','clears-after-scope','2041-01-07');
INSERT INTO workbook_entries (workbook,sheet,source_row,account,effective,description,delta) VALUES
  ('synthetic','history',2,'synthetic-river','2040-12-22','Settled private posting',-31),
  ('synthetic','history',3,'synthetic-river','2042-03-02','Future private posting',-41);
SELECT record_check_observation('synthetic-river','synthetic','history',2);
SELECT record_check_observation('synthetic-river','synthetic','history',3);
SELECT confirm_check_match('synthetic-river','synthetic','history',2,'settled-before-scope');
SELECT confirm_check_match('synthetic-river','synthetic','history',3,'clears-after-scope');
-- The fixture close already represents settled history.
UPDATE checkpoints SET needs_review = false WHERE account = 'synthetic-river' AND through_day = '2041-01-01';

SET SESSION AUTHORIZATION forecast_river;
DO $$
DECLARE r jsonb; effect numeric;
BEGIN
  r := public.candidate_forecast_snapshot('synthetic-river','2041-01-01','2042-03-01','2041-01-01','2041-01-08');
  SELECT sum((e->>'delta')::numeric) INTO effect FROM jsonb_array_elements(r->'checks') e;
  IF r->'checks' IS DISTINCT FROM '[
    {"id":"carried-check","state":"outstanding","date":"2041-01-05","delta":"-23"},
    {"id":"in-window-check","state":"outstanding","date":"2041-01-06","delta":"-12"}
  ]'::jsonb OR r->'scheduled' IS DISTINCT FROM '[]'::jsonb
    OR (r->>'needsReview')::boolean IS DISTINCT FROM false
    OR (r->>'openingBalance')::numeric + effect IS DISTINCT FROM 9007199254740958
    OR r::text ~ 'settled-before-scope|clears-after-scope|private|2040-12|2042-03-02'
  THEN RAISE EXCEPTION 'Forecast exposed history or changed check effects'; END IF;
  BEGIN PERFORM check_id FROM public.check_intent;
    RAISE EXCEPTION 'Forecast login received raw check history'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM posted_on FROM public.check_observation;
    RAISE EXCEPTION 'Forecast login received raw posting history'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET SESSION AUTHORIZATION;

-- A real carried-forward posting supersedes the earlier clearing estimate.
INSERT INTO workbook_entries (workbook,sheet,source_row,account,effective,description,delta)
  VALUES ('synthetic','history',5,'synthetic-river','2041-01-07','Carried payment posted',-23);
SELECT record_check_observation('synthetic-river','synthetic','history',5);
SELECT confirm_check_match('synthetic-river','synthetic','history',5,'carried-check');
SET SESSION AUTHORIZATION forecast_river;
DO $$
DECLARE r jsonb;
BEGIN
  r := public.candidate_forecast_snapshot('synthetic-river','2041-01-01','2042-03-01','2041-01-01','2041-01-06');
  IF r->'checks' IS DISTINCT FROM '[{"id":"in-window-check","state":"outstanding","date":"2041-01-06","delta":"-12"}]'::jsonb
  THEN RAISE EXCEPTION 'Carried estimate survived authoritative matching'; END IF;
  r := public.candidate_forecast_snapshot('synthetic-river','2041-01-01','2042-03-01','2041-01-01','2041-01-07');
  IF r->'checks'->1 IS DISTINCT FROM '{"id":"carried-check","state":"posted","date":"2041-01-07","delta":"-23"}'::jsonb
  THEN RAISE EXCEPTION 'Carried posting did not replace the clearing estimate'; END IF;
END $$;
RESET SESSION AUTHORIZATION;

INSERT INTO scheduled_entries (account,id,effective,position,description,delta)
  VALUES ('synthetic-river','older-overdue-check','2040-12-16',1,'Older private assumption',-9);
SELECT record_check_intent('synthetic-river','older-overdue-check','2040-12-21');
SET SESSION AUTHORIZATION forecast_river;
DO $$ BEGIN
  IF public.candidate_forecast_snapshot('synthetic-river','2041-01-01','2042-03-01','2041-01-01','2041-01-02')
    -> 'needsReview' IS DISTINCT FROM 'true'::jsonb
  THEN RAISE EXCEPTION 'Older overdue check did not set the review flag'; END IF;
END $$;
RESET SESSION AUTHORIZATION;

-- Resolve the overdue check, then exercise the aggregate for 401 older unmatched
-- observations independently. They do not consume the detail budget.
INSERT INTO workbook_entries (workbook,sheet,source_row,account,effective,description,delta)
  VALUES ('synthetic','history',4,'synthetic-river','2040-12-24','Older overdue settled',-9);
SELECT record_check_observation('synthetic-river','synthetic','history',4);
SELECT confirm_check_match('synthetic-river','synthetic','history',4,'older-overdue-check');
INSERT INTO workbook_entries (workbook,sheet,source_row,account,effective,description,delta)
  SELECT 'synthetic','unmatched',i,'synthetic-river','2040-12-26','Unmatched private history',-7
  FROM generate_series(2,402) i;
INSERT INTO check_observation (workbook,sheet,source_row,account,posted_on,delta)
  SELECT workbook,sheet,source_row,account,effective,delta FROM workbook_entries WHERE sheet='unmatched';
UPDATE checkpoints SET needs_review = false WHERE account = 'synthetic-river' AND through_day = '2041-01-01';
SET SESSION AUTHORIZATION forecast_river;
DO $$
DECLARE r jsonb;
BEGIN
  r := public.candidate_forecast_snapshot('synthetic-river','2041-01-01','2042-03-01','2041-01-01','2041-01-02');
  IF r->'needsReview' IS DISTINCT FROM 'true'::jsonb OR r->'checks' IS DISTINCT FROM '[]'::jsonb
    OR r->>'openingBalance' IS DISTINCT FROM '9007199254740993'
  THEN RAISE EXCEPTION 'Older unresolved postings were exposed or did not set the review flag'; END IF;
END $$;
RESET SESSION AUTHORIZATION;

BEGIN;
INSERT INTO scheduled_entries (account,id,effective,position,description,delta)
  SELECT 'synthetic-river','budget-' || i,'2041-01-08',i,'Budget fixture',1 FROM generate_series(1,399) i;
SET SESSION AUTHORIZATION forecast_river;
DO $$ BEGIN
  BEGIN
    PERFORM public.candidate_forecast_snapshot('synthetic-river','2041-01-01','2042-03-01','2041-01-01','2041-01-08');
    RAISE EXCEPTION 'Over 400 combined details accepted';
  EXCEPTION WHEN program_limit_exceeded THEN NULL; END;
END $$;
RESET SESSION AUTHORIZATION;
ROLLBACK;

BEGIN;
INSERT INTO scheduled_entries (account,id,effective,position,description,delta)
  VALUES ('synthetic-river','escaped-budget','2041-01-08',1,repeat('"',140000),1);
SET SESSION AUTHORIZATION forecast_river;
DO $$ BEGIN
  BEGIN
    PERFORM public.candidate_forecast_snapshot('synthetic-river','2041-01-01','2042-03-01','2041-01-01','2041-01-08');
    RAISE EXCEPTION 'Over 256 KiB serialized response accepted';
  EXCEPTION WHEN program_limit_exceeded THEN NULL; END;
END $$;
RESET SESSION AUTHORIZATION;
ROLLBACK;
\echo Verified historical check minimization, carried-forward exact cents, aggregate review, execute-only access, and response budgets.
