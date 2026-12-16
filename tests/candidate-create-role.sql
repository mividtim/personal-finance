-- Disposable synthetic candidate only. Run as fixture administrator after
-- installing restricted-pg18-role.sql for this exact dedicated login.
BEGIN;
CREATE ROLE candidate_create_definer NOLOGIN;
GRANT USAGE ON SCHEMA public TO candidate_create_definer;
GRANT INSERT ON public.scheduled_entries TO candidate_create_definer;
GRANT INSERT, SELECT ON public.scheduled_create_receipts TO candidate_create_definer;
ALTER TABLE public.scheduled_create_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY candidate_create_receipts ON public.scheduled_create_receipts
  TO candidate_create_definer USING (account = 'fictional-checking')
  WITH CHECK (account = 'fictional-checking');
CREATE POLICY candidate_create_schedule ON public.scheduled_entries
  FOR INSERT TO candidate_create_definer WITH CHECK (
    account = 'fictional-checking' AND effective BETWEEN DATE '2034-01-01' AND DATE '2034-12-31');
GRANT EXECUTE ON FUNCTION public.submit_scheduled_create(text,text,date,bigint,text,bigint),
  public.create_scheduled_entry(text,text,date,bigint,text,bigint) TO candidate_create_definer;

CREATE FUNCTION public.candidate_scheduled_create(entry_id text, entry_day date,
  entry_position bigint, entry_description text, entry_delta bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF entry_id IS NULL OR entry_id !~ '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$'
    OR entry_day IS NULL OR entry_day NOT BETWEEN DATE '2034-01-01' AND DATE '2034-12-31'
    OR entry_position IS NULL OR entry_position NOT BETWEEN 0 AND 999999
    OR entry_description IS NULL OR length(entry_description) > 60 OR entry_description !~ '[^[:space:]]'
    OR entry_delta IS NULL OR entry_delta NOT BETWEEN -999999999 AND 999999999
  THEN RAISE EXCEPTION 'Invalid candidate scheduled entry' USING ERRCODE = '22023'; END IF;
  RETURN public.submit_scheduled_create('fictional-checking', entry_id, entry_day,
    entry_position, entry_description, entry_delta);
END $$;
ALTER FUNCTION public.candidate_scheduled_create(text,date,bigint,text,bigint) OWNER TO candidate_create_definer;
REVOKE ALL ON FUNCTION public.candidate_scheduled_create(text,date,bigint,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.candidate_scheduled_create(text,date,bigint,text,bigint)
  TO easywind_candidate_ci;
COMMIT;
