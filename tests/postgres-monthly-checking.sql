DO $$
DECLARE
  scoped regprocedure := 'public.read_monthly_checking_debits(text,date,date)'::regprocedure;
  role_name text;
BEGIN
  IF (SELECT array_agg(effective ORDER BY ordinality) FROM per93_fixture_projection)
      IS DISTINCT FROM ARRAY[DATE '2031-01-31', DATE '2031-02-28', DATE '2031-03-31']
    OR (SELECT array_agg(effective ORDER BY ordinality)
        FROM read_monthly_checking_debits('fictional-checking','2032-01-01','2032-03-31') WITH ORDINALITY)
      IS DISTINCT FROM ARRAY[DATE '2032-01-31'] THEN
    RAISE EXCEPTION 'Monthly bounds or original-day clamp failed';
  END IF;
  IF EXISTS (
    (SELECT * FROM per93_fixture_projection EXCEPT ALL
      SELECT * FROM read_monthly_checking_debits('fictional-checking','2031-01-31','2031-03-31') WITH ORDINALITY)
    UNION ALL
    (SELECT * FROM read_monthly_checking_debits('fictional-checking','2031-01-31','2031-03-31') WITH ORDINALITY
      EXCEPT ALL SELECT * FROM per93_fixture_projection)
  ) OR EXISTS (
    SELECT FROM per93_fixture_projection
    WHERE delta <> -9007199254740993 OR occurrence_id <> jsonb_build_array(
      'monthly-checking','fictional-checking','fixture-bill',to_char(effective,'YYYY-MM-DD'))
  ) OR (SELECT occurrence_id FROM read_monthly_checking_debits('fictional-checking','2031-02-01','2031-02-28'))
     IS DISTINCT FROM (SELECT occurrence_id FROM per93_fixture_projection WHERE ordinality=2)
  OR (SELECT array_agg(delta) FROM read_monthly_checking_debits('fictional-other','2031-01-31','2031-03-31'))
     IS DISTINCT FROM ARRAY[-10,-10,-10]::bigint[]
  OR EXISTS (SELECT FROM read_monthly_checking_debits('missing','2031-01-31','2031-03-31')) THEN
    RAISE EXCEPTION 'Fresh connection, precision, window identity or account scope failed';
  END IF;

  BEGIN
    INSERT INTO monthly_checking_debits VALUES ('fictional-checking','PER93_LEAP_PRIVATE_CANARY','2032-01-31','2032-03-31',-13);
    IF (SELECT array_agg(effective ORDER BY ordinality)
        FROM read_monthly_checking_debits('fictional-checking','2032-02-01','2032-03-31') WITH ORDINALITY)
      IS DISTINCT FROM ARRAY[DATE '2032-02-29',DATE '2032-03-31'] THEN
      RAISE EXCEPTION 'Leap-day clamp failed';
    END IF;
    RAISE SQLSTATE 'P9300';
  EXCEPTION WHEN SQLSTATE 'P9300' THEN NULL;
  END;

  BEGIN
    INSERT INTO monthly_checking_debits SELECT * FROM monthly_checking_debits WHERE account='fictional-checking';
    RAISE EXCEPTION 'Duplicate accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO monthly_checking_debits VALUES ('fictional-checking','fixture-bill','2031-02-01','2031-03-01',-11);
    RAISE EXCEPTION 'Conflicting identity accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO monthly_checking_debits VALUES ('fictional-checking','invalid','2031-02-29','2031-03-31',-11);
    RAISE EXCEPTION 'Invalid date accepted';
  EXCEPTION WHEN datetime_field_overflow THEN NULL;
  END;
  BEGIN
    INSERT INTO monthly_checking_debits VALUES ('fictional-checking','invalid','2031-01-31','2031-03-31',0);
    RAISE EXCEPTION 'Invalid sign accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO monthly_checking_debits VALUES ('fictional-checking','invalid','2031-01-31','2033-03-31',-11);
    RAISE EXCEPTION 'Overlong series accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    PERFORM read_monthly_checking_debits('fictional-checking','2031-01-31','2033-03-31');
    RAISE EXCEPTION 'Overlong projection accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;

  FOREACH role_name IN ARRAY ARRAY['per93_public_probe','easywind_candidate_ci','candidate_create_definer'] LOOP
    IF has_table_privilege(role_name,'public.monthly_checking_debits','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_function_privilege(role_name,scoped,'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected recurrence privileges';
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM monthly_checking_debits) <> 2
    OR EXISTS ((SELECT * FROM per93_fixture_projection EXCEPT ALL
      SELECT * FROM read_monthly_checking_debits('fictional-checking','2031-01-31','2031-03-31') WITH ORDINALITY))
    OR (SELECT snapshot FROM per93_fixture_baseline) IS DISTINCT FROM (SELECT snapshot FROM per93_fixture_baseline_view) THEN
    RAISE EXCEPTION 'Refusal modified baseline or recurrence';
  END IF;
END $$;
