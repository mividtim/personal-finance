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
