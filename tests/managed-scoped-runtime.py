"""Synthetic runtime checks using the actual installed wrappers over TLS."""
import os

import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb

OPERATOR = "easywind_scoped_operator"
CORE = "finance_migrator"
WRAPPERS = {
    "edit": ("easywind_schedule_edit_definer",
             "public.candidate_edit_scheduled_entry(text,date,bigint,text,bigint)",
             "public.candidate_edit_scheduled_entry(NULL,NULL,NULL,NULL,NULL)"),
    "forecast": ("easywind_forecast_reader_definer",
                 "public.candidate_forecast_snapshot(text,date,date,date,date)",
                 "public.candidate_forecast_snapshot(NULL,NULL,NULL,NULL,NULL)"),
    "import": ("easywind_csv_period_definer",
               "public.candidate_stage_csv_period(text,date,date,numeric,numeric,jsonb)",
               "public.candidate_stage_csv_period(NULL,NULL,NULL,NULL,NULL,NULL)"),
    "opening": ("easywind_opening_definer", "public.candidate_record_first_opening(numeric)",
                "public.candidate_record_first_opening(NULL)"),
}


def connect(user, secret="FIXTURE_RUNTIME_PASSWORD"):
    return psycopg.connect(host="127.0.0.1", port=os.environ["MANAGED_SCOPED_PORT"],
                           dbname=os.environ["MANAGED_SCOPED_DATABASE"], user=user,
                           password=os.environ[secret], sslmode="verify-full",
                           sslrootcert=os.environ["MANAGED_SCOPED_CA"], autocommit=True)


def denies(conn, code, statement, params=None):
    try:
        conn.execute(statement, params)
    except psycopg.Error as error:
        assert error.sqlstate == code, (error.sqlstate, error.diag.message_primary)
    else:
        raise AssertionError(f"Expected SQLSTATE {code}: {statement}")


def assert_role_and_acl_boundaries(core, operator):
    # Both actual logins reach TLS with exactly their own non-superuser privileges.
    for conn, login in ((core, CORE), (operator, OPERATOR)):
        assert conn.execute("""
            SELECT session_user, current_user, rolsuper, rolbypassrls, ssl
            FROM pg_roles CROSS JOIN pg_stat_ssl
            WHERE rolname = current_user AND pid = pg_backend_pid()
        """).fetchone() == (login, login, False, False, True)

    assert core.execute("""
        SELECT n.nspowner::regrole::text, c.relowner::regrole::text
        FROM pg_namespace n JOIN pg_class c ON c.relnamespace = n.oid
        WHERE n.nspname = 'easywind_scope' AND c.relname IN ('capability','managed_install_receipt')
        ORDER BY c.relname
    """).fetchall() == [(CORE, CORE), (CORE, CORE)]
    assert core.execute("""
        SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity
    """).fetchone() == (7,)
    assert core.execute("""
        SELECT proname, proowner::regrole::text FROM pg_proc
        WHERE oid IN ('public.stage_csv_period(text,text,date,date,numeric,numeric,jsonb)'::regprocedure,
                      'public.approve_statement_close(text,date,date,text,text,numeric)'::regprocedure)
        ORDER BY proname
    """).fetchall() == [("approve_statement_close", CORE), ("stage_csv_period", CORE)]
    assert core.execute("""
        SELECT NOT EXISTS (
            SELECT FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
                WHERE n.nspname IN ('easywind_scope','public') AND a.grantee = 0
            UNION ALL SELECT FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
                WHERE c.relnamespace IN ('easywind_scope'::regnamespace,'public'::regnamespace) AND a.grantee = 0
            UNION ALL SELECT FROM pg_proc p
                CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f',p.proowner))) a
                WHERE p.pronamespace IN ('easywind_scope'::regnamespace,'public'::regnamespace) AND a.grantee = 0
        )
        AND NOT EXISTS (SELECT FROM easywind_scope.capability)
        AND NOT EXISTS (SELECT FROM public.accounts)
        AND NOT EXISTS (SELECT FROM public.checkpoints)
    """).fetchone() == (True,)
    for definer, signature, _ in WRAPPERS.values():
        assert core.execute("""
            SELECT proowner::regrole::text, prosecdef, proconfig @> ARRAY['row_security=on']
            FROM pg_proc WHERE oid = %s::regprocedure
        """, (signature,)).fetchone() == (definer, True, True)
        assert core.execute("""
            SELECT roleid::regrole::text, member::regrole::text,
                   admin_option, inherit_option, set_option, grantor
            FROM pg_auth_members WHERE roleid = %s::regrole OR member = %s::regrole
        """, (definer, definer)).fetchall() == [(definer, OPERATOR, True, False, False, 10)]
        assert core.execute("""
            SELECT NOT (rolcanlogin OR rolinherit OR rolcreaterole OR rolsuper OR rolcreatedb
                        OR rolreplication OR rolbypassrls)
                AND NOT has_schema_privilege(oid, 'public', 'CREATE')
                AND NOT has_schema_privilege(oid, 'easywind_scope', 'CREATE')
            FROM pg_roles WHERE rolname = %s
        """, (definer,)).fetchone() == (True,)
        for conn in (core, operator):
            denies(conn, "42501", sql.SQL("SET ROLE {}").format(sql.Identifier(definer)))
    print("PASS installed owners, private ACLs, seven RLS tables and offline-only ADMIN memberships")


