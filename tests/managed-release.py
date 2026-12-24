"""Real non-superuser install and provision, packaged Chromium, and no-op release."""
from contextlib import contextmanager
from datetime import date
import json
import os
import re
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import time
from uuid import uuid4

import psycopg
from psycopg import sql

from managed_release import CORE_RECEIPTS_SQL
from install_managed_scoped import DEFINERS

CORE = "finance_migrator"
OPERATOR = "easywind_scoped_operator"
PROVISIONER = "fixture_offline_provisioner"
DATABASE = os.environ["MIGRATION_DATABASE"]
SCRATCH = Path(os.environ["FIXTURE_RELEASE_SCRATCH"])
ACCOUNT = "fictional-release-ledger"
READER = "easywind_register_reader"
WRAPPERS = (
    ("easywind_schedule_editor", "schedule", "public.candidate_edit_scheduled_entry(text,date,bigint,text,bigint)"),
    ("easywind_forecast_runtime", "forecast", "public.candidate_forecast_snapshot(text,date,date,date,date)"),
    ("easywind_statement_runtime", "import", "public.candidate_stage_csv_period(text,date,date,numeric,numeric,jsonb)"),
    ("easywind_opening_runtime", "opening", "public.candidate_record_first_opening(numeric)"),
)
LOGINS = [READER, *(role for role, _, _ in WRAPPERS)]
WINDOWS = {
    "register-read": ["2061-01-02", "2061-01-31"],
    "schedule": ["2061-01-02", "2061-01-31"],
    "forecast": ["2061-01-01", "2061-02-28"],
    "import": ["2061-01-02", "2061-01-31"],
    "opening": ["2061-01-01", "2061-01-01"],
}


def connect(user, password, db=DATABASE):
    return psycopg.connect(host="127.0.0.1", port=os.environ["MIGRATION_PORT"], dbname=db,
                           user=user, password=password, sslmode="verify-full",
                           sslrootcert=os.environ["MIGRATION_CA"], gssencmode="disable", autocommit=True)


def check(command, expected, env=None, cwd=None, ok=True):
    result = subprocess.run(command, env=env, cwd=cwd, capture_output=True, text=True, timeout=180)
    if (result.returncode == 0) != ok or (result.stdout if ok else result.stderr).strip() != expected:
        sys.exit("FAIL expected release outcome: " + expected)
    print("PASS " + expected, flush=True)


def migrate(expected, ok=True):
    check([sys.executable, "migrations/run.py"], expected, ok=ok)


def bootstrap(expected, ok=True):
    check([sys.executable, "migrations/install_managed_scoped.py"], expected, ok=ok)


def release(mode="verify", failure=None, env=None, cwd=None):
    check([sys.executable, "migrations/managed_release.py", mode],
          failure or ("Installed reviewed ledger binding" if mode == "bind"
                      else "Verified provisioned managed release (read-only)"), env, cwd, ok=failure is None)


def create_login(conn, role, password, attributes="NOINHERIT"):
    conn.execute(sql.SQL("CREATE ROLE {} LOGIN {} PASSWORD {}").format(
        sql.Identifier(role), sql.SQL(attributes), sql.Literal(password)))


def bootstrap_roles():
    # The disposable cluster's bootstrap role prepares the login scaffolding.
    # The provisioner creates core and operator just as in the #119 rehearsal.
    for attempt in range(50):
        try:
            admin = connect("postgres", os.environ["POSTGRES_PASSWORD"], "postgres")
            break
        except psycopg.OperationalError:
            if attempt == 49:
                raise
            time.sleep(0.1)
    with admin:
        admin.execute("CREATE ROLE fixture_offline_provisioner LOGIN NOINHERIT CREATEROLE")
        admin.execute("SET ROLE fixture_offline_provisioner")
        create_login(admin, CORE, os.environ["MIGRATION_PASSWORD"], "INHERIT")
        create_login(admin, OPERATOR, os.environ["MANAGED_SCOPED_PASSWORD"], "NOINHERIT CREATEROLE")
        admin.execute("GRANT finance_migrator TO easywind_scoped_operator WITH ADMIN FALSE, INHERIT FALSE, SET TRUE")
        admin.execute("RESET ROLE")
        admin.execute(sql.SQL("CREATE DATABASE {} OWNER finance_migrator").format(sql.Identifier(DATABASE)))
        assert admin.execute("SHOW server_version_num").fetchone() == ("180006",)
    print("PASS PostgreSQL 18.6 with verify-full TLS", flush=True)


@contextmanager
def assume_definer(operator, definer):
    role = sql.Identifier(definer)
    with operator.transaction():
        operator.execute(sql.SQL("GRANT {} TO easywind_scoped_operator WITH ADMIN FALSE, INHERIT FALSE, SET TRUE")
                         .format(role))
        operator.execute(sql.SQL("SET LOCAL ROLE {}").format(role))
        yield
        operator.execute("SET LOCAL ROLE NONE")
        operator.execute(sql.SQL("REVOKE {} FROM easywind_scoped_operator").format(role))


