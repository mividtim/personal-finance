# Provision a hosted ledger incarnation

A version 3 profile requires `hostedProfile.ledgerIncarnation`, a canonical
lowercase version 4 UUID. The DBA assigns one UUID to an existing USD
account in each independently writable logical database. All capability
logins serving that account use the same UUID. The UUID is an opaque,
browser-safe nonsecret. Authentication, TLS verification and database
privileges remain required.

After the core migrations and `db/optional/candidate-scope.sql`, the owner
of the scope function installs `db/optional/candidate-ledger-incarnation.sql`
once. It creates an empty private registry and replaces the existing
session lookup in place, preserving its grants and interface. Provision the
account and capability rows separately. The DBA runs the following with
the existing account ID supplied as the bound parameter.

```sql
INSERT INTO easywind_scope.ledger_binding (account, database_oid)
SELECT $1, oid FROM pg_catalog.pg_database WHERE datname = current_database()
RETURNING incarnation;
```

Copy the returned UUID into the encrypted profile. The adapter adds it to
the transaction-local expected role capability, account, currency and date
window. The session lookup and the existing restricted wrappers and RLS
predicates enforce the binding. An absent, stale or wrong UUID, a missing
row, or a locally mismatched catalog OID refuses the scoped database
operation before request data reaches a write. The previous five-field
scope gate also refuses the six-field expectation. The script gives
runtime roles no registry privileges and provisions neither accounts nor
balances. Version 2 synthetic databases continue to use the original
scope script. The separately granted first-opening capability still uses
its existing dedicated login, account and date gate.

## Clone, restore and restart

The UUID identifies the logical ledger incarnation. A clone or backup
can copy the UUID with its data. The stored catalog OID also refuses a
same-cluster template copy with a new OID. A physical copy or provider
branch can preserve both values, and OIDs can coincide across clusters.
PostgreSQL alone cannot prove which provider branch or physical database
received a connection. Connection settings, credentials and hashes of
database names cannot supply that proof.

Treat an independently writable copy as a new target. Keep its endpoint
isolated from the application and block inherited application credentials
before provisioning it. Use the provider console or control plane to
verify the intended project, branch or instance identifier, write endpoint
identifier and hostname, database name, and source branch or backup.
Confirm the endpoint is the intended writer and verify the mapping for any
pooled endpoint the application will actually use. If the mapping or the
source's writer status is unclear, leave access closed.

Use that verified target with DBA credentials over verified TLS. Compare
the copied binding with the source, then assign a fresh UUID and record
the new target's local database OID in the same DBA transaction. For a
clone that contains multiple bound accounts, reprovision each account to
be served independently. Review or remove copied capability assignments
and provision the clone's own least-privilege credentials and encrypted
configuration. Verify that source credentials cannot connect to the
clone, that the retired UUID is refused before writes, and that the fresh
UUID and exact authorized account succeed through the intended TLS
connection. Enable application access only after those checks pass.

A restart retains the UUID. For a recovery intended to continue the same
ledger, verify the replacement writer in the provider control plane and
fence the predecessor before enabling writes. Compare restored registry
data with the intentionally retained binding. If the local OID changed,
the DBA must explicitly update it on that verified recovery target while
retaining the intended UUID. Drain affected application sessions before
switching or reprovisioning targets.

This seam supplies the database comparison for PER-127. The existing
public projection and HTTP scope header do not yet carry the UUID, so a
stale browser request can still carry the same visible scope after a
configuration change. PER-127 owns the envelope comparison and browser
verification.