def provision_synthetic(core, operator):
    # The fixture grants each wrapper only to its caller, exercising a new,
    # temporary SET grant by the offline operator after the bootstrap committed.
    for name, (definer, signature, _) in WRAPPERS.items():
        role = sql.Identifier(definer)
        login = sql.Identifier(f"fixture_{name}")
        with operator.transaction():
            operator.execute(sql.SQL("GRANT {} TO {} WITH ADMIN FALSE, INHERIT FALSE, SET TRUE")
                             .format(role, sql.Identifier(OPERATOR)))
            operator.execute(sql.SQL("SET LOCAL ROLE {}").format(role))
            operator.execute(sql.SQL("GRANT EXECUTE ON FUNCTION {} TO {}")
                             .format(sql.SQL(signature), login))
            operator.execute("SET LOCAL ROLE NONE")
            operator.execute(sql.SQL("REVOKE {} FROM {}").format(role, sql.Identifier(OPERATOR)))
        denies(operator, "42501", sql.SQL("SET ROLE {}").format(role))

    core.execute("""
        GRANT USAGE ON SCHEMA public TO fixture_read, fixture_edit, fixture_forecast, fixture_import, fixture_opening;
        GRANT USAGE ON SCHEMA easywind_scope TO fixture_read;
        GRANT EXECUTE ON FUNCTION public.read_scheduled_entries(text),
          easywind_scope.allows(text,text,date), easywind_scope.for_session(text) TO fixture_read;
        GRANT SELECT ON public.scheduled_entries TO fixture_read;
        CREATE POLICY candidate_register_read ON public.scheduled_entries FOR SELECT TO fixture_read
          USING (easywind_scope.allows('register-read', account, effective));
        INSERT INTO public.accounts VALUES
          ('synthetic-primary', 'USD'), ('synthetic-other', 'USD'), ('synthetic-unopened', 'USD');
        INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day) VALUES
          ('fixture_read', 'register-read', 'synthetic-primary', '2061-01-01', '2061-01-31'),
          ('fixture_edit', 'schedule', 'synthetic-primary', '2061-01-01', '2061-01-31'),
          ('fixture_forecast', 'forecast', 'synthetic-primary', '2061-01-01', '2061-01-31'),
          ('fixture_import', 'import', 'synthetic-other', '2061-01-02', '2061-01-31'),
          ('fixture_opening', 'opening', 'synthetic-unopened', '2061-01-01', '2061-01-01');
        INSERT INTO public.scheduled_entries (account,id,effective,position,description,delta) VALUES
          ('synthetic-primary', 'edit-me', '2061-01-10', 1, 'Synthetic original', -7),
          ('synthetic-primary', 'past', '2060-12-31', 2, 'Synthetic out of window', -8),
          ('synthetic-other', 'other', '2061-01-10', 3, 'Synthetic other account', -9);
        INSERT INTO public.checkpoints (account,through_day,balance) VALUES
          ('synthetic-primary', '2061-01-01', 700), ('synthetic-other', '2061-01-01', 100);
        INSERT INTO public.statement_close_provenance
          (account,period_start,period_end,source,source_object,approved_balance) VALUES
          ('synthetic-primary', '2061-01-01', '2061-01-01', 'synthetic', 'close-fixture', 700);
    """)


