"""Install the reviewed scoped SQL on disposable, core-only PostgreSQL 18."""
import hashlib
import os
from pathlib import Path
import re
import sys

import psycopg
from psycopg import sql
from pglast import ast, parse_sql

from run import HERE, ROLE, Refusal, fingerprint, require, reviewed

MANIFEST_SHA256 = "6bdc0162efb0fc566d6217b004d9ed513ccc7fa5cb41783158ac10f830735151"
DEFINERS = [
    "easywind_schedule_edit_definer",
    "easywind_forecast_reader_definer",
    "easywind_csv_period_definer",
    "easywind_opening_definer",
]


def plan():
    manifest = HERE / "scoped.sha256"
    require(manifest.is_file() and not manifest.is_symlink(), "scoped manifest missing")
    raw = manifest.read_bytes()
    require(hashlib.sha256(raw).hexdigest() == MANIFEST_SHA256, "scoped manifest mismatch")
    bodies = []
    for line in raw.decode().splitlines():
        digest, name = line.split()
        path = HERE / name
        expected_path = Path(os.path.abspath(path))
        require(path.is_file() and not path.is_symlink() and path.resolve() == expected_path,
                "scoped SQL missing or linked")
        source = path.read_bytes()
        require(hashlib.sha256(source).hexdigest() == digest, "scoped SQL checksum mismatch")
        script = source.decode()
        start = script.index("BEGIN;\n")
        require(all(not line.strip() or line.startswith("--")
                    for line in script[:start].splitlines()) and script.endswith("\nCOMMIT;\n"),
                "unsupported scoped transaction wrapper")
        body = script[start + len("BEGIN;"):-len("COMMIT;\n")]
        statements = parse_sql(body)
        require(statements and not any(isinstance(s.stmt, ast.TransactionStmt) for s in statements),
                "unsafe scoped transaction boundary")
        bodies.append(body)
    return bodies


def connect():
    env = os.environ
    port, database, user, password = (env["SCOPED_" + key] for key in
                                      ("PORT", "DATABASE", "USER", "PASSWORD"))
    require(re.fullmatch(r"[1-9][0-9]{0,4}", port) and int(port) <= 65535
            and re.fullmatch(r"easywind_capability_[a-z0-9_]{1,43}", database)
            and re.fullmatch(r"[a-z][a-z0-9_]{0,62}", user) and password
            and env["SCOPED_EXPECTED_TARGET"] == f"{user}@127.0.0.1:{port}/{database}",
            "scoped target refused")
    for key in list(env):
        if key.startswith("PG"):
            del env[key]
    return psycopg.connect(
        host="127.0.0.1", port=port, dbname=database, user=user, password=password,
        sslmode="verify-full", sslrootcert=env["SCOPED_CA"], gssencmode="disable",
        connect_timeout=10, autocommit=True, application_name="easywind_scoped_install",
        options="-c search_path=public -c standard_conforming_strings=on "
                "-c statement_timeout=120000 -c client_encoding=UTF8")


def fresh_core(conn, core_receipts):
    require(core_receipts[-1][3] == fingerprint(conn), "unsafe preexisting core structure")
    safe = conn.execute("""
        SELECT NOT EXISTS (
            SELECT FROM pg_roles WHERE rolname = ANY(%s)
            UNION ALL SELECT FROM pg_policy WHERE polrelid IN
                (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace)
            UNION ALL SELECT FROM pg_default_acl WHERE defaclrole IN
                (current_user::regrole, 'finance_migrator'::regrole)
            UNION ALL SELECT FROM pg_event_trigger WHERE evtenabled <> 'D'
            UNION ALL SELECT FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
                WHERE c.relnamespace = 'public'::regnamespace AND a.grantee <> c.relowner
            UNION ALL SELECT FROM pg_attribute a JOIN pg_class c ON a.attrelid = c.oid
                WHERE c.relnamespace = 'public'::regnamespace AND a.attacl IS NOT NULL
            UNION ALL SELECT FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
                WHERE p.pronamespace = 'public'::regnamespace AND a.grantee NOT IN (0, p.proowner)
            UNION ALL SELECT FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
                WHERE n.nspname = 'public' AND (a.grantee NOT IN (0, n.nspowner)
                    OR (a.grantee = 0 AND a.privilege_type <> 'USAGE'))
        )
    """, (DEFINERS,)).fetchone()[0]
    require(safe, "unsafe preexisting scoped state")


