BEGIN;
-- Private domain storage only. Month/day come from the original start, never
-- from the previously clamped occurrence. No posting or manual schedule writes.
CREATE TABLE IF NOT EXISTS public.monthly_checking_debits (
  account text NOT NULL REFERENCES public.accounts(id),
  series_id text NOT NULL CHECK (series_id ~ '^[a-zA-Z0-9_-]{1,64}$'),
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  delta bigint NOT NULL CHECK (delta < 0),
  PRIMARY KEY (account, series_id),
  CHECK (starts_on >= DATE '0001-01-01' AND ends_on <= DATE '9999-12-31'
    AND ends_on >= starts_on AND ends_on - starts_on <= 366)
);
REVOKE ALL ON public.monthly_checking_debits FROM PUBLIC;

-- Occurrence identity is the tuple ["monthly-checking", account, series, date],
-- not a manual scheduled-entry ID. Duplicate series creation is refused by
-- the primary key, even with identical values. Date/description never imply a
-- match; this internal projection does not union with any other entry source.
CREATE OR REPLACE FUNCTION public.read_monthly_checking_debits(
  selected_account text, from_day date, through_day date
) RETURNS TABLE (occurrence_id jsonb, effective date, delta bigint)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  IF selected_account IS NULL OR selected_account = '' OR from_day IS NULL OR through_day IS NULL
    OR from_day NOT BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'
    OR through_day NOT BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'
    OR through_day < from_day THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid monthly projection scope';
  END IF;
  IF through_day - from_day > 366 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid monthly projection scope';
  END IF;

  -- PER-23's inclusive bounds and original-day clamp, kept in SQL so
  -- PostgreSQL bigint never passes through JavaScript Number.
  RETURN QUERY
  SELECT jsonb_build_array('monthly-checking', s.account, s.series_id, to_char(d.day, 'YYYY-MM-DD')),
         d.day, s.delta
  FROM public.monthly_checking_debits s
  CROSS JOIN LATERAL generate_series(
    date_trunc('month', greatest(s.starts_on, from_day)::timestamp),
    date_trunc('month', least(s.ends_on, through_day)::timestamp),
    interval '1 month') AS m(month_start)
  CROSS JOIN LATERAL (SELECT m.month_start::date + (
    least(extract(day FROM s.starts_on)::integer,
          extract(day FROM m.month_start + interval '1 month - 1 day')::integer) - 1
    ) AS day) d
  WHERE s.account = selected_account AND s.starts_on <= through_day AND s.ends_on >= from_day
    AND d.day BETWEEN greatest(s.starts_on, from_day) AND least(s.ends_on, through_day)
  ORDER BY d.day, s.series_id COLLATE "C";
END;
$$;
REVOKE ALL ON FUNCTION public.read_monthly_checking_debits(text,date,date) FROM PUBLIC;
COMMIT;
