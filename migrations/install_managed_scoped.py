"""One-time, offline scoped bootstrap for a reviewed PostgreSQL 18 core."""
import hashlib
import os
import re
import sys

import psycopg
from psycopg import sql
from pglast import ast, parse_sql, split
from pglast.enums import ObjectType, RoleSpecType

from install_scoped import DEFINERS, MANIFEST_SHA256, fresh_core, plan, require_empty, state
from run import HERE, ROLE, Refusal, require, reviewed

OPERATOR = "easywind_scoped_operator"
CORE_MANIFEST_SHA256 = "8fdba7aac54a49e4cdfcc59da1f133b8b5f545be55b87ecda8a775217ee7a1c6"
PREFIX = "MANAGED_SCOPED_"


def reviewed_inputs():
    core_manifest = HERE / "reviewed.sha256"
    require(not core_manifest.is_symlink()
            and hashlib.sha256(core_manifest.read_bytes()).hexdigest() == CORE_MANIFEST_SHA256,
            "managed core manifest mismatch")
    return reviewed(), plan()


def connect():
    env = os.environ
    host, port, database, user, password, ca, target = (
        env[PREFIX + key] for key in ("HOST", "PORT", "DATABASE", "USER", "PASSWORD", "CA", "EXPECTED_TARGET")
    )
    local = host == "127.0.0.1" and re.fullmatch(r"[1-9][0-9]{0,4}", port) and int(port) <= 65535
    direct = (port == "5432" and "-pooler" not in host
              and re.fullmatch(r"ep-[a-z0-9-]+\.(?:[a-z0-9-]+\.)+neon\.tech", host))
    require((local or direct) and re.fullmatch(r"[a-z][a-z0-9_]{0,62}", database)
            and user == OPERATOR and password and ca and target == f"{user}@{host}:{port}/{database}",
            "managed scoped target refused")
    for key in list(env):
        if key.startswith("PG"):
            del env[key]
    return psycopg.connect(
        host=host, port=port, dbname=database, user=user, password=password,
        sslmode="verify-full", sslrootcert=ca, gssencmode="disable",
        connect_timeout=10, autocommit=True, application_name="easywind_managed_scoped",
        options="-c search_path=public -c standard_conforming_strings=on "
                "-c statement_timeout=120000 -c client_encoding=UTF8")


def set_role(conn, role):
    conn.execute(sql.SQL("SET LOCAL ROLE {}").format(sql.Identifier(role)))


def check_authority(conn, provisioner, installed):
    roles = conn.execute("""
        SELECT rolname, rolcanlogin, rolinherit AND rolname <> %s, rolcreaterole, rolsuper,
               rolcreatedb, rolreplication, rolbypassrls
        FROM pg_roles WHERE rolname IN (%s, %s) ORDER BY rolname
    """, (ROLE, OPERATOR, ROLE)).fetchall()
    require(roles == [(OPERATOR, True, False, True, False, False, False, False),
                      (ROLE, True, False, False, False, False, False, False)],
            "managed scoped role refused")

    # The optional provisioner is a separate offline administrator of the
    # operator and core logins. Automatic creator grants are ADMIN only.
    if provisioner:
        require(conn.execute("""
            SELECT EXISTS (
                SELECT FROM pg_roles p WHERE p.rolname = %s AND p.rolcanlogin AND p.rolcreaterole
                  AND NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.roleid = p.oid)
            )
        """, (provisioner,)).fetchone()[0], "managed scoped provisioner refused")

    memberships = conn.execute("""
        SELECT parent.rolname, member.rolname, m.admin_option, m.inherit_option,
               m.set_option, CASE WHEN m.grantor = 10 THEN '' ELSE grantor.rolname END
        FROM pg_auth_members m
        JOIN pg_roles parent ON parent.oid = m.roleid
        JOIN pg_roles member ON member.oid = m.member
        JOIN pg_roles grantor ON grantor.oid = m.grantor
        WHERE parent.rolname IN (%s, %s) OR member.rolname IN (%s, %s)
           OR parent.rolname = ANY(%s) OR member.rolname = ANY(%s)
    """, (OPERATOR, ROLE, OPERATOR, ROLE, DEFINERS, DEFINERS)).fetchall()
    core_edges = [edge for edge in memberships if edge[:2] == (ROLE, OPERATOR)]
    core_edge = (ROLE, OPERATOR, False, False, True, provisioner)
    require(core_edges == [core_edge], "managed scoped core SET grant refused")
    expected = {core_edge}
    if provisioner:
        expected.update((role, provisioner, True, False, False, "") for role in (OPERATOR, ROLE))
    if installed:
        expected.update((definer, OPERATOR, True, False, False, "") for definer in DEFINERS)
    require(len(memberships) == len(expected) and set(memberships) == expected,
            "managed scoped membership refused")
    require(conn.execute("""
        SELECT NOT has_schema_privilege(%s, 'public', 'CREATE')
           AND NOT has_database_privilege(%s, current_database(), 'CREATE')
    """, (OPERATOR, OPERATOR)).fetchone()[0], "managed scoped operator has CREATE")