def require_empty(conn):
    tables = conn.execute("""
        SELECT relname FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
          AND relname <> 'schema_migrations'
    """).fetchall()
    for (table,) in tables:
        empty = conn.execute(sql.SQL("SELECT NOT EXISTS (SELECT FROM public.{})")
                             .format(sql.Identifier(table))).fetchone()[0]
        require(empty, "scoped install requires empty core data")


def state(conn):
    return fingerprint(conn), conn.execute((HERE / "scoped-state.sql").read_text(),
                                           (DEFINERS,)).fetchone()[0]


def install(conn, core, bodies):
    environment = os.environ
    session = conn.execute("""
        SELECT current_database(), session_user, current_user, rolsuper,
               current_setting('server_version_num')::int / 10000, ssl, pg_is_in_recovery()
        FROM pg_roles CROSS JOIN pg_stat_ssl
        WHERE rolname = current_user AND pid = pg_backend_pid()
    """).fetchone()
    user = environment["SCOPED_USER"]
    require(user != ROLE and session == (environment["SCOPED_DATABASE"], user, user,
                                         True, 18, True, False), "scoped installer role refused")
    with conn.transaction():
        conn.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
        # Share the existing core runner's lock without changing its contract.
        conn.execute("SELECT pg_advisory_xact_lock(113, 1)")
        require(conn.execute("""
            SELECT EXISTS (
                SELECT FROM pg_class c CROSS JOIN pg_database d
                WHERE c.oid = to_regclass('public.schema_migrations')
                  AND c.relkind = 'r' AND d.datname = current_database()
                  AND c.relowner = d.datdba AND c.relowner = to_regrole('finance_migrator')
            )
        """).fetchone()[0], "complete reviewed core receipts required")
        ledger = conn.execute("""
            SELECT version, filename, checksum, schema_hash FROM public.schema_migrations
            ORDER BY version
        """).fetchall()
        require(len(core) == 9 and [r[:3] for r in ledger] == [e[:3] for e in core],
                "complete reviewed core receipts required")
        scope = conn.execute("""
            SELECT n.nspowner = current_user::regrole,
                   c.relkind = 'r' AND c.relowner = current_user::regrole
            FROM pg_namespace n LEFT JOIN pg_class c
              ON c.relnamespace = n.oid AND c.relname = 'install_receipt'
            WHERE n.nspname = 'easywind_scope'
        """).fetchone()
        if scope is not None:
            require(scope == (True, True), "untracked scoped schema")
            previous = conn.execute("""
                SELECT manifest_sha256, core_hash, public_hash, scoped_hash
                FROM easywind_scope.install_receipt
            """).fetchall()
            require(previous == [(MANIFEST_SHA256, ledger[-1][3], *state(conn))],
                    "scoped receipt mismatch")
            require_empty(conn)
            require(conn.execute("""
                SELECT NOT EXISTS (SELECT FROM easywind_scope.capability)
            """).fetchone()[0], "scoped capability already provisioned")
            applied = 0
        else:
            fresh_core(conn, ledger)
            require_empty(conn)
            for body in bodies:
                conn.execute(body)
            conn.execute("""
                CREATE TABLE easywind_scope.install_receipt (
                    manifest_sha256 text PRIMARY KEY,
                    core_hash text NOT NULL,
                    public_hash text NOT NULL,
                    scoped_hash text NOT NULL
                )
            """)
            conn.execute("""
                INSERT INTO easywind_scope.install_receipt VALUES (%s, %s, %s, %s)
            """, (MANIFEST_SHA256, ledger[-1][3], *state(conn)))
            applied = len(bodies)
    print(f"Applied {applied} of {len(bodies)} scoped installation files")


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 1, "no arguments accepted")
        scripts, core_plan = plan(), reviewed()
        with connect() as connection:
            install(connection, core_plan, scripts)
    except Refusal as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("Scoped installation failed. Stop release and investigate privately.")
