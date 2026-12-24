# Synthetic hosted register

PER-115 packages the signed edit-only register as a Node function with a
Build Output API v3 layout. The draft compares against the composed baseline
from main `5dba84cf9e5b8402a29a734d3aa24206ffd7acd7` and the exact reviewed
heads of #105, #106, #102, #103 and #104. Each prerequisite remains subject to
its own review and merge. Re-evaluate the draft delta against current main
after those dependencies merge, with fresh review and checks at that head.

## Entry and package

`hosted/entry.mjs` exports the Node request listener. The entry loads the
PER-119 bootstrap and composes the existing signed-owner admission and
managed PostgreSQL driver. The local listener retains its existing policies
and shares the signed register template transformations.

Build on Linux x64 with Node 24 using:

```sh
bash tests/install-release-config-tools.sh "$SCRATCH/tools"
node hosted/build.mjs "$SCRATCH/tools/sops" "$SCRATCH/output"
```

The second argument is a fresh output directory and defaults to
`.vercel/output`. The build uses the pinned SOPS 3.12.2 Linux x64 binary and
installs only locked runtime dependencies. Keep the age identity out of
the build environment. The function directory contains the three versioned
ciphertexts and an explicit allowlist of runtime files. Its Node launcher
disables request helpers. A root rewrite and same-path function symlinks
serve the register, scripts, read/edit endpoints and exact SVG URLs. Each
request dispatched to the function runs through the signed boundary. Unknown
paths get no HTML fallback. The application does not publish a static
directory. [Vercel Build Output API](https://vercel.com/docs/build-output-api) ·
[Vercel Node function metadata and symlinks](https://vercel.com/docs/build-output-api/primitives)

Schema version 1 continues to validate the checked-in bootstrap fixtures.
Those fixtures cannot start this entry. For a disposable bundled run, a
version 2 document fixes a synthetic owner subject, a reserved `.invalid`
HTTPS origin and issuer, one expiring public verification key, the exact
icon URL, and distinct `easywind_candidate_*` logins for reads and edits on
the same `easywind_synthetic` PostgreSQL TLS listener on `127.0.0.1`. The typed
bootstrap alone selects the stage and decrypts through a pipe during cold
start. Use only the generated fixture identity at runtime. A signed
assertion and exact Host are required on each request. Writes additionally
require exact Origin and JSON. The boundary reads native raw headers and
treats platform login and proxy headers as untrusted. The PostgreSQL
driver opens a bounded transaction, proves role and logging settings on
the selected backend, binds inputs, and closes the request's pool before
the handler confirms the result.

PER-129 enables the bounded approved-close range only when the encrypted
fixture sets `features.forecastRead` to true and supplies
`fixtureHosting.forecast` with a distinct `connectionUrl`, the
`fictional-checking` account, and `firstClose` and `lastDay` dates matching
the reviewed synthetic SQL wrapper. The capability login uses the same TLS
listener and needs only database connect, public schema usage and execute on
`candidate_forecast_snapshot(text,date,date,date,date)`. The signed
`/saved-statement-closes` picker and `/register-state?statement=…&end=…`
call that wrapper through one bound read-only transaction per request. The
register uses the existing read-only range display. When the capability is
absent, the picker and range are disabled and the fixed 2034 register is
available.

PER-130 enables signed statement import when the same version 2 fixture
configuration also supplies `fixtureHosting.statementImport.connectionUrl`.
Forecast must be enabled. The import login must be distinct from the read,
edit and forecast logins and use the same synthetic TLS listener. Its grants
are database connect, public schema usage and execute on
`candidate_stage_csv_period(text,date,date,numeric,numeric,jsonb)`. The
register shows the import link only when configured. The page, script, preview
and confirm endpoints otherwise return 404 to admitted requests.

The packaged handler reuses the signed statement form and CSV validator.
Preview reconciles the rows and opening and closing amounts without contacting
PostgreSQL. Confirm checks the preview digest against the submitted data and
binds the validated batch through the managed TLS adapter. The SQL wrapper
stages postings, the approved close and a replay receipt atomically. The
saved-close link goes through the managed forecast reader.

## Evidence and remaining integration

```sh
npm ci --ignore-scripts
npm test
npm run typecheck
node tests/release-config-sops.mjs "$SCRATCH/tools"
HOSTED_TEST_CHROMIUM=/usr/bin/chromium node tests/hosted-register.mjs "$SCRATCH/tools"
```

The hosted harness builds the output, installs one freshly encrypted
fixture in the artifact, and imports the handler named by the function
manifest in a local HTTPS Node launcher. It checks admission, SVG MIME
type, exact-cent state, browser edit, account isolation and restart. It also
checks the approved December close, outstanding and matched check effects,
January rollover, read-only behavior and request teardown through Chromium.
The import case checks authorization and invalid payloads, no-write preview,
rollback, concurrent replay, and exact postings and closes followed by a
forecast in a fresh process.
It uses separate restricted logins in a disposable PostgreSQL 18 container.
The transcript records artifact and request results. The loopback launcher
exercises the native Node entry and does not emulate Vercel's ingress.

The SQL wrapper uses the reviewed synthetic scope, with optional SQL changes
tracked in PER-125 and actual account generalization in PER-126. Vercel routing and raw-header fidelity,
upstream identity admission, runtime-only secret delivery, platform cold
start, and Neon TLS and grants require separately authorized provider
verification.

## Scoped register UI integration

PER-133 adds the version 1 `PublicRegisterScope` contract in
`local-register/register-scope.mjs`. A trusted backend passes the projection
to `scopedRegisterHtml(template, projection)` and
`scopedStatementImportHtml(template, projection)`. The browser checks the
public account ID, ledger incarnation, label, USD currency, exact reserve cents, opening
availability, and each capability’s inclusive calendar bounds. An absent or
invalid projection leaves the page disabled. The existing version 2 fixture
launcher still serves the explicitly marked fixture templates.

The scoped endpoints return `{scope, data}`. The server supplies the scope
from trusted configuration and the browser compares it with the page
projection before using the response. The incarnation is the opaque
nonsecret UUID provisioned for the database and private account. Every
scoped database adapter checks that binding. The public projection exposes
only the UUID and the public scope fields. Ranged register data adds
`range: {statement, end}` and carries at most one close for the requested
statement date. The unranged register carries an empty close list. Preview
and confirm keep their existing payload shapes. The CSV account column
validates against the configured label for the already selected scope.
The backend must independently validate the input and bind the database
account from trusted configuration.

The scoped browser sends `X-Register-Scope` on statement preview, confirmation,
and scheduled edits. Compare exactly one header to
`publicScopeRequestContext(trustedProjection)` before processing a write.
For a stale precondition, return HTTP 409 with the current trusted projection
in the response envelope. The page disables its write controls and directs
the operator to reload and check saved state.
This header is a precondition for using the page’s scope. The signed
admission and trusted server scope establish authorization. An uncertain
write retains its exact payload in the current page for retry. Reloading
starts a new review. The statement stays in page memory and a matching receipt
is required to report success.

The dedicated Chromium check serves the packaged templates and scripts over
HTTPS with two generated synthetic scopes and inert same-origin responses.
Run it with the output of the existing hosted build.

```sh
HOSTED_TEST_CHROMIUM=/usr/bin/chromium node tests/hosted-scope-browser.mjs \
  "$SCRATCH/output/functions/index.func"
```

The packaged native HTTPS rehearsal also runs Chromium against the version
3 listener and PostgreSQL 18 over TLS. For two generated private accounts
in separate databases, the browser starts with no approved opening, edits a scheduled
entry, previews a statement, and sees confirmation refused before the
fixture has a matching prior-day checkpoint. Once the fixture supplies the
checkpoint, PostgreSQL accepts the exact confirmation once and replays it
once. After a restart the saved close and edit are visible in the forecast.

The test drops acknowledgements after both confirmations reach the
native handler. With the same binding, Chromium replays the original bytes.
After a database and account switch with an identical visible profile,
the obsolete edit and confirm pages both receive a 409, disable writes,
and prompt the operator to check what was saved. Both ledgers stay unchanged
on refusal. An independent writable copy requires the fencing and
reprovisioning procedure in `docs/per-136-ledger-incarnation.md`. The checkpoint is
seeded directly in the disposable fixture. The first-opening ceremony is
tracked in PER-128.

The Packaged synthetic hosted register workflow uploads the exact-head
transcripts for the native PostgreSQL run and the packaged Chromium
contract check. The version 2 statement import and forecast regression
runs in the same workflow.
