# PER-126 hosted checking profile

The existing SOPS loader accepts schema version 3 through the same package
and cold-start entry as the synthetic version 2 fixtures. The stage selects
the encrypted document. Its validated values govern runtime behavior.

The version 3 document keeps the existing `database.connectionUrl`,
`auth.ownerSubject`, `assets.faviconUrl`, and `features.forecastRead` fields.
Forecast is enabled for this profile. The `hostedProfile` object specifies:

- The private USD database `account`, a separate public `accountId`, a
  `displayLabel`, and canonical nonnegative `reserveCents` in string form.
- The DBA-issued `ledgerIncarnation` UUID for that account and database.
  See [ledger incarnation provisioning](per-136-ledger-incarnation.md).
- Inclusive date bounds for `register` and `edit`. Edit is contained within
  the register window. Forecast specifies `firstClose`, `lastDay`, and
  `maxDays` up to 366. Optional `statementImport` specifies its own inclusive
  bounds, `maxDays` up to 62, and a public `csvLabel`. The handler binds the
  private account when mapping CSV rows for staging.
- Explicit `editConnectionUrl`, `forecast.connectionUrl`, and optional
  `statementImport.connectionUrl`, with a common `databaseCa`. Each connection
  has its own login on the same PostgreSQL TLS endpoint and database.
- Canonical HTTPS `access.origin` and its exact `access.host`, a separate
  canonical HTTPS issuer, and an audience. An optional `access.issuerCa`
  supports the synthetic HTTPS endpoint. The existing bounded key source
  fetches only the issuer's pinned Access JWK path.

On PostgreSQL 18 the DBA provisions a scope row per login, currency and
capability. The adapter verifies the selected role and logging policy inside
the transaction before binding scope or request data. A transaction-local
expected scope restricts the existing scope lookup and RLS predicates to the
exact account, currency, capability and date range. A scope update can deny
the operation. It cannot redirect it to another account.

The register reader requires the scoped SELECT policy
`candidate_register_read` on `public.scheduled_entries` with
`easywind_scope.allows('register-read', account, effective)`, plus access to
the existing scheduled-entry reader. The other capabilities use the existing
schedule, forecast and statement SQL wrappers. The synthetic test shows the
explicit DBA setup for those roles. For the disposable PostgreSQL 18 release rehearsal, apply the
[optional scoped installer](../migrations/README.md#optional-scoped-capability-installation-on-disposable-postgresql-18)
after core 001–009 and before provisioning these logins or starting the
profile. Applying changes to an existing optional scope schema requires a
separately reviewed migration.

The API emits the version 1 public scope from PER-133, including the separate
register, edit, forecast and import limits. `GET /register-profile` returns
that projection. Register data, saved closes, edit receipts and statement
results carry `{scope, data}`. Ranged register state echoes
`range: {statement, end}`; unranged state contains no opening balance.
Writes verify the single `X-Register-Scope` precondition after signed
admission and before parsing the request body.

The packaged native HTTPS rehearsal exercises the scoped API. PER-127 owns
the browser integration with the version 1 signed templates. An approved
close comes from PostgreSQL, and first opening has its separate DBA-scoped
capability. The version 3 API currently exposes no first-opening action.

The composition baseline preserves the forecast PostgreSQL migrations and
Chromium job where #110 and #111 touched the same workflow. This child
provisions the scope registry and RLS explicitly in fixtures that previously
used the older SQL surface. The standalone loopback import test switches a
single disposable login's scope row between forecast and import to
preserve that rehearsal. The forecast browser checks the review flag without
expecting unmatched posting details removed by the scoped SQL wrapper. The
packaged path verifies separate TLS logins.
