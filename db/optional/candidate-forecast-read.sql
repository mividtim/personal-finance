-- Synthetic-only, explicit, one-time DBA provisioning after db/001–007.
-- No grant to any existing login and no change to legacy RLS policies.
BEGIN;
CREATE ROLE easywind_forecast_reader_definer NOLOGIN NOINHERIT;
GRANT USAGE ON SCHEMA public TO easywind_forecast_reader_definer;
GRANT SELECT (account, through_day, balance, needs_review) ON public.checkpoints TO easywind_forecast_reader_definer;
GRANT SELECT (account, period_end, approved_balance) ON public.statement_close_provenance TO easywind_forecast_reader_definer;
GRANT SELECT (account, id, effective, position, description, delta, cancelled) ON public.scheduled_entries TO easywind_forecast_reader_definer;
GRANT SELECT (account, check_id, issued_on, assumed_on, delta) ON public.check_intent TO easywind_forecast_reader_definer;
GRANT SELECT (account, match_id, posted_on, delta) ON public.check_observation TO easywind_forecast_reader_definer;
CREATE POLICY candidate_forecast_read ON public.checkpoints
  FOR SELECT TO easywind_forecast_reader_definer USING (account = 'fictional-checking');
CREATE POLICY candidate_forecast_read ON public.statement_close_provenance
  FOR SELECT TO easywind_forecast_reader_definer USING (account = 'fictional-checking');
CREATE POLICY candidate_forecast_read ON public.scheduled_entries
  FOR SELECT TO easywind_forecast_reader_definer USING (account = 'fictional-checking');
CREATE POLICY candidate_forecast_read ON public.check_intent
  FOR SELECT TO easywind_forecast_reader_definer USING (account = 'fictional-checking');
CREATE POLICY candidate_forecast_read ON public.check_observation
  FOR SELECT TO easywind_forecast_reader_definer USING (account = 'fictional-checking');

CREATE FUNCTION public.candidate_forecast_snapshot(
  requested_account text, expected_first date, expected_last date, opening date, ending date
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  selected_account CONSTANT text := 'fictional-checking';
  first_close CONSTANT date := DATE '2033-12-31';
  last_day CONSTANT date := DATE '2035-12-31';
  scope jsonb;
  result jsonb;
BEGIN
  IF requested_account IS DISTINCT FROM selected_account OR expected_first IS DISTINCT FROM first_close
    OR expected_last IS DISTINCT FROM last_day
  THEN RAISE EXCEPTION 'Candidate forecast scope mismatch' USING ERRCODE = '22023'; END IF;
  -- Prevent silently absent rows when policies drift. FORCE RLS is compatible
  -- because the non-login definer does not own these tables.
  IF EXISTS (
    SELECT 1 FROM pg_class c WHERE c.oid IN ('public.checkpoints'::regclass,
      'public.statement_close_provenance'::regclass, 'public.scheduled_entries'::regclass,
      'public.check_intent'::regclass, 'public.check_observation'::regclass)
      AND c.relrowsecurity AND (
        EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid
          AND NOT p.polpermissive AND p.polcmd IN ('r','*'))
        OR NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid
          AND p.polname = 'candidate_forecast_read' AND p.polpermissive AND p.polcmd = 'r'
          AND p.polroles = ARRAY[current_user::regrole::oid]
          AND pg_get_expr(p.polqual,p.polrelid) = '(account = ''fictional-checking''::text)')
      )
  ) THEN RAISE EXCEPTION 'Candidate forecast read policy unavailable' USING ERRCODE = '55000'; END IF;
  scope := jsonb_build_object('account',selected_account,'firstClose',to_char(first_close,'YYYY-MM-DD'),
    'lastDay',to_char(last_day,'YYYY-MM-DD'),'maxProjectedDays',366,'version',1);
  IF opening IS NULL AND ending IS NULL THEN
    RETURN jsonb_build_object('scope',scope,'closes',coalesce((
      SELECT jsonb_agg(jsonb_build_object('date',to_char(d.period_end,'YYYY-MM-DD'),
        'balance',d.approved_balance::text) ORDER BY d.period_end DESC)
      FROM (
        SELECT p.period_end, p.approved_balance FROM public.statement_close_provenance p
        JOIN public.checkpoints c ON c.account = p.account AND c.through_day = p.period_end
        WHERE p.account = selected_account AND p.period_end >= first_close AND p.period_end < last_day
          AND NOT c.needs_review AND c.balance = p.approved_balance
        ORDER BY p.period_end DESC LIMIT 24
      ) d
    ),'[]'::jsonb));
  END IF;
  IF opening IS NULL OR ending IS NULL OR opening < first_close OR ending > last_day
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
    SELECT i.check_id,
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
    UNION ALL
    SELECT NULL, 'unresolved-posting', NULL, NULL FROM public.check_observation o
    WHERE o.account = selected_account AND o.match_id IS NULL AND o.posted_on <= ending
  ), planned AS (
    SELECT s.id, s.effective, s.position, s.description, s.delta FROM public.scheduled_entries s
    WHERE s.account = selected_account AND s.effective > opening AND s.effective <= ending AND NOT s.cancelled
      AND NOT EXISTS (SELECT 1 FROM checks c WHERE c.check_id = s.id)
  )
  SELECT jsonb_build_object('scope',scope,'opening',to_char(opening,'YYYY-MM-DD'),'ending',to_char(ending,'YYYY-MM-DD'),
    'openingBalance',a.approved_balance::text,
    'needsReview',EXISTS (SELECT 1 FROM checks WHERE state IN ('unresolved-posting','assumption-needs-review')),
    'scheduled',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id',s.id,'date',to_char(s.effective,'YYYY-MM-DD'),'position',s.position::text,'description',s.description,'delta',s.delta::text
    ) ORDER BY s.effective,s.position,s.id COLLATE "C") FROM planned s),'[]'::jsonb),
    'checks',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id',c.check_id,'state',c.state,'date',to_char(c.effect_day,'YYYY-MM-DD'),'delta',c.delta::text
    ) ORDER BY c.effect_day NULLS LAST,c.check_id COLLATE "C",c.state COLLATE "C") FROM checks c),'[]'::jsonb))
  INTO result FROM approved a;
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
