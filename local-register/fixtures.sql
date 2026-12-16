INSERT INTO accounts (id, currency) VALUES ('fictional-checking','USD'), ('fictional-other','USD')
  ON CONFLICT (id) DO NOTHING;
SELECT create_scheduled_entry('fictional-other','other-only','2034-01-16',1,'Other account only',-999999);
INSERT INTO checkpoints (account, through_day, balance) VALUES
  ('fictional-checking', '2034-01-13', -9007199254740993),
  ('fictional-other', '2034-01-14', 23000);
INSERT INTO workbook_entries (workbook, sheet, source_row, account, effective, description, delta)
VALUES ('fixture-statement','checking',2,'fictional-checking','2034-01-15','Statement posting',-8);
SELECT approve_statement_close('fictional-checking','2034-01-14','2034-01-15',
  'fixture','checking-january',-9007199254741001);
SELECT approve_statement_close('fictional-other','2034-01-15','2034-01-16',
  'fixture','other-january',23000);
