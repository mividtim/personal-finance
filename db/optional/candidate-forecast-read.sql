-- One-time DBA installation after candidate-scope.sql and db/001–007.
-- The DBA enables RLS on the addressed tables and provisions caller access separately.
BEGIN;
CREATE ROLE easywind_forecast_reader_definer NOLOGIN NOINHERIT;
GRANT USAGE ON SCHEMA public, easywind_scope TO easywind_forecast_reader_definer;
GRANT SELECT ON easywind_scope.capability TO easywind_forecast_reader_definer;
GRANT EXECUTE ON FUNCTION easywind_scope.for_session(text),
  easywind_scope.allows(text,text,date),
  easywind_scope.has_policy(regclass,name,"char",text,text) TO easywind_forecast_reader_definer;
GRANT SELECT (account, through_day, balance, needs_review) ON public.checkpoints TO easywind_forecast_reader_definer;
GRANT SELECT (account, period_end, approved_balance) ON public.statement_close_provenance TO easywind_forecast_reader_definer;
GRANT SELECT (account, id, effective, position, description, delta, cancelled) ON public.scheduled_entries TO easywind_forecast_reader_definer;
GRANT SELECT (account, check_id, issued_on, assumed_on, delta) ON public.check_intent TO easywind_forecast_reader_definer;
GRANT SELECT (account, match_id, posted_on, delta) ON public.check_observation TO easywind_forecast_reader_definer;
CREATE POLICY candidate_forecast_read ON public.checkpoints
  FOR SELECT TO easywind_forecast_reader_definer USING (easywind_scope.allows('forecast', account, through_day));
CREATE POLICY candidate_forecast_read ON public.statement_close_provenance
  FOR SELECT TO easywind_forecast_reader_definer USING (easywind_scope.allows('forecast', account, period_end));
CREATE POLICY candidate_forecast_read ON public.scheduled_entries
  FOR SELECT TO easywind_forecast_reader_definer USING (easywind_scope.allows('forecast', account, effective));
CREATE POLICY candidate_forecast_read ON public.check_intent
  FOR SELECT TO easywind_forecast_reader_definer USING (easywind_scope.allows('forecast', account));
CREATE POLICY candidate_forecast_read ON public.check_observation
  FOR SELECT TO easywind_forecast_reader_definer USING (easywind_scope.allows('forecast', account));

