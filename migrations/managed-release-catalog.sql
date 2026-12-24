-- Catalog attestations for the dedicated managed release database. Object and
-- role names replace physical OIDs. No application or authorization rows.
WITH namespaces AS (
    SELECT oid, nspname, nspowner, nspacl FROM pg_namespace
    WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
), relations AS (
    SELECT c.*, n.nspname, format('%I.%I', n.nspname, c.relname) AS identity
    FROM pg_class c JOIN namespaces n ON n.oid = c.relnamespace
), routines AS (
    SELECT p.*, format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) AS identity
    FROM pg_proc p JOIN namespaces n ON n.oid = p.pronamespace
), types AS (
    SELECT t.*, format('%I.%I', n.nspname, t.typname) AS identity
    FROM pg_type t JOIN namespaces n ON n.oid = t.typnamespace
), structure(kind, identity, definition) AS (
    SELECT 'schema', nspname, to_jsonb(nspowner::regrole::text) FROM namespaces
    UNION ALL
    SELECT 'relation', identity, jsonb_build_array(relkind, relowner::regrole::text, relpersistence,
        relrowsecurity, relforcerowsecurity, relreplident, relispartition, reloptions,
        pg_get_expr(relpartbound, oid),
        CASE relkind WHEN 'v' THEN pg_get_viewdef(oid) WHEN 'm' THEN pg_get_viewdef(oid)
            WHEN 'i' THEN pg_get_indexdef(oid) WHEN 'I' THEN pg_get_indexdef(oid) END)
    FROM relations
    UNION ALL
    SELECT 'column', identity, jsonb_build_array(a.attnum, a.attname, format_type(a.atttypid, a.atttypmod),
        a.attnotnull, a.attisdropped, a.attidentity, a.attgenerated, a.attcollation::regcollation::text,
        pg_get_expr(d.adbin, d.adrelid))
    FROM relations r JOIN pg_attribute a ON a.attrelid = r.oid
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attnum > 0
    UNION ALL
    SELECT 'constraint', n.nspname, jsonb_build_array(c.conname, c.conrelid::regclass::text,
        c.contypid::regtype::text, c.convalidated, c.conenforced, pg_get_constraintdef(c.oid))
    FROM pg_constraint c JOIN namespaces n ON n.oid = c.connamespace
    UNION ALL
    SELECT 'index', r.identity, jsonb_build_array(i.indisvalid, i.indisready, i.indislive,
        i.indisclustered, i.indisreplident)
    FROM pg_index i JOIN relations r ON r.oid = i.indexrelid
    UNION ALL
    SELECT 'trigger', r.identity, jsonb_build_array(t.tgname, t.tgenabled, pg_get_triggerdef(t.oid))
    FROM pg_trigger t JOIN relations r ON r.oid = t.tgrelid WHERE NOT t.tgisinternal
    UNION ALL
    SELECT 'fk trigger', r.identity, jsonb_build_array(c.conname, t.tgenabled, t.tgfoid::regprocedure::text, t.tgtype)
    FROM pg_trigger t JOIN relations r ON r.oid = t.tgrelid
    JOIN pg_constraint c ON c.oid = t.tgconstraint WHERE t.tgisinternal
    UNION ALL
    SELECT 'routine', identity, jsonb_build_array(proowner::regrole::text, prokind, pg_get_functiondef(oid))
    FROM routines
    UNION ALL
    SELECT 'type', identity, jsonb_build_array(typowner::regrole::text, typtype, typnotnull,
        typbasetype::regtype::text, typtypmod, typdefault, typcollation::regcollation::text,
        (SELECT jsonb_agg(enumlabel ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = types.oid))
    FROM types
    UNION ALL
    SELECT 'policy', r.identity, jsonb_build_array(p.polname, p.polcmd, p.polpermissive,
        ARRAY(SELECT (CASE WHEN role = 0 THEN '' ELSE role::regrole::text END) COLLATE "C"
              FROM unnest(p.polroles) role ORDER BY 1),
        pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
    FROM pg_policy p JOIN relations r ON r.oid = p.polrelid
    UNION ALL
    SELECT 'sequence', r.identity, jsonb_build_array(seqtypid::regtype::text, seqstart,
        seqincrement, seqmax, seqmin, seqcache, seqcycle)
    FROM pg_sequence s JOIN relations r ON r.oid = s.seqrelid
    UNION ALL
    SELECT 'rule', r.identity, jsonb_build_array(e.rulename, e.ev_enabled, pg_get_ruledef(e.oid))
    FROM pg_rewrite e JOIN relations r ON r.oid = e.ev_class
    UNION ALL
    SELECT 'event trigger', evtname, jsonb_build_array(evtevent, evtowner::regrole::text,
        evtfoid::regprocedure::text, evtenabled, evttags) FROM pg_event_trigger
    UNION ALL
    SELECT 'extension', extname, jsonb_build_array(extowner::regrole::text, nspname, extversion)
    FROM pg_extension e JOIN pg_namespace n ON e.extnamespace = n.oid
    UNION ALL
    SELECT 'namespace dependency', n.nspname, jsonb_build_array(o.type, o.identity, d.deptype)
    FROM namespaces n JOIN pg_depend d ON d.refclassid = 'pg_namespace'::regclass AND d.refobjid = n.oid
    CROSS JOIN LATERAL pg_identify_object(d.classid, d.objid, d.objsubid) o
), acl_objects(kind, identity, privileges) AS (
    SELECT 'database', '', COALESCE(datacl, acldefault('d', datdba))
    FROM pg_database WHERE datname = current_database()
    UNION ALL
    SELECT 'schema', nspname, COALESCE(nspacl, acldefault('n', nspowner)) FROM namespaces
    UNION ALL
    SELECT 'relation', identity, COALESCE(relacl,
        acldefault(CASE WHEN relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, relowner))
    FROM relations WHERE relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    UNION ALL
    SELECT 'column', format('%s.%I', r.identity, a.attname), a.attacl
    FROM pg_attribute a JOIN relations r ON r.oid = a.attrelid WHERE a.attacl IS NOT NULL
    UNION ALL
    SELECT 'routine', identity, COALESCE(proacl, acldefault('f', proowner)) FROM routines
    UNION ALL
    SELECT 'type', identity, COALESCE(typacl, acldefault('T', typowner)) FROM types
), acl AS (
    SELECT kind, identity, a.grantor::regrole::text AS grantor,
        CASE WHEN a.grantee = 0 THEN '' ELSE a.grantee::regrole::text END AS grantee,
        a.privilege_type, a.is_grantable
    FROM acl_objects CROSS JOIN LATERAL aclexplode(privileges) a
)
SELECT
    encode(sha256(convert_to((SELECT jsonb_agg(to_jsonb(s) ORDER BY to_jsonb(s)::text COLLATE "C")::text
                            FROM structure s), 'UTF8')), 'hex'),
    encode(sha256(convert_to((SELECT jsonb_agg(to_jsonb(a) ORDER BY to_jsonb(a)::text COLLATE "C")::text
                            FROM acl a), 'UTF8')), 'hex');
