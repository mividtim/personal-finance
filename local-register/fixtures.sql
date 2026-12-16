INSERT INTO accounts (id, currency) VALUES ('fictional-checking','USD'), ('fictional-other','USD')
  ON CONFLICT (id) DO NOTHING;
SELECT create_scheduled_entry('fictional-other','other-only','2034-01-16',1,'Other account only',-999999);
