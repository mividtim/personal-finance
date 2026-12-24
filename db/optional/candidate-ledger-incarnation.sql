-- One-time installation by the DBA owning candidate-scope.sql. Provision separately.
BEGIN;
SET LOCAL search_path = pg_catalog, pg_temp;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_proc p
    WHERE p.oid = 'easywind_scope.for_session(text)'::regprocedure
      AND p.proowner = current_user::regrole
  ) THEN
    RAISE EXCEPTION 'Install as the candidate scope function owner' USING ERRCODE = '42501';
  END IF;
END $$;

CREATE TABLE easywind_scope.ledger_binding (
  account text NOT NULL,
  currency text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  incarnation uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid() UNIQUE
    CHECK (pg_catalog.uuid_extract_version(incarnation) IS NOT DISTINCT FROM 4),
  database_oid oid NOT NULL,
  PRIMARY KEY (account, currency),
  FOREIGN KEY (account, currency) REFERENCES public.accounts(id, currency)
);
REVOKE ALL ON easywind_scope.ledger_binding FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) acl
    WHERE c.oid = 'easywind_scope.ledger_binding'::regclass AND acl.grantee <> c.relowner
  ) THEN
    RAISE EXCEPTION 'Unexpected ledger binding privileges' USING ERRCODE = '42501';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION easywind_scope.for_session(operation text)
RETURNS easywind_scope.capability LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.* FROM easywind_scope.capability s
  JOIN pg_roles r ON r.oid = s.login_role AND r.rolcanlogin
  LEFT JOIN easywind_scope.ledger_binding b ON (b.account, b.currency) = (s.account, s.currency)
  WHERE r.rolname = session_user AND s.capability = operation
    AND CASE WHEN NULLIF(current_setting('easywind.expected_scope', true), '') IS NULL
      -- The separate first-opening ceremony still binds its dedicated login.
      -- Legacy fixture databases use candidate-scope.sql without this seam.
      THEN s.capability = 'opening'
      ELSE s.capability <> 'opening'
        AND b.database_oid = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND jsonb_build_array(s.capability, s.account, s.currency,
          to_char(s.first_day, 'YYYY-MM-DD'), to_char(s.last_day, 'YYYY-MM-DD'), b.incarnation)
          = NULLIF(current_setting('easywind.expected_scope', true), '')::jsonb
    END;
$$;
COMMIT;
