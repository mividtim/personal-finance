-- Test-only DDL. The unchanged loopback app requests a literal postgres login;
-- this separate cluster bootstraps its administrative identity as fixture_admin.
BEGIN;
REVOKE ALL ON DATABASE easywind_synthetic FROM PUBLIC;
GRANT CONNECT ON DATABASE easywind_synthetic TO postgres;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO postgres;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
GRANT EXECUTE ON FUNCTION read_scheduled_entries(text), read_statement_closes(text),
  edit_scheduled_entry(text,text,date,bigint,text,bigint) TO postgres;
GRANT SELECT ON scheduled_entries, checkpoints, statement_close_provenance TO postgres;
GRANT UPDATE (effective, position, description, delta) ON scheduled_entries TO postgres;
ALTER TABLE scheduled_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE statement_close_provenance ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_schedule ON scheduled_entries TO postgres
  USING (account = 'fictional-checking' AND effective BETWEEN DATE '2034-01-01' AND DATE '2034-12-31')
  WITH CHECK (account = 'fictional-checking' AND effective BETWEEN DATE '2034-01-01' AND DATE '2034-12-31');
CREATE POLICY fixture_checkpoint ON checkpoints FOR SELECT TO postgres USING (account = 'fictional-checking');
CREATE POLICY fixture_close ON statement_close_provenance FOR SELECT TO postgres USING (account = 'fictional-checking');
-- Expose only the exact cutoff read used by the fixture app; keep all check
-- and posting tables, the underlying arbitrary-account read and mutations
-- unavailable to the login. No such grants or wrapper ship in migrations.
ALTER FUNCTION public.read_check_cutoff(text,date,date) RENAME TO fixture_check_cutoff_impl;
CREATE FUNCTION public.read_check_cutoff(a text, cutoff date, horizon date)
RETURNS TABLE (check_id text, issued_on date, assumed_on date, posted_on date,
  posting_key text, check_state text, forecast_on date, forecast_delta bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF a IS DISTINCT FROM 'fictional-checking'
    OR cutoff IS NULL OR cutoff NOT BETWEEN DATE '2033-12-31' AND DATE '2034-12-31'
    OR horizon IS DISTINCT FROM DATE '2034-12-31'
    OR NOT EXISTS (SELECT FROM public.read_statement_closes('fictional-checking') AS c
      WHERE c.period_end = cutoff AND NOT c.needs_review)
  THEN RETURN; END IF;
  RETURN QUERY SELECT * FROM public.fixture_check_cutoff_impl('fictional-checking', cutoff, horizon);
END $$;
REVOKE ALL ON FUNCTION public.read_check_cutoff(text,date,date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.read_check_cutoff(text,date,date) TO postgres;
COMMIT;
