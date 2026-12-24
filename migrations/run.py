"""Apply only the repository's reviewed PostgreSQL 18 release sequence."""
import hashlib
import os
from pathlib import Path
import re
import sys

import psycopg
from pglast import ast, parse_sql

HERE = Path(__file__).resolve().parent
DB = HERE.parent / "db"
ROLE = "finance_migrator"


class Refusal(Exception):
    """Messages must be constants safe for CI."""


def require(condition, message):
    if not condition:
        raise Refusal(message)


def reviewed():
    entries = []
    lines = (HERE / "reviewed.sha256").read_text().splitlines()
    for version, line in enumerate(lines, 1):
        checksum, name = line.split()
        require(re.fullmatch(fr"{version:03d}(?:-[a-z0-9-]+)?\.sql", name),
                "invalid release order")
        path = DB / name
        require(not path.is_symlink(), "unexpected migration link")
        raw = path.read_bytes()
        require(hashlib.sha256(raw).hexdigest() == checksum, "source checksum mismatch")
        sql = raw.decode("utf8")
        # Parse the body independently. END inside PL/pgSQL is not a commit.
        require(sql.startswith("BEGIN;\n") and sql.endswith("\nCOMMIT;\n"),
                "unsupported transaction wrapper")
        body = sql[len("BEGIN;"):-len("COMMIT;\n")]
        statements = parse_sql(body)
        require(statements and not any(isinstance(s.stmt, ast.TransactionStmt)
                                       for s in statements), "unsafe transaction boundary")
        entries.append((version, name, checksum, body))
    require(entries and sorted(p.name for p in DB.glob("*.sql")) ==
            [e[1] for e in entries], "unreviewed release contents")
    return entries


def connect():
    env = os.environ
    host, port, database, password = (env["MIGRATION_" + key] for key in
                                      ("HOST", "PORT", "DATABASE", "PASSWORD"))
    local = host == "127.0.0.1" and re.fullmatch("[1-9][0-9]{0,4}", port)
    direct = (port == "5432" and re.fullmatch(
        r"ep-[a-z0-9-]+\.(?:[a-z0-9-]+\.)+neon\.tech", host)
        and "-pooler" not in host)
    require((local or direct) and password and re.fullmatch("[a-z][a-z0-9_]{0,62}", database)
            and env["MIGRATION_EXPECTED_TARGET"] == f"{ROLE}@{host}:{port}/{database}",
            "target refused")
    # Prevent libpq defaults such as PGSERVICE, PGOPTIONS and PGHOSTADDR
    # from silently redirecting the session or changing SQL interpretation.
    for key in list(env):
        if key.startswith("PG"):
            del env[key]
    return psycopg.connect(
        host=host, port=port, dbname=database, user=ROLE, password=password,
        sslmode="verify-full", sslrootcert=env["MIGRATION_CA"], gssencmode="disable",
        connect_timeout=10, autocommit=True, application_name="finance_migrations",
        options="-c search_path=public -c standard_conforming_strings=on "
                "-c statement_timeout=120000 -c client_encoding=UTF8")


def fingerprint(conn):
    # Stable definitions, excluding contents, runtime statistics and physical IDs.
    return conn.execute((HERE / "fingerprint.sql").read_text()).fetchone()[0]


def run(conn, entries):
    target = conn.execute("""
        SELECT current_database(), session_user, current_user, rolsuper,
               rolcreatedb, rolcreaterole, rolreplication, rolbypassrls,
               current_setting('server_version_num')::int / 10000,
               ssl, pg_is_in_recovery()
        FROM pg_roles CROSS JOIN pg_stat_ssl
        WHERE rolname = current_user AND pid = pg_backend_pid()
    """).fetchone()
    require(target == (os.environ["MIGRATION_DATABASE"], ROLE, ROLE, False,
                       False, False, False, False, 18, True, False), "session refused")
    # Dedicated non-pooled session. Closing it releases the lock even on failure.
    conn.execute("SELECT pg_advisory_lock(113, 1)")
    exists = conn.execute("SELECT to_regclass('public.schema_migrations')").fetchone()[0]
    if exists:
        rows = conn.execute("""
            SELECT version, filename, checksum, schema_hash
            FROM public.schema_migrations ORDER BY version
        """).fetchall()
        require(rows and [row[:3] for row in rows] ==
                [entry[:3] for entry in entries[:len(rows)]], "invalid migration history")
        require(rows[-1][3] == fingerprint(conn), "schema drift")
    else:
        require(conn.execute("""
            SELECT NOT EXISTS (
                SELECT FROM pg_depend WHERE refclassid = 'pg_namespace'::regclass
                AND refobjid = 'public'::regnamespace
            )
        """).fetchone()[0], "untracked schema requires separate baseline review")
        rows = []

    for version, name, checksum, body in entries[len(rows):]:
        # Reproduce the reviewed outer BEGIN/COMMIT once per file, with the
        # history insert inside. Any exception rolls back before disconnect.
        with conn.transaction():
            if version == 1:
                conn.execute("""
                    CREATE TABLE public.schema_migrations (
                        version integer PRIMARY KEY,
                        filename text UNIQUE NOT NULL,
                        checksum text NOT NULL,
                        schema_hash text NOT NULL,
                        applied_at timestamptz NOT NULL DEFAULT now()
                    )
                """)
            conn.execute(body)
            inserted = conn.execute("""
                INSERT INTO public.schema_migrations(version, filename, checksum, schema_hash)
                VALUES (%s, %s, %s, %s)
            """, (version, name, checksum, fingerprint(conn)))
            require(inserted.rowcount == 1, "migration receipt missing")
    print(f"Applied {len(entries) - len(rows)} of {len(entries)} migrations")


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 1, "no arguments accepted")
        plan = reviewed()
        with connect() as session:
            run(session, plan)
    except Refusal as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("Migration failed. Stop release and investigate privately.")
