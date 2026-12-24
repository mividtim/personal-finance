# Fictional register PostgreSQL adapter

Use `createRegisterPostgres()` from `src/server/register-postgres.mjs` in
server-side Node code. A future handler should create one adapter per warm
instance and call `readRegister(statement?)` or `editScheduledEntry(input)`
after verifying the owner and authorizing the request. Read returns
`{entries, closes, checks}`. Edit takes `{id, date, position, description, delta}`
and resolves after commit. Cents and positions use decimal strings. Read
supports the full PostgreSQL bigint range. Edits retain the existing register
input limits. The adapter uses the fictional checking account, the 2034
schedule window, and statement closes beginning on 2033-12-31. The handler
must enforce its own HTTP authentication, origin and request-body rules.

Set these variables in the server process only.

| Variable | Value |
| --- | --- |
| `SCHEDULE_POSTGRES_HOST` | DNS name or IP address present in the endpoint certificate |
| `SCHEDULE_POSTGRES_PORT` | Explicit TCP port on the database or transaction pooler |
| `SCHEDULE_POSTGRES_DATABASE` | Database name |
| `SCHEDULE_POSTGRES_USER` | Dedicated `easywind_candidate_` login |
| `SCHEDULE_POSTGRES_PASSWORD` | Dedicated runtime secret |
| `SCHEDULE_POSTGRES_CA` | Optional PEM trust roots for a private CA. Omit to use Node's default roots. |

Supply endpoint fields directly. The adapter uses PostgreSQL TLS negotiation,
requires TLS 1.2 or newer, and verifies the certificate chain and endpoint name.
Keep `PGOPTIONS`, `PGREPLICATION` and `PGBINARY` unset. A pooler must authenticate
the restricted role and preserve the configured database and role on the
backend. Verify both TLS legs when operating a networked pooler.

Each call reserves one connection through commit and checks its role and
logging settings within the transaction before touching register records.
Reads use a read-only repeatable-read snapshot. Edits lock the in-scope row
before invoking the existing edit function. Values are bound with unnamed
queries. The two-connection pool times out acquisition after 3 seconds.
Transaction-local limits are 1 second for locks, 2 seconds per statement,
3 seconds idle in transaction and 4 seconds per transaction. Each client
query also has a 4.5 second timeout. Failed connections are discarded.
A connection failure around commit can leave the outcome uncertain. A caller
can reread the entry to confirm the saved values. Call `close()` when tearing
down an instance or test.

Provision the account boundary in PostgreSQL, using scoped grants and row-level
policies under an independent owner. The runtime needs scoped reads and edits
as exercised by the disposable fixture. It has no role memberships or
ownership of application tables or functions and cannot create schemas or
temporary tables. Use the logging defaults in the candidate register README
and additionally set `log_min_error_statement=panic` for the runtime
role in this database. Check extensions, triggers, connection proxies,
collectors, and tracing for independent logging of values or credentials.
The adapter returns fixed error messages and emits no database diagnostics.

## Optional statement staging

Create a separate adapter instance with the dedicated import login in the same
database. The login needs database `CONNECT`, public schema `USAGE`, and
`EXECUTE` on `public.candidate_stage_csv_period` from
`db/optional/candidate-statement-import.sql`. Keep its grants disjoint from the
register login. Use the same TLS and logging requirements for both logins.

Call `stageStatementPeriod({batch, startDay, endDay, statedOpen, statedClose,
normalizedRows})` after the caller authorizes the request. Dates use `YYYY-MM-DD`
within 2034. Balances and row deltas are signed integer cents as decimal
strings. Each normalized row is `[recordNumber, day, 'fictional-checking',
description, delta]`. Send the whole batch, up to 400 rows and 256 KiB of
serialized JSON. The operation binds all six arguments and calls the wrapper
once in a bounded read-committed transaction. The wrapper enforces period,
account, reconciliation and replay rules and applies the ledger changes atomically.
The promise returns `accepted` or `replayed` after commit. If the commit outcome
is uncertain, retry with the same batch key and unchanged normalized data.

## Disposable PostgreSQL 18 TLS rehearsal

With Node 24, Docker and OpenSSL on Linux, run `npm ci --ignore-scripts` and
`npm run test:register-postgres`. This starts the pinned PostgreSQL 18.7
container on an ephemeral loopback port, applies existing migrations and
fictional fixtures, and removes the container and volume on exit. Set
`REGISTER_TEST_PGBOUNCER` to an installed PgBouncer executable to also run
transaction pooling with a single backend, TLS on both legs and named
prepared statements disabled. The test provisions all passwords and
certificates locally for the fixture.

The Register PostgreSQL TLS workflow requires both modes on matching pushes
and pull requests. It checks out the exact event head and records the checked-out
SHA, commit ancestry, runtime versions and sanitized rehearsal output in the
run summary, log and transcript artifact. Set `REGISTER_TEST_REQUIRE_PGBOUNCER=1`
to enforce pooling locally.

`pg` is pinned to 8.23.1, published on 2026-09-30. The committed lockfile pins
its dependency tree with registry integrity hashes. The rehearsal checks
the adapter exports directly over PostgreSQL wire connections. Vercel handler
integration, live provider TLS/role provisioning and managed logging behavior
remain unverified.
