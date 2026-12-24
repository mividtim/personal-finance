# Ordered PostgreSQL 18 migrations

Git owns the release sequence. Build an immutable artifact, pass tests for the
same commit, run this command in a protected migration job, then deploy that
artifact only on success. Keep Vercel automatic builds off. The included
workflow exercises disposable databases only. It has no deployment step.

## Synthetic verification

From the repository root with Python 3.12 in a clean virtual environment,
Docker and OpenSSL available, run

```sh
python -m pip install --only-binary=:all: -r migrations/requirements.txt
bash tests/migration-runner.sh
```

This creates an isolated loopback TLS service with temporary keys and random
passwords. It exercises competing clients, a manually applied legacy schema,
failed statements and failed ledger writes. Modified fixtures live in a
temporary copy only.

## Future release job

Use a clean reviewed checkout and the same pinned dependencies. Execute
`python migrations/run.py` without arguments. Supply these environment values
only to the migration process.

| Variable | Required value |
| --- | --- |
| MIGRATION_HOST | Direct Neon endpoint DNS name under neon.tech. Only 127.0.0.1 is accepted for local tests. |
| MIGRATION_PORT | 5432 on Neon, assigned TCP port in the disposable test |
| MIGRATION_DATABASE | Exact lowercase database identifier |
| MIGRATION_EXPECTED_TARGET | Independently protected literal `finance_migrator@host:port/database`. Never derive it from the connection inputs in a release. |
| MIGRATION_CA | Trusted CA bundle path for verify-full |
| MIGRATION_PASSWORD | Masked job secret for finance_migrator |

Use a dedicated database with an initially empty public schema. The owner of
migration objects must be the dedicated login finance_migrator with CREATE
and USAGE on public, no administrative privileges or inherited privileged
memberships. Keep runtime users separate with no schema creation, object
ownership or ledger write rights. Restrict DDL to this runner. Provisioning
roles, grants, secrets and endpoints is separate work. Disable shell tracing
and SQL/parameter logging. Never put credentials in argv or logs.

## Review and recovery

The append-only manifest pins exact bytes in contiguous numeric order.
Review every addition as trusted SQL, including procedural bodies and effects
on the lock and history. Keep each file inside one plain BEGIN/COMMIT wrapper.
The runner parses the interior for transaction commands and executes that
interior and its receipt in one transaction. Never add nontransactional work,
test data or optional grants/provisioning to the release sequence. Unexpected
top-level db SQL blocks release until explicitly resolved. Only the nine
reviewed core files (001–009) are currently listed. Files under
`db/optional/` are outside discovery and never applied. Adding files there
does not change core history. Separately provisioning capabilities that alter
public definitions can still trigger the drift guard and requires its own
compatibility review.

One direct connection holds a session advisory lock across history validation
and every file. History must match a complete prefix. With no ledger, any
existing public objects require separate review, even if legacy SQL looks
repeatable. Preserve a backup, recover exact application evidence and compare
against a clean replay before designing a separately reviewed adoption.
There is no automatic stamp or force mode.

The latest receipt fingerprints public relations, columns, constraints,
indexes, views, triggers, routines and type identities. This detects structural
drift within that scope. It does not attest to data, ACLs, other schemas or a
compromised owner. Investigate differences and server deparser changes before
retrying. Never edit applied files or rewrite receipts to clear a failure.

A failed file rolls back with its receipt. Earlier files stay committed.
On disconnect near commit, recheck history under the lock before proceeding.
Stop deployment on any error. Keep the old app compatible with every committed
prefix. Expand first with additive nullable fields or compatible defaults,
deploy compatible readers/writers, backfill separately, and contract only
after retiring old versions and their rollback window. Roll back app code
only while compatible. Repair schema forward with reviewed SQL or use a
separately rehearsed restore when data recovery is necessary.

## Optional scoped capability installation on disposable PostgreSQL 18

The core apply remains `python migrations/run.py` with versions 001–009.
After that succeeds and before any account provisioning or scoped startup,
`python migrations/install_scoped.py` applies the optional prerequisite.
Only use a fresh, dedicated disposable cluster. Reproduce the full sequence
with `bash tests/scoped-install.sh` using the same Python dependencies above.

This command accepts a direct 127.0.0.1 TCP connection with verify-full TLS.
Provide `SCOPED_PORT`, `SCOPED_DATABASE` (prefixed by
`easywind_capability_`), `SCOPED_USER`, `SCOPED_PASSWORD`, `SCOPED_CA`, and
an independently specified `SCOPED_EXPECTED_TARGET` of the form
`user@127.0.0.1:port/database`. Use a dedicated database with no application
clients or other DDL writers during install. The fixture uses PostgreSQL
18.6, an ephemeral TLS certificate and independent generated passwords.
The command checks the authenticated session, PostgreSQL major version,
TLS, and primary status.