def provision(admin, core, operator):
    passwords = {role: secrets.token_hex(24) for role in LOGINS}
    for role, password in passwords.items():
        create_login(admin, role, password)
    for definer, (login, _, signature) in zip(DEFINERS, WRAPPERS, strict=True):
        with assume_definer(operator, definer):
            operator.execute(sql.SQL("GRANT EXECUTE ON FUNCTION {} TO {}")
                             .format(sql.SQL(signature), sql.Identifier(login)))
    login_list = sql.SQL(", ").join(map(sql.Identifier, LOGINS))
    with core.transaction():
        core.execute(sql.SQL("REVOKE ALL ON DATABASE {} FROM PUBLIC").format(sql.Identifier(DATABASE)))
        core.execute(sql.SQL("GRANT CONNECT ON DATABASE {} TO easywind_scoped_operator, {}")
                     .format(sql.Identifier(DATABASE), login_list))
        core.execute(sql.SQL("GRANT USAGE ON SCHEMA public TO {}").format(login_list))
        core.execute("""
            GRANT USAGE ON SCHEMA easywind_scope TO easywind_register_reader;
            GRANT EXECUTE ON FUNCTION public.read_scheduled_entries(text),
                easywind_scope.allows(text,text,date), easywind_scope.for_session(text),
                easywind_scope.has_policy(regclass,name,"char",text,text) TO easywind_register_reader;
            GRANT SELECT ON public.scheduled_entries TO easywind_register_reader;
            CREATE POLICY candidate_register_read ON public.scheduled_entries FOR SELECT TO easywind_register_reader
                USING (easywind_scope.allows('register-read', account, effective));
        """)
        # The hosted transaction makes a direct call to the binding gate for each capability.
        core.execute("""
            GRANT USAGE ON SCHEMA easywind_scope TO easywind_schedule_editor, easywind_forecast_runtime,
                easywind_statement_runtime;
            GRANT EXECUTE ON FUNCTION easywind_scope.for_session(text) TO easywind_schedule_editor,
                easywind_forecast_runtime, easywind_statement_runtime;
        """)
        core.execute("INSERT INTO public.accounts VALUES (%s, 'USD')", (ACCOUNT,))
        incarnation = core.execute("""
            INSERT INTO easywind_scope.ledger_binding (account, database_oid)
            SELECT %s, oid FROM pg_database WHERE datname = current_database()
            RETURNING incarnation::text
        """, (ACCOUNT,)).fetchone()[0]
        for role, capability in [(READER, "register-read"), *((r, c) for r, c, _ in WRAPPERS)]:
            core.execute("""
                INSERT INTO easywind_scope.capability (login_role, capability, account, first_day, last_day)
                VALUES (%s::regrole, %s, %s, %s, %s)
            """, (role, capability, ACCOUNT, *WINDOWS[capability]))
        core.execute("SELECT public.create_scheduled_entry(%s,'fixture-edit','2061-01-05',1,'Synthetic bill',-100)",
                     (ACCOUNT,))
    scope = {"account": ACCOUNT, "incarnation": incarnation, "windows": WINDOWS}
    scope_path = SCRATCH / "scope.json"
    scope_path.write_text(json.dumps(scope))
    os.environ["MANAGED_RELEASE_SCOPE_FILE"] = str(scope_path)
    return scope, passwords


def snapshot(conn):
    # Fixture-only equality checks. Row contents and catalog dumps never leave memory.
    conn.execute("SET search_path = pg_catalog")
    relations = conn.execute("""
        SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'easywind_scope') AND c.relkind = 'r' ORDER BY 1, 2
    """).fetchall()
    rows = [conn.execute(sql.SQL("SELECT xmin::text, ctid::text, to_jsonb(t)::text FROM {} t ORDER BY 3")
                         .format(sql.Identifier(schema, table))).fetchall() for schema, table in relations]
    catalog = conn.execute(Path("migrations/managed-release-catalog.sql").read_text()).fetchone()
    memberships = conn.execute("SELECT to_jsonb(m)::text FROM pg_auth_members m ORDER BY 1").fetchall()
    roles = conn.execute("SELECT to_jsonb(r)::text FROM pg_roles r ORDER BY 1").fetchall()
    return catalog, memberships, roles, rows


def drift(admin, mutation, undo, failure):
    admin.execute(mutation)
    try:
        before = snapshot(admin)
        release(failure=failure)
        assert snapshot(admin) == before, "refusal changed fixture state"
    finally:
        admin.execute(undo)
    release()


