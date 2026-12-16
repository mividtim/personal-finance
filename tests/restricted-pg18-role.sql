-- Test-only DDL. The unchanged loopback app requests a literal postgres login;
-- this separate cluster bootstraps its administrative identity as fixture_admin.
BEGIN;
REVOKE ALL ON DATABASE easywind_synthetic FROM PUBLIC;
GRANT CONNECT ON DATABASE easywind_synthetic TO postgres;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO postgres;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
GRANT EXECUTE ON FUNCTION read_scheduled_entries(text), read_statement_closes(text),
  edit_scheduled_entry(text,text,date,bigint,text,bigint) TO postgres;
GRANT SELECT ON scheduled_entries, checkpoints, statement_close_provenance TO postgres;
GRANT UPDATE (effective, position, description, delta) ON scheduled_entries TO postgres;
ALTER TABLE scheduled_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE statement_close_provenance ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_schedule ON scheduled_entries TO postgres USING (account = 'fictional-checking');
CREATE POLICY fixture_checkpoint ON checkpoints FOR SELECT TO postgres USING (account = 'fictional-checking');
CREATE POLICY fixture_close ON statement_close_provenance FOR SELECT TO postgres USING (account = 'fictional-checking');
COMMIT;
