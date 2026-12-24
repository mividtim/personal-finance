BEGIN;
-- The optional profile starts from a private schema, before any runtime grants.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
ALTER TABLE public.checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scheduled_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.statement_close_provenance ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_intent ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_observation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workbook_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.csv_period_batches ENABLE ROW LEVEL SECURITY;
COMMIT;