The initial database owner and owner of the core objects is
`finance_migrator`, the restricted core login. The optional installer is
a separate PostgreSQL superuser session. It must be able to alter core tables
and ACLs, create roles, and transfer wrapper ownership to four dedicated
NOLOGIN definers without making them members of a login or granting them
CREATE on the public schema. The import ACL assertion checks the owner of
`public.accounts` as the expected owner of the existing native import and
approval functions. Those functions stay with their core owner when the DBA
installs the optional wrapper.

The managed Neon role `neon_superuser` lacks true PostgreSQL superuser
status and lacks arbitrary ownership transfer by default. This installer
requires `rolsuper` and has a loopback-only target contract. A live
managed installation needs a separately reviewed privilege design and
provider-specific verification.
See [Neon Postgres compatibility](https://neon.com/docs/reference/compatibility)
and [ownership transfer in Neon](https://neon.com/docs/import/migrate-from-postgres#database-object-ownership-considerations).

The ordered, checksum-pinned `scoped.sha256` list installs the private public
schema ACLs and seven RLS switches, then the scope registry, schedule editor,
forecast reader, statement importer and first-opening wrapper. The installer
pins the manifest itself, verifies exact file bytes, and ignores files outside
the list. The read-side policy uses an operator-provisioned register-read login
and is deferred with the other runtime grants. Each of register read, edit,
forecast, import and opening requires its own restricted login, matching
`easywind_scope.capability` row and explicit grants or policy as applicable.
The installer creates no runtime logins, account-specific grants, capability
rows, accounts or checkpoints. First opening remains PER-128.

The core advisory lock serializes both runners. The entire optional sequence
and private receipt commit in one transaction. A repeat before provisioning
checks the manifest, core ledger anchor, structural and access-control
fingerprints, and empty data, then leaves the receipt tuple untouched. An
untracked scoped schema, existing definer roles, unexpected ACLs, policies,
active event triggers, populated core tables or mismatched receipt requires
investigation. The receipt fingerprints the local catalog and is intended
for that concrete pre-provisioning database. It does not attest to a privileged
owner or a restore. Do not edit a receipt to clear an error. A failed install
rolls back the optional batch and leaves the original core ledger intact.

Installing optional RLS and wrappers deliberately changes public definitions.
The unmodified core-only runner thereafter refuses that database as schema
drift. A future core migration on an already scoped database needs a reviewed
compatibility plan. Finish the core-only sequence before invoking this command.

## Offline managed PostgreSQL 18 bootstrap

`python migrations/install_managed_scoped.py` is a separate, one-time bootstrap
for an empty, dedicated database with verified core 001–009. Keep the operator
credential offline and run the command from an independently reviewed immutable
checkout during a maintenance window with app connections, provisioning and
other DDL writers stopped. The command accepts verify-full TLS on a direct
Neon DNS endpoint at port 5432 or loopback TCP for the disposable rehearsal.
It verifies the authenticated PostgreSQL 18 primary session.

| Variable | Required value |
| --- | --- |
| MANAGED_SCOPED_HOST | Direct `ep-…neon.tech` DNS hostname or `127.0.0.1` for the fixture |
| MANAGED_SCOPED_PORT | 5432 on Neon or the fixture port |
| MANAGED_SCOPED_DATABASE | Exact lowercase database identifier |
| MANAGED_SCOPED_USER | `easywind_scoped_operator` |
| MANAGED_SCOPED_EXPECTED_TARGET | Independently protected literal `easywind_scoped_operator@host:port/database` |
| MANAGED_SCOPED_CA | Trusted CA bundle for verify-full |
| MANAGED_SCOPED_PASSWORD | Offline operator secret, supplied only to the process |
| MANAGED_SCOPED_OFFLINE_PROVISIONER | If a non-superuser created the core and operator logins, specify that exact separate offline CREATEROLE login. Otherwise omit this value. |

The existing `finance_migrator` login owns the database, core objects and can
administer the `public` schema. It has no membership in an administrative role.
The dedicated operator has `LOGIN NOINHERIT CREATEROLE` and no superuser,
CREATEDB, REPLICATION or BYPASSRLS attribute. Its preexisting grant of
`finance_migrator` has SET true, INHERIT false and ADMIN false. The issuer is
the designated offline provisioner when configured, or PostgreSQL's
bootstrap role otherwise. The designated provisioner holds exactly the
bootstrap-granted ADMIN-only memberships in both logins. Those memberships
give no direct SET or inherited owner privileges. ADMIN can issue new grants,
so keep the provisioner and operator credentials offline. The bootstrap
validates memberships in both directions for the core owner and operator
before initial application and before a repeat. Runtime and other release
logins have no membership in the core owner.

The bootstrap pins both manifests and executes the six reviewed optional SQL
files in order inside the core advisory lock and one transaction. The core
owner performs the ACL, schema and RLS changes. The offline operator executes
the four `CREATE ROLE` statements. Each definer temporarily receives CREATE
on `public` and the core owner temporarily receives SET-only membership for
the reviewed ownership transfer. The new owner revokes PUBLIC execution.
The transaction revokes both temporary grants before commit. The four
NOLOGIN definers retain their reviewed object and column grants. PostgreSQL
18 automatically grants each definer back to its creator with ADMIN true,
SET false and INHERIT false. That grant belongs to PostgreSQL's bootstrap
role. The bootstrap verifies those are the only definer memberships. The
offline operator can issue another grant by virtue of ADMIN, so access to that
credential is privileged even though an immediate `SET ROLE` fails.

The private `easywind_scope.managed_install_receipt`, owned by `finance_migrator`,
records the pinned optional manifest, original core fingerprint and final
public and scoped catalog fingerprints. A same-input repeat before
provisioning verifies the receipt and exits without writing it. Existing
roles, untracked schema, forced RLS, unexpected memberships or ACLs, nonempty
core tables or mismatched receipts require investigation. The core ledger and its drift
guard retain their existing contract. Runtime provisioning and the first
opening are separate. PER-138 covers repeat releases after provisioning.

Run `bash tests/managed-scoped-install.sh` with the dependencies above to
reproduce the PostgreSQL 18.6 disposable rehearsal. The fixture uses
superuser access to set up the cluster and to inspect or inject hostile state.
The core migration and managed bootstrap use their actual non-superuser
logins over verified TLS. The runtime checks use synthetic rows and logins.

### Provider preflight

Verify this precise role graph and ownership in a separately authorized
disposable provider environment before considering use. Confirm that SQL
provisioning can supply an isolated operator and restricted core owner, that
the core owner can administer `public` and alter the existing routines, and
that the provider permits the exact temporary role membership, schema grant,
owner transfer and matching revocations. Check that the automatic memberships
have the expected options and the bootstrap grantor (OID 10 in PostgreSQL 18).
Separately verify that the provider can supply the exact inbound and outbound
core-owner membership graph and the expected issuer of the operator's SET grant.
Check for provider ACLs, default ACLs and event
triggers that cause the bootstrap to refuse. Confirm direct endpoint TLS and
the separate caller-side logging preflight for write wrappers.

Neon Console and API roles can inherit `neon_superuser`, a managed role whose
permissions and ownership behavior differ from a PostgreSQL superuser. Use
the documented provider permissions to evaluate the proposed role shape.
The evidence here is PostgreSQL 18.6 on a disposable cluster. Live Neon
compatibility and the provider-specific preflight remain unverified.
See [Neon roles and permissions](https://neon.com/docs/manage/roles#the-neon_superuser-role),
[Neon import ownership](https://neon.com/docs/import/migrate-from-postgres#database-object-ownership-considerations),
[PostgreSQL 18 ALTER FUNCTION](https://www.postgresql.org/docs/18/sql-alterfunction.html),
and [PostgreSQL 18 role attributes](https://www.postgresql.org/docs/18/role-attributes.html).

## Post-provision managed release verification

Use this contract for the single-ledger version 3 hosted profile with all five
capabilities. It is pinned to the reviewed PostgreSQL 18.6 catalog and the
following order. Run the write steps only during initial provisioning on an
isolated database. Keep the operator credential offline and use the managed
bootstrap target and TLS settings above.

1. Apply core 001–009 with `python migrations/run.py`. Record the original
   core receipt digest from `CORE_RECEIPTS_SQL` in
   [managed_release.py](managed_release.py) while the core is pristine. Store it
   as the independently protected `MANAGED_RELEASE_CORE_RECEIPTS_HASH` for
   this target. It covers every core receipt field, including application
   timestamps. The release also pins each version's structural checksum from
   a reviewed clean replay.
2. Apply the six files in `scoped.sha256` with
   `python migrations/install_managed_scoped.py`. Record the original single
   `scoped_hash` from `easywind_scope.managed_install_receipt` before any
   binding or grants. Store it as the independently protected
   `MANAGED_RELEASE_BOOTSTRAP_HASH` for this target. The bootstrap's hash
   includes local catalog OIDs. The release verifies all four receipt fields,
   using the original scoped value and the source-pinned core and public
   fingerprints.
3. Run `python migrations/managed_release.py bind` with those two expected
   values. The offline operator assumes the core owner through the existing SET
   grant. The command checks the original receipt and pristine scoped catalog,
   then installs the exact reviewed `candidate-ledger-incarnation.sql` pinned
   in `managed-release.sha256`. It creates the empty binding table and replaces
   the scope lookup. A second bind is refused.
4. Provision the one ledger, its UUID and the five dedicated limited logins
   using the grants and policy exercised in
   [the release rehearsal](../tests/managed-release.py). The core owner sets
   the database and schema grants, register RLS policy and authorization rows.
   The offline operator uses the existing ADMIN grants to temporarily assume
   each wrapper definer to grant EXECUTE to its one caller. It revokes each
   temporary SET grant before commit.
5. Set `MANAGED_RELEASE_SCOPE_FILE` to a protected, independently approved
   JSON document with the approved database account, opaque incarnation UUID
   and the exact inclusive USD capability windows used by the hosted profile
   and separate opening login. Keep the file outside the checkout and logs.
   The shape below uses fictional values.

   ```json
   {
     "account": "fictional-ledger",
     "incarnation": "2adce8d9-8d61-49ac-9df1-225ec6176f61",
     "windows": {
       "register-read": ["2061-01-02", "2061-01-31"],
       "schedule": ["2061-01-02", "2061-01-31"],
       "forecast": ["2061-01-01", "2061-02-28"],
       "import": ["2061-01-02", "2061-01-31"],
       "opening": ["2061-01-01", "2061-01-01"]
     }
   }
   ```

| Capability | Required isolated login |
| --- | --- |
| Register read | `easywind_register_reader` |
| Schedule edit | `easywind_schedule_editor` |
| Forecast | `easywind_forecast_runtime` |
| Statement import | `easywind_statement_runtime` |
| First opening | `easywind_opening_runtime` |

The login scaffolding uses NOINHERIT and no inbound or outbound memberships
for the runtime logins. It must preserve the core owner and offline operator
graph from the managed bootstrap. The catalog includes the exact effective
database, schema, table, column, type and routine ACL entries and their
grantors. The fixture revokes PUBLIC access to the database and grants only
CONNECT to the operator and five runtime logins. The four hosted logins
directly invoke the reviewed scope gate. The separately scoped opening login
invokes only its public wrapper. Its first-opening ceremony remains PER-128.

### Repeat release

Run `python migrations/managed_release.py verify` with the same independently
protected receipt digests, target and scope document. Use a maintenance window
without concurrent provisioning or catalog writers. The verifier takes the
core advisory lock before its read-only repeatable-read snapshot. It checks
the server and TLS session, role graph, catalog and ACL attestations, both
original receipts, and the logging defaults the hosted runtime requires. It
compares the exact capability rows and ledger binding with the approved inputs.
The binding's database OID must also match the current
database. The structural and ACL hashes cover catalog metadata only. The
separate capability checks read only scoped authorization metadata. Business
rows may exist and change between releases.

The verifier reports success as a database no-op. The core-only runner still
refuses the managed schema as drift and the bootstrap still requires a
pristine database. For a failure, compare where the target diverged from the
reviewed source and the original provisioning evidence. The receipt digests
are captured during the original install. A repeat release has no option to
accept the current catalog or regenerate receipts. A future schema change
requires an explicit reviewed append and a compatibility plan for each
supported installed state.

Rehearse with `bash tests/managed-release.sh /path/to/pinned-tools` after
installing the Python dependencies, running `npm ci --ignore-scripts`, setting
up Chromium, and installing SOPS and age with
`bash tests/install-release-config-tools.sh /path/to/pinned-tools`. Set
`HOSTED_TEST_CHROMIUM` to use an installed Chromium executable. The disposable
fixture opens the ledger through its scoped wrapper, then exercises signed
HTTPS Chromium against the packaged version 3 runtime and the database
installed above. It checks repeated verification against unchanged business
rows, receipt tuples and grants, and exercises drift refusals.

The hosted Actions job runs the same rehearsal on the exact draft PR head and
checks the fixed composition before starting. It pins Node 24.22.3 and
Playwright 1.60.0 Chromium 148.0.7778.96. The rehearsal uses isolated synthetic
fixture credentials generated during the run.

Managed Neon PostgreSQL 18.7 requires a separate reviewed version, catalog,
ACL and writer-endpoint preflight, including the bootstrap's provider checks
and exact runtime login isolation. Provider preflight remains unverified.
The release attestation and hosted evidence cover disposable PostgreSQL 18.6.
