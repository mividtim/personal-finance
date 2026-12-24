"""Install the reviewed binding once, or verify a provisioned managed release."""
from datetime import date
import hashlib
import json
import os
from pathlib import Path
import re
import sys

from pglast import ast, parse_sql

from install_managed_scoped import (
    DEFINERS, MANIFEST_SHA256, OPERATOR, PREFIX, check_authority, check_definers,
    connect, core_history, reviewed_inputs, set_role,
)
from install_scoped import require_empty, state
from run import HERE, ROLE, Refusal, require

RUNTIME = {
    "register-read": "easywind_register_reader",
    "schedule": "easywind_schedule_editor",
    "forecast": "easywind_forecast_runtime",
    "import": "easywind_statement_runtime",
    "opening": "easywind_opening_runtime",
}
CORE_RECEIPTS_SQL = """
    SELECT encode(sha256(convert_to(jsonb_agg(to_jsonb(r) ORDER BY version)::text, 'UTF8')), 'hex')
    FROM (
        SELECT version, filename, checksum, schema_hash, extract(epoch FROM applied_at) AS applied_epoch
        FROM public.schema_migrations
    ) r
"""
HEX = re.compile(r"[0-9a-f]{64}")
NAME = re.compile(r"[a-z][a-z0-9_]{0,62}")
UUID4 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")


def binding_sql():
    manifest = HERE / "managed-release.sha256"
    digest, name = manifest.read_text().split()
    require(not manifest.is_symlink() and name == "../db/optional/candidate-ledger-incarnation.sql"
            and digest == "60637ce1e98e4e963ecaa8d1a1e14ace60585c89d23244487ac2ad7ff778b0d3",
            "managed release binding manifest mismatch")
    path = HERE.parent / "db/optional/candidate-ledger-incarnation.sql"
    require(path.is_file() and path.resolve() == path, "managed release binding SQL missing or linked")
    raw = path.read_bytes()
    require(hashlib.sha256(raw).hexdigest() == digest, "managed release binding checksum mismatch")
    source = raw.decode()
    start = source.index("\nBEGIN;\n")
    require(source.endswith("\nCOMMIT;\n"), "managed release binding transaction refused")
    body = source[start + len("\nBEGIN;\n"):-len("\nCOMMIT;\n")]
    require(not any(isinstance(s.stmt, ast.TransactionStmt) for s in parse_sql(body)),
            "managed release binding transaction refused")
    return body