CREATE FUNCTION public.candidate_forecast_snapshot(
  requested_account text, expected_first date, expected_last date, opening date, ending date
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = on
AS $$
DECLARE
  selected_account text;
  first_close date;
  horizon_day date;
  scope jsonb;
  result jsonb;
  over_budget boolean;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed'
  THEN RAISE EXCEPTION 'Candidate forecast scope unavailable' USING ERRCODE = '55000'; END IF;
  -- Hold ACCESS SHARE locks through the snapshot, including for the picker.
  PERFORM account FROM public.checkpoints WHERE false;
  PERFORM account FROM public.statement_close_provenance WHERE false;
  PERFORM account FROM public.scheduled_entries WHERE false;
  PERFORM account FROM public.check_intent WHERE false;
  PERFORM account FROM public.check_observation WHERE false;
  IF EXISTS (
    SELECT FROM (VALUES
      ('public.checkpoints'::regclass, 'account, through_day'),
      ('public.statement_close_provenance'::regclass, 'account, period_end'),
      ('public.scheduled_entries'::regclass, 'account, effective'),
      ('public.check_intent'::regclass, 'account'),
      ('public.check_observation'::regclass, 'account')
    ) expected(relation, arguments)
    WHERE NOT easywind_scope.has_policy(relation, 'candidate_forecast_read', 'r',
      format('easywind_scope.allows(''forecast''::text, %s)', arguments), NULL)
  ) THEN RAISE EXCEPTION 'Candidate forecast read policy unavailable' USING ERRCODE = '55000'; END IF;
  SELECT p.account, p.first_day, p.last_day INTO selected_account, first_close, horizon_day
  FROM easywind_scope.for_session('forecast') p;
  IF selected_account IS NULL
  THEN RAISE EXCEPTION 'Candidate forecast scope unavailable' USING ERRCODE = '55000'; END IF;
  IF requested_account IS DISTINCT FROM selected_account OR expected_first IS DISTINCT FROM first_close
    OR expected_last IS DISTINCT FROM horizon_day
  THEN RAISE EXCEPTION 'Candidate forecast scope mismatch' USING ERRCODE = '22023'; END IF;
  scope := jsonb_build_object('account',selected_account,'firstClose',to_char(first_close,'YYYY-MM-DD'),
    'lastDay',to_char(horizon_day,'YYYY-MM-DD'),'maxProjectedDays',366,'version',1);
  IF opening IS NULL AND ending IS NULL THEN
    SELECT jsonb_build_object('scope',scope,'closes',coalesce((
      SELECT jsonb_agg(jsonb_build_object('date',to_char(d.period_end,'YYYY-MM-DD'),
        'balance',d.approved_balance::text) ORDER BY d.period_end DESC)
      FROM (
        SELECT p.period_end, p.approved_balance FROM public.statement_close_provenance p
        JOIN public.checkpoints c ON c.account = p.account AND c.through_day = p.period_end
        WHERE p.account = selected_account AND p.period_end >= first_close AND p.period_end < horizon_day
          AND NOT c.needs_review AND c.balance = p.approved_balance
        ORDER BY p.period_end DESC LIMIT 24
      ) d
    ),'[]'::jsonb)) INTO result
    FROM easywind_scope.for_session('forecast') p
    WHERE (p.account, p.first_day, p.last_day) = (selected_account, first_close, horizon_day);
    IF result IS NULL
    THEN RAISE EXCEPTION 'Candidate forecast scope unavailable' USING ERRCODE = '55000'; END IF;
    RETURN result;
  END IF;
  IF opening IS NULL OR ending IS NULL OR opening < first_close OR ending > horizon_day
    OR ending <= opening OR ending - opening > 366
  THEN RAISE EXCEPTION 'Candidate forecast range refused' USING ERRCODE = '22023'; END IF;

  -- One snapshot, with check semantics from db/005 but without the legacy
  -- fixed-horizon wrapper or source identifiers from the posted ledger.
  WITH approved AS (
    SELECT p.approved_balance FROM public.statement_close_provenance p
    JOIN public.checkpoints c ON c.account = p.account AND c.through_day = p.period_end
    WHERE p.account = selected_account AND p.period_end = opening
      AND NOT c.needs_review AND c.balance = p.approved_balance
  ), checks AS (
    SELECT i.check_id, i.issued_on, o.posted_on,
      CASE WHEN o.posted_on <= opening THEN 'posted-in-close'
           WHEN o.posted_on IS NOT NULL THEN 'posted'
           WHEN i.assumed_on <= opening THEN 'assumption-needs-review'
           ELSE 'outstanding' END AS state,
      CASE WHEN o.posted_on BETWEEN opening + 1 AND ending THEN o.posted_on
           WHEN o.posted_on IS NULL AND i.assumed_on BETWEEN opening + 1 AND ending THEN i.assumed_on END AS effect_day,
      CASE WHEN o.posted_on BETWEEN opening + 1 AND ending THEN o.delta
           WHEN o.posted_on IS NULL AND i.assumed_on BETWEEN opening + 1 AND ending THEN i.delta END AS delta
    FROM public.check_intent i
    LEFT JOIN public.check_observation o ON o.account = i.account AND o.match_id = i.check_id
    WHERE i.account = selected_account AND i.issued_on <= ending
  ), visible_checks AS MATERIALIZED (
    -- Keep history for matching and review. A check issued before the scope
    -- contributes detail only when it has a real effect inside the projection.
    SELECT check_id, state, effect_day, delta FROM checks
    WHERE effect_day IS NOT NULL
      OR (issued_on >= first_close AND (posted_on IS NULL OR posted_on <= horizon_day))
    LIMIT 401
  ), planned AS MATERIALIZED (
    SELECT s.id, s.effective, s.position, s.description, s.delta FROM public.scheduled_entries s
    WHERE s.account = selected_account AND s.effective > opening AND s.effective <= ending AND NOT s.cancelled
      AND NOT EXISTS (SELECT 1 FROM checks c WHERE c.check_id = s.id)
    LIMIT 401
  ), budget AS (
    -- Each LIMIT retains an overflow sentinel. Reject oversized raw fields
    -- before building JSON, then check the escaped response itself.
    SELECT count(*) > 400 OR coalesce(sum(raw_bytes), 0) > 262144 AS exceeded
    FROM (
      SELECT octet_length(check_id)::bigint AS raw_bytes FROM visible_checks
      UNION ALL
      SELECT octet_length(id)::bigint + octet_length(description) FROM planned
    ) detail
  )
  SELECT CASE WHEN NOT b.exceeded THEN jsonb_build_object('scope',scope,'opening',to_char(opening,'YYYY-MM-DD'),'ending',to_char(ending,'YYYY-MM-DD'),
    'openingBalance',a.approved_balance::text,
    'needsReview',EXISTS (SELECT 1 FROM checks WHERE state = 'assumption-needs-review') OR EXISTS (
      SELECT 1 FROM public.check_observation o
      WHERE o.account = selected_account AND o.match_id IS NULL AND o.posted_on <= ending),
    'scheduled',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id',s.id,'date',to_char(s.effective,'YYYY-MM-DD'),'position',s.position::text,'description',s.description,'delta',s.delta::text
    ) ORDER BY s.effective,s.position,s.id COLLATE "C") FROM planned s),'[]'::jsonb),
    'checks',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id',c.check_id,'state',c.state,'date',to_char(c.effect_day,'YYYY-MM-DD'),'delta',c.delta::text
    ) ORDER BY c.effect_day NULLS LAST,c.check_id COLLATE "C",c.state COLLATE "C") FROM visible_checks c),'[]'::jsonb)) END,
    b.exceeded
  INTO result, over_budget FROM approved a CROSS JOIN budget b CROSS JOIN easywind_scope.for_session('forecast') p
  WHERE (p.account, p.first_day, p.last_day) = (selected_account, first_close, horizon_day);
  IF over_budget OR octet_length(result::text) > 262144
  THEN RAISE EXCEPTION 'Candidate forecast response exceeds scope budget' USING ERRCODE = '54000'; END IF;
  IF result IS NULL THEN RAISE EXCEPTION 'Candidate forecast close unavailable' USING ERRCODE = '22023'; END IF;
  RETURN result;
END $$;
ALTER FUNCTION public.candidate_forecast_snapshot(text,date,date,date,date) OWNER TO easywind_forecast_reader_definer;
REVOKE ALL ON FUNCTION public.candidate_forecast_snapshot(text,date,date,date,date) FROM PUBLIC;
-- Named grants from the creator's default privileges survive the owner change.
-- Refuse provisioning before commit so every caller requires explicit opt-in.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) acl
    WHERE p.oid = 'public.candidate_forecast_snapshot(text,date,date,date,date)'::regprocedure
      AND acl.privilege_type = 'EXECUTE' AND acl.grantee <> p.proowner
  ) THEN
    RAISE EXCEPTION 'Unexpected non-owner EXECUTE on candidate forecast snapshot'
      USING ERRCODE = 'P1081';
  END IF;
END $$;
COMMIT;
