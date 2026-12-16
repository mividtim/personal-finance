DO $$
DECLARE
  before_rows jsonb;
  after_rows jsonb;
BEGIN
  SELECT snapshot INTO before_rows FROM unchanged_financial_state;
  IF EXISTS (SELECT FROM read_active_scheduled_entries('fictional-checking') WHERE id='payment') THEN
    RAISE EXCEPTION 'Cancellation not durable';
  END IF;
  IF set_scheduled_cancellation('fictional-checking','payment',false) <> 'accepted' THEN
    RAISE EXCEPTION 'Restore not accepted';
  END IF;
  IF set_scheduled_cancellation('fictional-checking','payment',false) <> 'replayed' THEN
    RAISE EXCEPTION 'Restore not idempotent';
  END IF;
  SELECT snapshot INTO after_rows FROM unchanged_financial_state;
  IF after_rows IS DISTINCT FROM before_rows THEN RAISE EXCEPTION 'Financial state changed on restore'; END IF;
END $$;
