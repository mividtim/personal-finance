BEGIN;
-- Optional PostgreSQL 18 synthetic rehearsal, not a live provisioning script.
-- Existing invalidation of later checkpoints is intentional native behavior.
-- Requires a trusted public schema, migrations 001, 004 and 006, and a
-- fixture administrator. No login receives permissions below.
DO $$
BEGIN
  IF current_setting('server_version_num')::integer < 180000 THEN
    RAISE EXCEPTION 'Restricted CSV rehearsal requires PostgreSQL 18 or newer';
  END IF;
END $$;

-- Reusing this role name is intentionally refused. Do not attach arbitrary
-- permissions or members to this dedicated definer.
CREATE ROLE easywind_csv_period_definer NOLOGIN NOINHERIT NOREPLICATION NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO easywind_csv_period_definer;
-- Native imports and approvals use stronger locks than SELECT/INSERT allow.
-- PostgreSQL 16 lacks MAINTAIN. Do not substitute broader write grants.
-- PostgreSQL 18 MAINTAIN provides those locks without UPDATE on transfers
-- or workbook_entries. The role is not reachable through login/membership.
GRANT MAINTAIN ON public.transfers, public.workbook_entries, public.checkpoints
  TO easywind_csv_period_definer;
GRANT SELECT ON public.postings, public.workbook_entries, public.checkpoints,
  public.statement_close_provenance, public.csv_period_batches TO easywind_csv_period_definer;
GRANT INSERT ON public.workbook_entries, public.checkpoints,
  public.statement_close_provenance, public.csv_period_batches TO easywind_csv_period_definer;
-- Required by the existing workbook-invalidation trigger.
GRANT UPDATE (needs_review) ON public.checkpoints TO easywind_csv_period_definer;

-- The restricted app fixture enables RLS here. Keep its policies intact.
-- Native invalidation must also flag later checkpoints on this same account.
CREATE POLICY import_checkpoint ON public.checkpoints TO easywind_csv_period_definer
  USING (account = 'fictional-checking') WITH CHECK (account = 'fictional-checking');
CREATE POLICY import_provenance ON public.statement_close_provenance TO easywind_csv_period_definer
  USING (account = 'fictional-checking') WITH CHECK (account = 'fictional-checking');

REVOKE EXECUTE ON FUNCTION
  public.stage_csv_period(text,text,date,date,numeric,numeric,jsonb),
  public.approve_statement_close(text,date,date,text,text,numeric)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  public.stage_csv_period(text,text,date,date,numeric,numeric,jsonb),
  public.approve_statement_close(text,date,date,text,text,numeric)
  TO easywind_csv_period_definer;

CREATE FUNCTION public.candidate_stage_csv_period(
  batch text, start_day date, end_day date,
  stated_open numeric, stated_close numeric, normalized_rows jsonb
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET DateStyle = 'ISO, YMD' AS $$
BEGIN
  -- Not a substitute for parameter binding and a caller-side log preflight:
  -- errors before this function runs are outside this exception boundary.
  IF current_setting('log_statement') <> 'none'
    OR current_setting('log_duration')::boolean
    OR current_setting('log_min_duration_statement')::integer <> -1
    OR current_setting('log_min_duration_sample')::integer <> -1
    OR current_setting('log_transaction_sample_rate')::numeric <> 0
    OR current_setting('log_parameter_max_length')::integer <> 0
    OR current_setting('log_parameter_max_length_on_error')::integer <> 0
    OR current_setting('log_error_verbosity') <> 'terse'
    OR current_setting('log_min_error_statement') <> 'panic'
  THEN RAISE EXCEPTION 'Candidate statement import unavailable' USING ERRCODE = '55000'; END IF;

  IF batch IS NULL OR batch !~ '^[a-z0-9][a-z0-9_-]{0,63}$'
    OR start_day IS NULL OR start_day NOT BETWEEN DATE '2034-01-01' AND DATE '2034-12-31'
    OR end_day IS NULL OR end_day NOT BETWEEN DATE '2034-01-01' AND DATE '2034-12-31'
    OR jsonb_typeof(normalized_rows) IS DISTINCT FROM 'array'
  THEN RAISE EXCEPTION 'Candidate statement import rejected' USING ERRCODE = '22023'; END IF;
  IF end_day - start_day NOT BETWEEN 0 AND 61
    OR jsonb_array_length(normalized_rows) NOT BETWEEN 1 AND 400
    OR octet_length(normalized_rows::text) > 262144
  THEN RAISE EXCEPTION 'Candidate statement import rejected' USING ERRCODE = '22023'; END IF;

  -- Do not expose native details, source data, constraint names or relation
  -- contents. Fixed SQL, no caller-provided account or dynamic SQL.
  BEGIN
    RETURN public.stage_csv_period('fictional-checking', batch, start_day,
      end_day, stated_open, stated_close, normalized_rows);
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'Candidate statement import conflict' USING ERRCODE = '23505';
    WHEN data_exception OR check_violation OR foreign_key_violation OR feature_not_supported THEN
      RAISE EXCEPTION 'Candidate statement import rejected' USING ERRCODE = '22023';
    WHEN OTHERS THEN
      RAISE EXCEPTION 'Candidate statement import unavailable' USING ERRCODE = '55000';
  END;
END $$;
ALTER FUNCTION public.candidate_stage_csv_period(text,date,date,numeric,numeric,jsonb)
  OWNER TO easywind_csv_period_definer;
REVOKE ALL ON FUNCTION public.candidate_stage_csv_period(text,date,date,numeric,numeric,jsonb) FROM PUBLIC;
-- ALTER OWNER and REVOKE FROM PUBLIC can leave named grants in place.
-- Refuse the whole install rather than stripping existing callers' access.
DO $$
DECLARE
  definer_oid constant oid := 'easywind_csv_period_definer'::regrole;
  admin_oid constant oid := current_user::regrole;
BEGIN
  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('public.candidate_stage_csv_period(text,date,date,numeric,numeric,jsonb)'::regprocedure, definer_oid),
      ('public.stage_csv_period(text,text,date,date,numeric,numeric,jsonb)'::regprocedure, admin_oid),
      ('public.approve_statement_close(text,date,date,text,text,numeric)'::regprocedure, admin_oid)
    ) AS expected(routine, owner_oid)
    JOIN pg_catalog.pg_proc p ON p.oid = expected.routine
    LEFT JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) acl ON true
    WHERE p.proowner <> expected.owner_oid
       OR acl.grantee NOT IN (expected.owner_oid, definer_oid)
       OR (acl.grantee <> expected.owner_oid AND acl.is_grantable)
  ) THEN
    RAISE EXCEPTION 'Unexpected statement import function privileges' USING ERRCODE = '42501';
  END IF;
END $$;
COMMIT;
