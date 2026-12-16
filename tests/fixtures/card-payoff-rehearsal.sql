INSERT INTO accounts VALUES ('fictional-checking','USD'), ('card','USD');
INSERT INTO checkpoints VALUES ('fictional-checking','2036-02-01',9007199254740999,false),
  ('card','2036-02-01',-12003,false);
INSERT INTO workbook_entries VALUES
  ('PER102_FIXTURE_PURCHASE','card',2,'card','2036-02-04','Fictional purchase',-3749);
SELECT approve_statement_close('fictional-checking','2036-02-02','2036-02-04',
  'fixture','pre-payoff',9007199254740999);
INSERT INTO transfers(id,source_id,target_id,currency,amount,effective)
VALUES ('PER102_FIXTURE_PAYOFF','fictional-checking','card','USD',6007,'2036-02-10');
SELECT approve_statement_close('fictional-checking','2036-02-05','2036-02-10',
  'fixture','posted-cutoff',9007199254734992);
