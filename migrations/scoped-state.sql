-- Extend the core fingerprint with the access controls and definitions scoped
-- to this installer. Hash catalog definitions only, never business rows.
WITH namespaces AS (
    SELECT oid, nspname, nspowner, nspacl
    FROM pg_namespace WHERE nspname IN ('public', 'easywind_scope')
), relations AS (
    SELECT oid, relname, relnamespace, relowner, relacl, relrowsecurity, relforcerowsecurity
    FROM pg_class WHERE relnamespace IN (SELECT oid FROM namespaces)
), definers AS (
    SELECT oid, rolname, rolsuper, rolcreaterole, rolcreatedb, rolcanlogin,
           rolinherit, rolreplication, rolbypassrls, rolconfig
    FROM pg_roles WHERE rolname = ANY(%s)
), objects AS (
    SELECT 'schema' AS kind, to_jsonb(n) AS body FROM namespaces n
    UNION ALL SELECT 'relation', to_jsonb(r) FROM relations r
    UNION ALL SELECT 'column ACL', to_jsonb(a) FROM
        (SELECT attrelid, attnum, attacl FROM pg_attribute
         WHERE attrelid IN (SELECT oid FROM relations) AND attacl IS NOT NULL) a
    UNION ALL SELECT 'scope column', to_jsonb(a) FROM
        (SELECT attrelid, attnum, attname, atttypid, atttypmod, attnotnull, attisdropped,
                attidentity, attgenerated, pg_get_expr(d.adbin, d.adrelid) AS expression
         FROM pg_attribute LEFT JOIN pg_attrdef d ON d.adrelid = attrelid AND d.adnum = attnum
         WHERE attrelid IN (SELECT r.oid FROM relations r JOIN namespaces n
                            ON n.oid = r.relnamespace WHERE n.nspname = 'easywind_scope')
           AND attnum > 0) a
    UNION ALL SELECT 'scope constraint', to_jsonb(c) FROM
        (SELECT conrelid, convalidated, pg_get_constraintdef(oid) AS definition FROM pg_constraint
         WHERE connamespace = 'easywind_scope'::regnamespace) c
    UNION ALL SELECT 'scope trigger', to_jsonb(t) FROM
        (SELECT tgrelid, tgenabled, pg_get_triggerdef(oid) AS definition FROM pg_trigger
         WHERE NOT tgisinternal AND tgrelid IN
             (SELECT r.oid FROM relations r JOIN namespaces n ON n.oid = r.relnamespace
              WHERE n.nspname = 'easywind_scope')) t
    UNION ALL SELECT 'routine', to_jsonb(p) FROM
        (SELECT pronamespace, proowner, proacl, pg_get_functiondef(oid) AS definition
         FROM pg_proc WHERE pronamespace IN (SELECT oid FROM namespaces)) p
    UNION ALL SELECT 'policy', to_jsonb(p) FROM
        (SELECT polname, polrelid, polcmd, polpermissive, polroles,
                pg_get_expr(polqual, polrelid) AS using_expr,
                pg_get_expr(polwithcheck, polrelid) AS check_expr
         FROM pg_policy WHERE polrelid IN (SELECT oid FROM relations)) p
    UNION ALL SELECT 'definer', to_jsonb(d) FROM definers d
    UNION ALL SELECT 'membership', to_jsonb(m) FROM pg_auth_members m
        WHERE roleid IN (SELECT oid FROM definers) OR member IN (SELECT oid FROM definers)
)
SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(o) ORDER BY to_jsonb(o))::text, 'UTF8')), 'hex')
FROM objects o;
