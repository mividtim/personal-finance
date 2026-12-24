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
icon URL, and two distinct `easywind_candidate_*` logins to the same
`easywind_synthetic` PostgreSQL TLS listener on `127.0.0.1`. The typed
bootstrap alone selects the stage and decrypts through a pipe during cold
start. Use only the generated fixture identity at runtime. A signed
assertion and exact Host are required on each request. Writes additionally
require exact Origin and JSON. The boundary reads native raw headers and
treats platform login and proxy headers as untrusted. The PostgreSQL
driver opens a bounded transaction, proves role and logging settings on
the selected backend, binds inputs, and closes the request's pool before
the handler confirms the result.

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
type, exact-cent state, browser edit, account isolation and restart. It
uses separate restricted logins in a disposable PostgreSQL 18 container.
The transcript records artifact and request results. The loopback launcher
exercises the native Node entry and does not emulate Vercel's ingress.

The default 2034 register projection and edits use the managed driver.
Bounded approved-close range reads from #101 need a capability-scoped,
bound transaction method on that driver. Statement import from #106 needs
its signed preview/confirmation handlers connected to the #105 staging
adapter with a separate scoped import login. Both routes are disabled in
this slice. The fixture schema refuses the range feature flag and confines
the database to loopback. A genuine hosted configuration and its grants
are separate provisioning work. Vercel routing and raw-header fidelity,
upstream identity admission, runtime-only secret delivery, platform cold
start, and Neon TLS and grants require separately authorized provider
verification.