with connect(CORE, "MIGRATION_PASSWORD") as core, connect(OPERATOR, "MANAGED_SCOPED_PASSWORD") as operator:
    assert_role_and_acl_boundaries(core, operator)
    for name in ("read", *WRAPPERS):
        with connect(f"fixture_{name}") as caller:
            for _, _, invocation in WRAPPERS.values():
                denies(caller, "42501", f"SELECT {invocation}")
    provision_synthetic(core, operator)
    for name in ("read", *WRAPPERS):
        with connect(f"fixture_{name}") as caller:
            denies(caller, "42501", "SET ROLE finance_migrator")
            for capability, (definer, _, invocation) in WRAPPERS.items():
                denies(caller, "42501", sql.SQL("SET ROLE {}").format(sql.Identifier(definer)))
                if capability != name:
                    denies(caller, "42501", f"SELECT {invocation}")
            for statement in (
                "SELECT * FROM public.checkpoints",
                "DELETE FROM easywind_scope.capability",
                "DELETE FROM easywind_scope.managed_install_receipt",
                "CREATE TABLE public.probe(i integer)",
                "SELECT public.stage_csv_period(NULL,NULL,NULL,NULL,NULL,NULL,NULL)",
                "SELECT public.edit_scheduled_entry(NULL,NULL,NULL,NULL,NULL,NULL)",
            ):
                denies(caller, "42501", statement)
    print("PASS five TLS runtime logins cannot assume core owner or definers, invoke native writes, access metadata or create DDL")

    with connect("fixture_read") as caller:
        assert caller.execute("SELECT id FROM public.read_scheduled_entries('synthetic-primary')").fetchall() == [
            ("edit-me",)
        ]
        assert caller.execute("SELECT id FROM public.read_scheduled_entries('synthetic-other')").fetchall() == []
    with connect("fixture_edit") as caller:
        edit = "SELECT public.candidate_edit_scheduled_entry(%s,%s,2,'Synthetic edited',-12)"
        denies(caller, "22023", edit, ("edit-me", "2060-12-31"))
        denies(caller, "P0002", edit, ("other", "2061-01-11"))
        caller.execute(edit, ("edit-me", "2061-01-11"))
        assert core.execute("SELECT id,delta FROM public.scheduled_entries ORDER BY id").fetchall() == [
            ("edit-me", -12), ("other", -9), ("past", -8)
        ]

    with connect("fixture_forecast") as caller:
        forecast = """
            SELECT public.candidate_forecast_snapshot(%s,'2061-01-01','2061-01-31','2061-01-01','2061-01-31')
        """
        denies(caller, "22023", forecast, ("synthetic-other",))
        result = caller.execute(forecast, ("synthetic-primary",)).fetchone()[0]
        assert result["openingBalance"] == "700"
        assert [(row["id"], row["delta"]) for row in result["scheduled"]] == [("edit-me", "-12")]

    with connect("fixture_import") as caller:
        statement = "SELECT public.candidate_stage_csv_period('fixture',%s,%s,100,103,%s)"
        rows = Jsonb([[2, "2061-01-02", "synthetic-other", "Synthetic import", "3"]])
        denies(caller, "22023", statement, ("2061-01-01", "2061-01-02", rows))
        assert caller.execute(statement, ("2061-01-02", "2061-01-02", rows)).fetchone() == ("accepted",)
        assert caller.execute(statement, ("2061-01-02", "2061-01-02", rows)).fetchone() == ("replayed",)
        assert core.execute("SELECT account, closing FROM public.csv_period_batches").fetchall() == [
            ("synthetic-other", 103)
        ]

    with connect("fixture_opening") as caller:
        denies(caller, "22023", "SELECT public.candidate_record_first_opening(NULL)")
        assert core.execute("""
            SELECT NOT EXISTS (SELECT FROM public.checkpoints WHERE account = 'synthetic-unopened')
        """).fetchone() == (True,)
    print("PASS scoped read and edit, forecast isolation, import acceptance and replay, and opening rejection without a checkpoint")
