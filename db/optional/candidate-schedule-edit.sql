-- One-time DBA installation after candidate-scope.sql and db/007.
-- The DBA enables RLS and provisions caller access separately.
BEGIN;
CREATE ROLE easywind_schedule_edit_definer NOLOGIN NOINHERIT NOBYPASSRLS;
GRANT USAGE ON SCHEMA public, easywind_scope TO easywind_schedule_edit_definer;
GRANT SELECT ON easywind_scope.capability TO easywind_schedule_edit_definer;
GRANT EXECUTE ON FUNCTION easywind_scope.for_session(text),
  easywind_scope.allows(text,text,date),
  easywind_scope.has_policy(regclass,name,"char",text,text) TO easywind_schedule_edit_definer;
GRANT SELECT (account, id, effective), UPDATE (effective, position, description, delta)
  ON public.scheduled_entries TO easywind_schedule_edit_definer;
GRANT EXECUTE ON FUNCTION public.edit_scheduled_entry(text,text,date,bigint,text,bigint)
  TO easywind_schedule_edit_definer;
CREATE POLICY candidate_schedule_edit ON public.scheduled_entries TO easywind_schedule_edit_definer
  USING (easywind_scope.allows('schedule', account, effective))
  WITH CHECK (easywind_scope.allows('schedule', account, effective));

CREATE FUNCTION public.candidate_edit_scheduled_entry(
  entry_id text, entry_day date, entry_position bigint, entry_description text, entry_delta bigint
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET row_security = on AS $$
DECLARE
  selected easywind_scope.capability;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed'
  THEN RAISE EXCEPTION 'Candidate schedule scope unavailable' USING ERRCODE = '55000'; END IF;
  selected := easywind_scope.for_session('schedule');
  IF selected.account IS NULL
  THEN RAISE EXCEPTION 'Candidate schedule scope unavailable' USING ERRCODE = '55000'; END IF;
  IF entry_day IS NULL OR entry_day NOT BETWEEN selected.first_day AND selected.last_day
  THEN RAISE EXCEPTION 'Candidate scheduled date refused' USING ERRCODE = '22023'; END IF;
  PERFORM account FROM public.scheduled_entries WHERE false;
  IF NOT easywind_scope.has_policy('public.scheduled_entries', 'candidate_schedule_edit', '*',
    'easywind_scope.allows(''schedule''::text, account, effective)',
    'easywind_scope.allows(''schedule''::text, account, effective)')
  THEN RAISE EXCEPTION 'Candidate schedule edit policy unavailable' USING ERRCODE = '55000'; END IF;
  PERFORM public.edit_scheduled_entry(selected.account, entry_id, entry_day, entry_position,
    entry_description, entry_delta);
END $$;
ALTER FUNCTION public.candidate_edit_scheduled_entry(text,date,bigint,text,bigint)
  OWNER TO easywind_schedule_edit_definer;
REVOKE ALL ON FUNCTION public.candidate_edit_scheduled_entry(text,date,bigint,text,bigint) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(p.proacl) acl
    WHERE p.oid = 'public.candidate_edit_scheduled_entry(text,date,bigint,text,bigint)'::regprocedure
      AND acl.grantee <> p.proowner
  ) THEN
    RAISE EXCEPTION 'Unexpected candidate schedule edit privileges' USING ERRCODE = '42501';
  END IF;
END $$;
COMMIT;
