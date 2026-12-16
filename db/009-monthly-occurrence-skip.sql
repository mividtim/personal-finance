BEGIN;

-- Occurrence state is independent of the original series and all ledger
-- rows. False is a retained restored state, not a deleted exception.
CREATE TABLE IF NOT EXISTS public.monthly_checking_occurrence_skips (
  account text NOT NULL,
  series_id text NOT NULL,
  nominal_day date NOT NULL CHECK (nominal_day BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
  skipped boolean NOT NULL,
  PRIMARY KEY (account, series_id, nominal_day),
  FOREIGN KEY (account, series_id) REFERENCES public.monthly_checking_debits (account, series_id)
);
REVOKE ALL ON public.monthly_checking_occurrence_skips FROM PUBLIC;

-- Trusted internal operation only, not caller authentication. Require the
-- unmodified key emitted by the original domain reader.
CREATE OR REPLACE FUNCTION public.set_monthly_checking_occurrence_skip(
  selected_account text, occurrence_key jsonb, desired boolean
) RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  nominal date;
  original text := occurrence_key->>3;
BEGIN
  IF selected_account IS NULL OR selected_account = '' OR desired IS NULL
    OR jsonb_typeof(occurrence_key) IS DISTINCT FROM 'array'
    OR original IS NULL OR original !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid monthly occurrence';
  END IF;

  BEGIN
    nominal := original::date;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid monthly occurrence';
  END;

  IF NOT EXISTS (
    SELECT FROM public.read_monthly_checking_debits(selected_account, nominal, nominal) d
    WHERE d.occurrence_id = occurrence_key
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid monthly occurrence';
  END IF;

  INSERT INTO public.monthly_checking_occurrence_skips AS s (account, series_id, nominal_day, skipped)
  VALUES (selected_account, occurrence_key->>2, nominal, desired)
  ON CONFLICT (account, series_id, nominal_day) DO UPDATE
    SET skipped = EXCLUDED.skipped
    WHERE s.skipped IS DISTINCT FROM EXCLUDED.skipped;
  IF FOUND THEN RETURN 'accepted'; END IF;
  RETURN 'replayed';
END;
$$;

-- Opt-in filtered domain read. The old reader and its consumers do not
-- observe skip state. Preserve original ordering and return types.
CREATE OR REPLACE FUNCTION public.read_active_monthly_checking_debits(
  selected_account text, from_day date, through_day date
) RETURNS TABLE (occurrence_id jsonb, effective date, delta bigint)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT d.occurrence_id, d.effective, d.delta
  FROM public.read_monthly_checking_debits(selected_account, from_day, through_day) d
  WHERE NOT EXISTS (
    SELECT FROM public.monthly_checking_occurrence_skips s
    WHERE s.account = selected_account AND s.series_id = (d.occurrence_id->>2)
      AND s.nominal_day = d.effective AND s.skipped
  )
  ORDER BY d.effective, (d.occurrence_id->>2) COLLATE "C";
$$;

REVOKE ALL ON FUNCTION public.set_monthly_checking_occurrence_skip(text,jsonb,boolean),
  public.read_active_monthly_checking_debits(text,date,date) FROM PUBLIC;
COMMIT;