def core_history(conn, core):
    require(conn.execute("""
        SELECT EXISTS (
            SELECT FROM pg_class c CROSS JOIN pg_database d
            WHERE c.oid = to_regclass('public.schema_migrations') AND c.relkind = 'r'
              AND d.datname = current_database() AND c.relowner = d.datdba
              AND c.relowner = current_user::regrole
        ) AND EXISTS (
            SELECT FROM pg_namespace WHERE nspname = 'public'
              AND pg_has_role(nspowner, 'USAGE') AND has_schema_privilege(oid, 'CREATE')
        )
    """).fetchone()[0], "managed scoped core ownership or receipts refused")
    ledger = conn.execute("""
        SELECT version, filename, checksum, schema_hash FROM public.schema_migrations ORDER BY version
    """).fetchall()
    require(len(core) == 9 and [r[:3] for r in ledger] == [e[:3] for e in core],
            "complete reviewed core receipts required")
    return ledger


def apply_wrapper(conn, body, definer):
    # Only the role creation and the PUBLIC revoke need another executor.
    # The manifest pins every statement, including the wrapper and its ACL guards.
    statements = split(body)
    parsed = [parse_sql(statement)[0].stmt for statement in statements]
    creates = [i for i, node in enumerate(parsed) if isinstance(node, ast.CreateRoleStmt)]
    transfers = [i for i, node in enumerate(parsed) if isinstance(node, ast.AlterOwnerStmt)]
    require(len(creates) == len(transfers) == 1 and creates[0] < transfers[0] < len(parsed) - 1,
            "managed scoped wrapper boundaries refused")
    create, transfer = creates[0], transfers[0]
    owner, revoke = parsed[transfer:transfer + 2]
    require(parsed[create].role == definer and owner.newowner.rolename == definer
            and owner.objectType == ObjectType.OBJECT_FUNCTION
            and isinstance(revoke, ast.GrantStmt) and revoke.objtype == owner.objectType
            and not revoke.is_grant and not revoke.privileges and revoke.objects == (owner.object,)
            and len(revoke.grantees) == 1 and revoke.grantees[0].roletype == RoleSpecType.ROLESPEC_PUBLIC,
            "managed scoped wrapper ownership refused")

    role = sql.Identifier(definer)
    # Keep the role creation at its reviewed position, including the import's logging guard.
    for statement in statements[:create]:
        conn.execute(statement)
    conn.execute("SET LOCAL ROLE NONE")
    conn.execute(statements[create])
    conn.execute(sql.SQL("GRANT {} TO {} WITH ADMIN FALSE, INHERIT FALSE, SET TRUE")
                 .format(role, sql.Identifier(ROLE)))
    set_role(conn, ROLE)
    for statement in statements[create + 1:transfer]:
        conn.execute(statement)
    conn.execute(sql.SQL("GRANT CREATE ON SCHEMA public TO {}").format(role))
    conn.execute(statements[transfer])
    set_role(conn, definer)
    conn.execute(statements[transfer + 1])
    set_role(conn, ROLE)
    conn.execute(sql.SQL("REVOKE CREATE ON SCHEMA public FROM {}").format(role))
    for statement in statements[transfer + 2:]:
        conn.execute(statement)
    conn.execute("SET LOCAL ROLE NONE")
    conn.execute(sql.SQL("REVOKE {} FROM {}").format(role, sql.Identifier(ROLE)))
    set_role(conn, ROLE)


