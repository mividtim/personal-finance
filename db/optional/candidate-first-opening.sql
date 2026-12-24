BEGIN;
-- Fresh DBA install after candidate-scope.sql. Requires PostgreSQL 18, a
-- trusted public schema and DBA-enabled RLS on public.checkpoints.
CREATE ROLE easywind_opening_definer NOLOGIN NOINHERIT NOREPLICATION NOBYPASSRLS;
GRANT USAGE ON SCHEMA public, easywind_scope TO easywind_opening_definer;
GRANT SELECT ON easywind_scope.capability TO easywind_opening_definer;
GRANT EXECUTE ON FUNCTION easywind_scope.for_session(text),
  easywind_scope.allows(text,text,date), easywind_scope.has_policy(regclass,name,"char",text,text),
  easywind_scope.safe_write_logging() TO easywind_opening_definer;
GRANT SELECT, MAINTAIN ON public.checkpoints TO easywind_opening_definer;
GRANT INSERT (account, through_day, balance) ON public.checkpoints TO easywind_opening_definer;

-- Read same-account history to refuse any other checkpoint. Writes are
-- limited to the one policy date and the definer has zero update privileges.
CREATE POLICY candidate_first_opening ON public.checkpoints TO easywind_opening_definer
  USING (easywind_scope.allows('opening', account))
  WITH CHECK (easywind_scope.allows('opening', account, through_day));

CREATE FUNCTION public.candidate_record_first_opening(opening_cents numeric)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = on AS $$
DECLARE
  selected easywind_scope.capability;
  receipt public.checkpoints;
BEGIN
  IF NOT easywind_scope.safe_write_logging()
    OR current_setting('transaction_isolation') <> 'read committed'
  THEN RAISE EXCEPTION 'Candidate opening unavailable' USING ERRCODE = '55000'; END IF;

  selected := easywind_scope.for_session('opening');
  IF selected.account IS NULL
  THEN RAISE EXCEPTION 'Candidate opening unavailable' USING ERRCODE = '55000'; END IF;

  IF opening_cents IS NULL OR opening_cents <> trunc(opening_cents)
    OR opening_cents NOT BETWEEN '-9223372036854775808'::numeric AND '9223372036854775807'::numeric
  THEN RAISE EXCEPTION 'Candidate opening rejected' USING ERRCODE = '22023'; END IF;

  BEGIN
    -- The native statement approval and import take this same lock before
    -- reading checkpoint state. This operation takes no upstream table locks.
    LOCK TABLE public.checkpoints IN SHARE ROW EXCLUSIVE MODE;
    IF NOT easywind_scope.has_policy('public.checkpoints', 'candidate_first_opening', '*',
      'easywind_scope.allows(''opening''::text, account)',
      'easywind_scope.allows(''opening''::text, account, through_day)')
    THEN RAISE EXCEPTION 'Candidate opening unavailable'; END IF;

    -- The authoritative checkpoint doubles as the receipt. Statement
    -- provenance is written only when the real statement is imported.
    SELECT * INTO receipt FROM public.checkpoints
      WHERE account = selected.account ORDER BY through_day DESC LIMIT 1;
    IF FOUND THEN
      IF receipt.through_day = selected.first_day AND receipt.balance = opening_cents
        AND NOT receipt.needs_review
        AND NOT EXISTS (SELECT FROM public.checkpoints
          WHERE account = selected.account AND through_day < selected.first_day)
      THEN RETURN 'replayed'; END IF;
      RAISE unique_violation;
    END IF;

    INSERT INTO public.checkpoints (account, through_day, balance)
      VALUES (selected.account, selected.first_day, opening_cents::bigint);
    RETURN 'accepted';
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'Candidate opening conflict' USING ERRCODE = '23505';
    WHEN OTHERS THEN
      RAISE EXCEPTION 'Candidate opening unavailable' USING ERRCODE = '55000';
  END;
END $$;
ALTER FUNCTION public.candidate_record_first_opening(numeric) OWNER TO easywind_opening_definer;
REVOKE ALL ON FUNCTION public.candidate_record_first_opening(numeric) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_proc p CROSS JOIN LATERAL
      aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) acl
    WHERE p.oid = 'public.candidate_record_first_opening(numeric)'::regprocedure
      AND acl.grantee <> p.proowner
  ) THEN
    RAISE EXCEPTION 'Unexpected opening function privileges' USING ERRCODE = '42501';
  END IF;
END $$;
COMMIT;