def exercise_refusals(admin):
    scoped = os.environ["MANAGED_RELEASE_BOOTSTRAP_HASH"]
    drift(admin, "CREATE TABLE public.release_probe (i int)",
          "DROP TABLE public.release_probe", "managed release catalog drift")
    drift(admin, "ALTER TABLE public.scheduled_entries DISABLE ROW LEVEL SECURITY",
          "ALTER TABLE public.scheduled_entries ENABLE ROW LEVEL SECURITY", "managed release catalog drift")
    drift(admin, "GRANT INSERT ON public.scheduled_entries TO easywind_register_reader",
          "REVOKE INSERT ON public.scheduled_entries FROM easywind_register_reader", "managed release ACL drift")
    drift(admin, "GRANT easywind_register_reader TO easywind_schedule_editor WITH INHERIT FALSE, SET TRUE",
          "REVOKE easywind_register_reader FROM easywind_schedule_editor", "managed release runtime role drift")
    drift(admin, "ALTER ROLE easywind_forecast_runtime BYPASSRLS",
          "ALTER ROLE easywind_forecast_runtime NOBYPASSRLS", "managed release runtime role drift")
    drift(admin, "GRANT finance_migrator TO easywind_forecast_runtime WITH INHERIT FALSE, SET TRUE",
          "REVOKE finance_migrator FROM easywind_forecast_runtime", "managed scoped membership refused")
    drift(admin, "UPDATE public.schema_migrations SET applied_at = applied_at + interval '1 second' WHERE version = 2",
          "UPDATE public.schema_migrations SET applied_at = applied_at - interval '1 second' WHERE version = 2",
          "managed release core receipt drift")
    drift(admin, "UPDATE easywind_scope.managed_install_receipt SET scoped_hash = repeat('0', 64)",
          sql.SQL("UPDATE easywind_scope.managed_install_receipt SET scoped_hash = {}").format(sql.Literal(scoped)),
          "managed release scoped receipt drift")
    drift(admin, "UPDATE easywind_scope.capability SET last_day = '2061-01-30' WHERE capability = 'schedule'",
          "UPDATE easywind_scope.capability SET last_day = '2061-01-31' WHERE capability = 'schedule'",
          "managed release capability metadata drift")
    drift(admin, "UPDATE easywind_scope.ledger_binding SET database_oid = 0",
          "UPDATE easywind_scope.ledger_binding SET database_oid = (SELECT oid FROM pg_database WHERE datname = current_database())",
          "managed release ledger binding drift")
    before = snapshot(admin)
    release(failure="managed scoped target refused", env={**os.environ, "MANAGED_SCOPED_EXPECTED_TARGET": "fixture-wrong"})
    release(failure="Managed release check failed. Stop release and investigate privately.",
            env={**os.environ, "MANAGED_SCOPED_CA": str(SCRATCH / "missing-ca.crt")})
    for path, failure in [("db/optional/candidate-ledger-incarnation.sql", "managed release binding checksum mismatch"),
                          ("db/optional/candidate-schedule-edit.sql", "scoped SQL checksum mismatch"),
                          ("db/001.sql", "source checksum mismatch")]:
        copy = SCRATCH / "changed-source"
        for directory in ("db", "migrations"):
            shutil.copytree(directory, copy / directory, dirs_exist_ok=True)
        with (copy / path).open("a") as file:
            file.write("\n-- Deliberate fixture checksum mismatch\n")
        release(failure=failure, cwd=copy)
    assert snapshot(admin) == before
    print("PASS drift refusals preserved rows, receipt tuples and grants", flush=True)


def exercise_browser(scope, passwords):
    command = ["node", "tests/managed-release-browser.mjs"]
    hosted_passwords = {role: password for role, password in passwords.items() if role != "easywind_opening_runtime"}
    env = {**os.environ, "FIXTURE_HOSTED_SCOPE": json.dumps(scope),
           "FIXTURE_HOSTED_PASSWORDS": json.dumps(hosted_passwords)}
    # The browser gets only its own fixture runtime secrets, never owner/operator access.
    for name in ("POSTGRES_PASSWORD", "MIGRATION_PASSWORD", "MANAGED_SCOPED_PASSWORD"):
        del env[name]
    result = subprocess.run(command, env=env, capture_output=True, text=True, timeout=180)
    lines = result.stdout.splitlines()
    expected = [
        "PASS Unsigned request refused; signed profile exposed the provisioned opaque incarnation",
        "PASS Signed packaged register saved the fictional -$2.25 schedule edit",
        "PASS Signed packaged statement preview reconciled to $99.97 and confirm returned accepted",
    ]
    if not lines or not re.fullmatch(
        r"PASS Chromium [0-9]+(?:\.[0-9]+){3} opened the packaged SOPS/HTTPS entry", lines[0]
    ):
        sys.exit("FAIL packaged Chromium did not start with the expected browser")
    chromium = lines.pop(0)
    print(chromium, flush=True)
    for actual, allowed in zip(lines, expected):
        if actual != allowed:
            break
        print(allowed, flush=True)
    if result.returncode or lines != expected:
        sys.exit("FAIL packaged Chromium rehearsal did not complete")
    return chromium.split()[2]