def approved_scope():
    doc = json.loads(Path(os.environ["MANAGED_RELEASE_SCOPE_FILE"]).read_text())
    require(isinstance(doc, dict) and set(doc) == {"account", "incarnation", "windows"},
            "managed release scope input refused")
    account, incarnation, windows = (doc[k] for k in ("account", "incarnation", "windows"))
    require(isinstance(account, str) and 1 <= len(account) <= 512 and bool(account.strip())
            and isinstance(incarnation, str) and UUID4.fullmatch(incarnation)
            and isinstance(windows, dict) and set(windows) == RUNTIME.keys(),
            "managed release scope input refused")
    rows = set()
    for capability, login in RUNTIME.items():
        bounds = windows[capability]
        require(isinstance(bounds, list) and len(bounds) == 2 and all(
            isinstance(bound, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", bound) for bound in bounds
        ), "managed release scope input refused")
        try:
            first, last = map(date.fromisoformat, bounds)
        except ValueError:
            raise Refusal("managed release scope input refused") from None
        rows.add((login, capability, account, "USD", first, last))
    return account, incarnation, rows


def check_roles(conn, provisioner, provisioned):
    check_authority(conn, provisioner, installed=True)
    check_definers(conn)
    roles = [ROLE, OPERATOR, *DEFINERS, *RUNTIME.values()]
    if provisioner:
        roles.append(provisioner)
        require(conn.execute("""
            SELECT rolcanlogin AND rolcreaterole AND NOT (rolsuper OR rolinherit OR rolcreatedb
                OR rolreplication OR rolbypassrls)
                AND NOT EXISTS (
                    SELECT FROM pg_auth_members m JOIN pg_roles parent ON parent.oid = m.roleid
                    WHERE m.member = p.oid AND parent.rolname NOT IN ('finance_migrator', 'easywind_scoped_operator')
                )
            FROM pg_roles p WHERE rolname = %s
        """, (provisioner,)).fetchone() == (True,), "managed release provisioner role drift")
    require(conn.execute("""
        SELECT NOT EXISTS (
            SELECT FROM pg_roles WHERE rolname = ANY(%s) AND (
                rolconfig IS NOT NULL OR rolconnlimit <> -1 OR rolvaliduntil IS NOT NULL
                OR (rolname = 'finance_migrator' AND NOT rolinherit)
            )
            UNION ALL
            SELECT FROM pg_db_role_setting s
            WHERE s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
               OR s.setrole IN (SELECT oid FROM pg_roles WHERE rolname = ANY(%s))
            UNION ALL
            SELECT FROM pg_default_acl
        )
    """, (roles, roles)).fetchone()[0], "managed release role settings or default ACL drift")
    expected = (len(RUNTIME), True) if provisioned else (0, None)
    require(conn.execute("""
        SELECT count(*), bool_and(rolcanlogin AND NOT (rolsuper OR rolinherit OR rolcreaterole
            OR rolcreatedb OR rolreplication OR rolbypassrls)
            AND NOT EXISTS (SELECT FROM pg_auth_members WHERE r.oid IN (roleid, member)))
        FROM pg_roles r WHERE rolname = ANY(%s)
    """, (list(RUNTIME.values()),)).fetchone() == expected, "managed release runtime role drift")


def check_receipts(conn, core, expected, core_receipts_hash, bootstrap_hash):
    ledger = core_history(conn, core)
    require([row[3] for row in ledger] == expected["core"]
            and conn.execute(CORE_RECEIPTS_SQL).fetchone() == (core_receipts_hash,),
            "managed release core receipt drift")
    receipt = conn.execute("""
        SELECT manifest_sha256, core_hash, public_hash, scoped_hash
        FROM easywind_scope.managed_install_receipt
    """).fetchall()
    require(receipt == [(MANIFEST_SHA256, expected["core"][-1], expected["public"], bootstrap_hash)],
            "managed release scoped receipt drift")


def check_metadata(conn, scope):
    account, incarnation, rows = scope
    require(conn.execute("""
        SELECT account, currency, incarnation::text,
            database_oid = (SELECT oid FROM pg_database WHERE datname = current_database())
        FROM easywind_scope.ledger_binding
    """).fetchall() == [(account, "USD", incarnation, True)], "managed release ledger binding drift")
    actual = conn.execute("""
        SELECT login_role::text, capability, account, currency, first_day, last_day
        FROM easywind_scope.capability
    """).fetchall()
    require(len(actual) == len(rows) and set(actual) == rows, "managed release capability metadata drift")


def release(conn, mode, core, body, expected, core_receipts_hash, bootstrap_hash, scope):
    provisioner = os.environ.get(PREFIX + "OFFLINE_PROVISIONER", "")
    require(not provisioner or (NAME.fullmatch(provisioner)
            and provisioner not in (ROLE, OPERATOR, *DEFINERS, *RUNTIME.values())),
            "managed release provisioner refused")
    # Acquire the shared lock before opening the repeatable-read snapshot.
    # The dedicated connection releases the lock on exit, including refusal.
    conn.execute("SELECT pg_catalog.pg_advisory_lock(113, 1)")
    with conn.transaction():
        if mode == "verify":
            conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        session = conn.execute("""
            SELECT current_database(), session_user, current_user,
                current_setting('server_version_num')::int, ssl, pg_is_in_recovery()
            FROM pg_stat_ssl WHERE pid = pg_backend_pid()
        """).fetchone()
        require(session == (os.environ[PREFIX + "DATABASE"], OPERATOR, OPERATOR,
                            expected["server"], True, False), "managed release session refused")
        check_roles(conn, provisioner, provisioned=mode == "verify")
        set_role(conn, ROLE)
        if mode == "bind":
            require(conn.execute("SELECT NOT EXISTS (SELECT FROM pg_event_trigger)").fetchone()[0],
                    "managed release event trigger drift")
            require(state(conn) == (expected["public"], bootstrap_hash),
                    "managed release pristine bootstrap drift")
            check_receipts(conn, core, expected, core_receipts_hash, bootstrap_hash)
            require(conn.execute("SELECT NOT EXISTS (SELECT FROM easywind_scope.capability)").fetchone()[0],
                    "managed release pristine capability required")
            require_empty(conn)
            conn.execute(body)
        else:
            conn.execute("SET LOCAL search_path = pg_catalog")
            structure, acl = conn.execute((HERE / "managed-release-catalog.sql").read_text()).fetchone()
            require(structure == expected["structure"], "managed release catalog drift")
            require(acl == expected["acl"], "managed release ACL drift")
            check_receipts(conn, core, expected, core_receipts_hash, bootstrap_hash)
            require(conn.execute("""
                SELECT easywind_scope.safe_write_logging() AND current_setting('log_min_messages') = 'error'
            """).fetchone() == (True,), "managed release logging preflight refused")
            check_metadata(conn, scope)


def main():
    require(len(sys.argv) == 2 and sys.argv[1] in ("bind", "verify"), "expected bind or verify")
    mode = sys.argv[1]
    body = binding_sql()
    core, _ = reviewed_inputs()
    expected = json.loads((HERE / "managed-release-expected.json").read_text())
    core_receipts_hash = os.environ.get("MANAGED_RELEASE_CORE_RECEIPTS_HASH", "")
    bootstrap_hash = os.environ.get("MANAGED_RELEASE_BOOTSTRAP_HASH", "")
    require(HEX.fullmatch(core_receipts_hash) and HEX.fullmatch(bootstrap_hash),
            "managed release receipt input refused")
    scope = approved_scope() if mode == "verify" else None
    with connect() as conn:
        release(conn, mode, core, body, expected, core_receipts_hash, bootstrap_hash, scope)
    print("Installed reviewed ledger binding" if mode == "bind"
          else "Verified provisioned managed release (read-only)")


if __name__ == "__main__":
    try:
        main()
    except Refusal as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("Managed release check failed. Stop release and investigate privately.")
