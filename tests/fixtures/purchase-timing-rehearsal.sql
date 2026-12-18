INSERT INTO accounts VALUES ('fictional-checking','USD'), ('other-checking','USD');
INSERT INTO checkpoints VALUES ('fictional-checking','2034-01-31',420000,false),
  ('other-checking','2034-01-31',900000,false);
INSERT INTO workbook_entries VALUES
  ('PER105_BOOKED','checking',2,'fictional-checking','2034-02-14','Fictional booked receipt',30000);
SELECT approve_statement_close('fictional-checking','2034-02-01','2034-02-28',
  'fixture','purchase-timing-cutoff',450000);
INSERT INTO scheduled_entries (account,id,effective,position,description,delta) VALUES
  ('fictional-checking','past-payment','2034-02-28',0,'Old scheduled record',-99999),
  ('fictional-checking','march-rent','2034-03-10',0,'Fictional March rent',-150000),
  ('fictional-checking','march-pay','2034-03-15',0,'Fictional March pay',350000),
  ('fictional-checking','april-rent','2034-04-01',0,'Fictional April rent',-150000),
  ('fictional-checking','beyond-horizon','2034-04-06',0,'Outside range',-950000),
  ('other-checking','other-account','2034-03-11',0,'Other account movement',-650000);