def run():
    receipt_path = os.environ.get("FIXTURE_RELEASE_RECEIPT")
    bootstrap_roles()
    with (connect("postgres", os.environ["POSTGRES_PASSWORD"]) as admin,
          connect(CORE, os.environ["MIGRATION_PASSWORD"]) as core,
          connect(OPERATOR, os.environ["MANAGED_SCOPED_PASSWORD"]) as operator):
        migrate("Applied 9 of 9 migrations")
        os.environ["MANAGED_RELEASE_CORE_RECEIPTS_HASH"] = core.execute(CORE_RECEIPTS_SQL).fetchone()[0]
        core_receipts = core.execute("SELECT xmin::text, ctid::text, * FROM public.schema_migrations ORDER BY version").fetchall()
        migrate("Applied 0 of 9 migrations")
        bootstrap("Applied 6 of 6 managed scoped installation files")
        bootstrap("Applied 0 of 6 managed scoped installation files")
        os.environ["MANAGED_RELEASE_BOOTSTRAP_HASH"] = core.execute(
            "SELECT scoped_hash FROM easywind_scope.managed_install_receipt").fetchone()[0]
        scoped_receipt = core.execute("SELECT xmin::text, ctid::text, * FROM easywind_scope.managed_install_receipt").fetchall()
        release("bind")
        release("bind", failure="managed release pristine bootstrap drift")
        assert core.execute("SELECT xmin::text, ctid::text, * FROM public.schema_migrations ORDER BY version").fetchall() == core_receipts
        assert core.execute("SELECT xmin::text, ctid::text, * FROM easywind_scope.managed_install_receipt").fetchall() == scoped_receipt
        print("PASS binding preserved both original receipts", flush=True)
        migrate("schema drift", ok=False)
        scope, passwords = provision(admin, core, operator)
        release()
        if receipt_path:
            database, user, version, tls = operator.execute("""
                SELECT current_database(), current_user, current_setting('server_version_num'),
                       (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid())
            """).fetchone()
            assert (database, user, version, tls) == (DATABASE, OPERATOR, "180006", True)
            database_id = uuid4().hex
        with connect("easywind_opening_runtime", passwords["easywind_opening_runtime"]) as opening:
            assert opening.execute("SELECT public.candidate_record_first_opening(%s)", (10000,)).fetchone() == ("accepted",)
        assert core.execute("""
            SELECT through_day, balance FROM public.checkpoints WHERE account = %s
        """, (ACCOUNT,)).fetchall() == [(date(2061, 1, 1), 10000)]
        print("PASS opening accepted through the dedicated TLS caller and reviewed wrapper", flush=True)
        chromium = exercise_browser(scope, passwords)
        assert core.execute("SELECT delta FROM public.scheduled_entries WHERE account = %s", (ACCOUNT,)).fetchone() == (-225,)
        assert core.execute("SELECT closing FROM public.csv_period_batches WHERE account = %s", (ACCOUNT,)).fetchone() == (9997,)
        print("PASS PostgreSQL shows the browser's -225 cent schedule edit and 9,997 cent statement close", flush=True)

        before = snapshot(admin)
        release()
        release()
        migrate("schema drift", ok=False)
        bootstrap("scoped install requires empty core data", ok=False)
        assert snapshot(admin) == before
        print("PASS repeat releases and core refusal preserved all ledger rows, receipt tuple identities, ACLs and grants", flush=True)
        exercise_refusals(admin)
        if receipt_path:
            # Only issue receipts after checking the installed database and its browser writes.
            context = json.loads(os.environ["FIXTURE_RELEASE_CONTEXT"])
            database_receipt = {**context, "id": database_id, "ok": True, "database": database,
                                "user": user, "serverVersion": version, "tls": tls,
                                "coreReceipt": os.environ["MANAGED_RELEASE_CORE_RECEIPTS_HASH"],
                                "scopedReceipt": os.environ["MANAGED_RELEASE_BOOTSTRAP_HASH"]}
            smoke_receipt = {**context, "id": uuid4().hex, "databaseId": database_id,
                             "passed": True, "appDenied": True, "ownerPassed": True,
                             "chromium": chromium}
            with Path(receipt_path).open("x") as receipt:
                json.dump({"database": database_receipt, "smoke": smoke_receipt}, receipt)


if __name__ == "__main__":
    try:
        run()
    except Exception:
        sys.exit("FAIL disposable managed release rehearsal; fixture diagnostics suppressed")
