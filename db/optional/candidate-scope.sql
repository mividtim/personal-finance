-- One-time DBA installation after the core migrations. Provision rows separately.
BEGIN;
CREATE SCHEMA easywind_scope;
REVOKE ALL ON SCHEMA easywind_scope FROM PUBLIC;

CREATE TABLE easywind_scope.capability (
  login_role regrole PRIMARY KEY,
  capability text NOT NULL CHECK (capability IN ('register-read', 'forecast', 'import', 'schedule', 'opening')),
  account text NOT NULL CHECK (length(account) BETWEEN 1 AND 512 AND btrim(account) <> ''),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  first_day date NOT NULL,
  last_day date NOT NULL,
  FOREIGN KEY (account, currency) REFERENCES public.accounts(id, currency),
  CHECK (first_day BETWEEN DATE '0001-01-01' AND last_day AND last_day <= DATE '9999-12-31'),
  CHECK (capability <> 'opening' OR (first_day = last_day AND last_day < DATE '9999-12-31')),
  CHECK (capability = 'opening' OR first_day >= DATE '0001-01-02'),
  CHECK (capability <> 'forecast' OR first_day < last_day)
);

CREATE FUNCTION easywind_scope.for_session(operation text)
RETURNS easywind_scope.capability LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.* FROM easywind_scope.capability s
  JOIN pg_roles r ON r.oid = s.login_role AND r.rolcanlogin
  WHERE r.rolname = session_user AND s.capability = operation
    AND (
      COALESCE(current_setting('easywind.expected_scope', true), '') = ''
      OR jsonb_build_array(s.capability, s.account, s.currency,
        to_char(s.first_day, 'YYYY-MM-DD'), to_char(s.last_day, 'YYYY-MM-DD'))
        = NULLIF(current_setting('easywind.expected_scope', true), '')::jsonb
    );
$$;

CREATE FUNCTION easywind_scope.allows(operation text, row_account text, row_day date DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM easywind_scope.for_session(operation) s
    WHERE s.account = row_account AND (row_day IS NULL OR row_day BETWEEN s.first_day AND s.last_day)
  );
$$;

-- A caller-side preflight and parameter binding are still required.
CREATE FUNCTION easywind_scope.safe_write_logging()
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT current_setting('log_statement') = 'none'
    AND NOT current_setting('log_duration')::boolean
    AND current_setting('log_min_duration_statement')::integer = -1
    AND current_setting('log_min_duration_sample')::integer = -1
    AND current_setting('log_transaction_sample_rate')::numeric = 0
    AND current_setting('log_parameter_max_length')::integer = 0
    AND current_setting('log_parameter_max_length_on_error')::integer = 0
    AND current_setting('log_error_verbosity') = 'terse'
    AND current_setting('log_min_error_statement') = 'panic';
$$;

-- Run as the capability definer, after taking relation locks through the
-- wrapper. Test effective RLS and refuse additional applicable policies as
-- well as missing or altered policies.
CREATE FUNCTION easywind_scope.has_policy(
  relation regclass, label name, command "char", predicate text, write_predicate text
) RETURNS boolean LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp AS $$
  SELECT row_security_active(relation)
    AND count(*) = 1
    AND COALESCE(bool_and(p.polname = label AND p.polcmd = command AND p.polpermissive
      AND p.polroles = ARRAY[current_user::regrole::oid]
      AND pg_get_expr(p.polqual, p.polrelid) IS NOT DISTINCT FROM predicate
      AND pg_get_expr(p.polwithcheck, p.polrelid) IS NOT DISTINCT FROM write_predicate), false)
  FROM pg_policy p
  WHERE p.polrelid = relation AND EXISTS (
    SELECT FROM unnest(p.polroles) AS role_id
    WHERE CASE WHEN role_id = 0 THEN true ELSE pg_has_role(role_id, 'USAGE') END
  );
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA easywind_scope FROM PUBLIC;
-- Guard named/global defaults as well as PUBLIC defaults.
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_namespace n
    CROSS JOIN LATERAL aclexplode(n.nspacl) acl
    WHERE n.oid = 'easywind_scope'::regnamespace AND acl.grantee <> n.nspowner
    UNION ALL
    SELECT FROM pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
    WHERE c.relnamespace = 'easywind_scope'::regnamespace AND acl.grantee <> c.relowner
    UNION ALL
    SELECT FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(p.proacl) acl
    WHERE p.pronamespace = 'easywind_scope'::regnamespace AND acl.grantee <> p.proowner
  ) THEN
    RAISE EXCEPTION 'Unexpected candidate scope privileges' USING ERRCODE = '42501';
  END IF;
END $$;
COMMIT;
