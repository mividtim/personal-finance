WITH objects AS (
  SELECT 'relation', c.relname, c.relkind::text, c.relowner::regrole::text,
         c.relrowsecurity::text, CASE c.relkind
           WHEN 'v' THEN pg_get_viewdef(c.oid)
           WHEN 'i' THEN pg_get_indexdef(c.oid) END
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
  UNION ALL
  SELECT 'column', c.relname, a.attname, format_type(a.atttypid,a.atttypmod),
         concat(a.attnum, a.attnotnull, a.attidentity, a.attgenerated),
         pg_get_expr(d.adbin,d.adrelid)
  FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
  LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
  WHERE c.relnamespace = 'public'::regnamespace AND a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT 'constraint', conname, conrelid::regclass::text, convalidated::text,
         pg_get_constraintdef(oid), NULL
  FROM pg_constraint WHERE connamespace = 'public'::regnamespace
  UNION ALL
  SELECT 'trigger', tgname, tgenabled::text, pg_get_triggerdef(oid), NULL, NULL
  FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN
    (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace)
  UNION ALL
  SELECT 'routine', proname, proowner::regrole::text, pg_get_functiondef(oid), NULL, NULL
  FROM pg_proc WHERE pronamespace = 'public'::regnamespace
  UNION ALL
  SELECT 'type', typname, typtype::text, NULL, NULL, NULL
  FROM pg_type WHERE typnamespace = 'public'::regnamespace
)
SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(o) ORDER BY to_jsonb(o))::text, 'UTF8')), 'hex')
FROM objects o;
