INSERT INTO accounts VALUES ('fictional-checking', 'USD'), ('fictional-other', 'USD');
SELECT submit_scheduled_create('fictional-checking','fixture-bill','2031-01-31',0,'PER93_MANUAL_PRIVATE_CANARY',-9007199254740993);
SELECT submit_scheduled_create('fictional-other','fixture-bill','2031-01-31',0,'Other bill',-10);
INSERT INTO workbook_entries VALUES ('fixture','checking',2,'fictional-checking','2031-01-31','Fixture posting',-10);
INSERT INTO checkpoints VALUES ('fictional-checking','2031-01-31',100,false), ('fictional-other','2031-01-31',20,false);
CREATE VIEW per93_fixture_baseline_view AS
SELECT jsonb_build_object(
  'schedule', (SELECT jsonb_agg(to_jsonb(x) ORDER BY account,id) FROM scheduled_entries x),
  'posted', (SELECT jsonb_agg(to_jsonb(x) ORDER BY account,id) FROM postings x),
  'checkpoints', (SELECT jsonb_agg(to_jsonb(x) ORDER BY account,through_day) FROM checkpoints x),
  'receipts', (SELECT jsonb_agg(to_jsonb(x) ORDER BY account,id) FROM scheduled_create_receipts x)
) AS snapshot;
CREATE TABLE per93_fixture_baseline AS SELECT * FROM per93_fixture_baseline_view;
INSERT INTO monthly_checking_debits VALUES
  ('fictional-checking','fixture-bill','2031-01-31','2032-01-31',-9007199254740993),
  ('fictional-other','fixture-bill','2031-01-31','2031-03-31',-10);
CREATE TABLE per93_fixture_projection AS
SELECT * FROM read_monthly_checking_debits('fictional-checking','2031-01-31','2031-03-31') WITH ORDINALITY;
