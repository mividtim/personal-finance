INSERT INTO accounts VALUES ('fictional-checking','USD'), ('fictional-other','USD');
INSERT INTO checkpoints (account, through_day, balance) VALUES ('fictional-checking','2033-12-30',100000);
SELECT approve_statement_close('fictional-checking','2033-12-31','2033-12-31','fixture','december',100000);
INSERT INTO monthly_checking_debits VALUES
  ('fictional-checking','monthly-bill','2033-12-31','2034-03-31',-9007199254740993),
  ('fictional-other','monthly-bill','2033-12-31','2034-03-31',-7);
SELECT create_scheduled_entry('fictional-checking','monthly-bill','2034-01-31',1,'Monthly debit: monthly-bill',-9007199254740993);
SELECT create_scheduled_entry('fictional-checking','historic','2033-12-31',1,'Historical schedule',-9);
SELECT create_scheduled_entry('fictional-checking','mailed','2034-01-29',1,'Tracked check',-2301);
SELECT record_check_intent('fictional-checking','mailed','2034-02-01');
INSERT INTO workbook_entries VALUES ('synthetic-statement','checking',2,'fictional-checking','2034-01-31','Matched check',-2301);
SELECT record_check_observation('fictional-checking','synthetic-statement','checking',2);
SELECT confirm_check_match('fictional-checking','synthetic-statement','checking',2,'mailed');