def check_definers(conn):
    require(conn.execute("""
        SELECT count(*) = 4 AND bool_and(NOT (
            rolcanlogin OR rolinherit OR rolcreaterole OR rolsuper OR rolcreatedb
            OR rolreplication OR rolbypassrls OR rolconfig IS NOT NULL
            OR has_schema_privilege(oid, 'public', 'CREATE')
            OR has_schema_privilege(oid, 'easywind_scope', 'CREATE')
            OR has_database_privilege(oid, current_database(), 'CREATE')
        )) FROM pg_roles WHERE rolname = ANY(%s)
    """, (DEFINERS,)).fetchone()[0], "managed scoped definer privileges refused")


def install(conn, core, bodies):
    session = conn.execute("""
        SELECT current_database(), session_user, current_user,
               current_setting('server_version_num')::int / 10000, ssl, pg_is_in_recovery()
        FROM pg_stat_ssl WHERE pid = pg_backend_pid()
    """).fetchone()
    require(session == (os.environ[PREFIX + "DATABASE"], OPERATOR, OPERATOR, 18, True, False),
            "managed scoped session refused")
    provisioner = os.environ.get(PREFIX + "OFFLINE_PROVISIONER", "")
    require(not provisioner or (re.fullmatch(r"[a-z][a-z0-9_]{0,62}", provisioner)
            and provisioner not in (OPERATOR, ROLE, *DEFINERS)), "managed scoped provisioner refused")

    with conn.transaction():
        conn.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
        conn.execute("SET LOCAL createrole_self_grant = ''")
        conn.execute("SELECT pg_advisory_xact_lock(113, 1)")
        scope = conn.execute("""
            SELECT n.nspowner = to_regrole(%s),
                   c.relkind = 'r' AND c.relowner = to_regrole(%s)
            FROM pg_namespace n LEFT JOIN pg_class c
              ON c.relnamespace = n.oid AND c.relname = 'managed_install_receipt'
            WHERE n.nspname = 'easywind_scope'
        """, (ROLE, ROLE)).fetchone()
        require(scope is None or scope == (True, True), "untracked managed scoped schema")
        check_authority(conn, provisioner, installed=scope is not None)
        set_role(conn, ROLE)
        ledger = core_history(conn, core)
        if scope is None:
            fresh_core(conn, ledger)
        # A forced policy could conceal rows from the non-superuser core owner.
        # Refuse even a latent FORCE flag before the baseline enables RLS.
        require(conn.execute("""
            SELECT NOT EXISTS (
                SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace
                  AND relforcerowsecurity
            )
        """).fetchone()[0], "managed scoped forced RLS refused")
        require_empty(conn)

        if scope is not None:
            previous = conn.execute("""
                SELECT manifest_sha256, core_hash, public_hash, scoped_hash
                FROM easywind_scope.managed_install_receipt
            """).fetchall()
            require(previous == [(MANIFEST_SHA256, ledger[-1][3], *state(conn))],
                    "managed scoped receipt mismatch")
            require(conn.execute("""
                SELECT NOT EXISTS (SELECT FROM easywind_scope.capability)
            """).fetchone()[0], "managed scoped capability already provisioned")
            check_definers(conn)
            applied = 0
        else:
            require(len(bodies) == 6, "managed scoped file order refused")
            for body in bodies[:2]:
                conn.execute(body)
            for body, definer in zip(bodies[2:], DEFINERS, strict=True):
                apply_wrapper(conn, body, definer)
            check_definers(conn)
            check_authority(conn, provisioner, installed=True)
            conn.execute("""
                CREATE TABLE easywind_scope.managed_install_receipt (
                    manifest_sha256 text PRIMARY KEY,
                    core_hash text NOT NULL,
                    public_hash text NOT NULL,
                    scoped_hash text NOT NULL
                )
            """)
            conn.execute("INSERT INTO easywind_scope.managed_install_receipt VALUES (%s, %s, %s, %s)",
                         (MANIFEST_SHA256, ledger[-1][3], *state(conn)))
            applied = len(bodies)
    print(f"Applied {applied} of {len(bodies)} managed scoped installation files")


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 1, "no arguments accepted")
        core_plan, scripts = reviewed_inputs()
        with connect() as connection:
            install(connection, core_plan, scripts)
    except Refusal as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("Managed scoped installation failed. Stop release and investigate privately.")
