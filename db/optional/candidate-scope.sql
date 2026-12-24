-- One-time DBA installation after the core migrations. Provision rows separately.
BEGIN;
CREATE SCHEMA easywind_scope;
REVOKE ALL ON SCHEMA easywind_scope FROM PUBLIC;

CREATE TABLE easywind_scope.capability (
  login_role regrole PRIMARY KEY,
  capability text NOT NULL CHECK (capability IN ('forecast', 'import', 'schedule')),
  account text NOT NULL CHECK (length(account) BETWEEN 1 AND 512 AND btrim(account) <> ''),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  first_day date NOT NULL,
  last_day date NOT NULL,
  FOREIGN KEY (account, currency) REFERENCES public.accounts(id, currency),
  CHECK (first_day BETWEEN DATE '0001-01-02' AND last_day AND last_day <= DATE '9999-12-31'),
  CHECK (capability <> 'forecast' OR first_day < last_day)
);

CREATE FUNCTION easywind_scope.for_session(operation text)
RETURNS easywind_scope.capability LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.* FROM easywind_scope.capability s
  JOIN pg_roles r ON r.oid = s.login_role AND r.rolcanlogin
  WHERE r.rolname = session_user AND s.capability = operation;
$$;

CREATE FUNCTION easywind_scope.allows(operation text, row_account text, row_day date DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM easywind_scope.for_session(operation) s
    WHERE s.account = row_account AND (row_day IS NULL OR row_day BETWEEN s.first_day AND s.last_day)
  );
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
