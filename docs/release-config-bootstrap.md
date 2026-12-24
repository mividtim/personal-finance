# Synthetic release configuration bootstrap

PER-119 proves one startup path and one structured SOPS JSON document per
release stage. The documents in [config/](../config)
are synthetic. Their disposable private identities were destroyed after testing
the ciphertext. CI checks the tracked ciphertext structure and distinct public
recipients, then runs the same loader against fresh ciphertext at the same
paths with new identities. Replace each fixture in place during any separately
reviewed activation. The choice of synthetic schema fields here is provisional.

## Startup contract

- The Node entry point imports the server-only `releaseConfig` export from
  [bootstrap.mjs](../release-config/bootstrap.mjs) before serving requests. The
  only app-controlled runtime environment values are `RELEASE_STAGE` and
  `SOPS_AGE_KEY`. The selector accepts exactly `local`, `preview`, or
  `production` and chooses a fixed file. Each document authenticates its
  intended filename, so swapping two valid documents still fails startup.
- The packaged SOPS binary receives one native age identity in its environment
  and ciphertext over stdin. Its only plaintext output is the captured stdout
  pipe. The loader drops the identity from Node's environment, discards child
  stderr, bounds the child run, and refuses to spawn SOPS if Node child-process
  debugging would log its environment. It returns a frozen object only after SOPS
  integrity verification and exact schema validation. Config startup failures
  surface as fixed messages. Treat application process memory, initial OS
  environment, crash dumps and privileged process inspection as sensitive.
- Consumers get narrowly scoped fields. For example, an HTML renderer receives
  `releaseConfig.assets.faviconUrl`, a pool receives
  `releaseConfig.database.connectionUrl`, and a verifier receives
  `releaseConfig.auth`. The selector is absent from the returned object and
  carries no authority. Signed owner checks remain the job of the auth
  boundary. An independently protected expected database target must still
  be verified by release preflight. A connection URL and role recorded in a
  config cannot certify their own deployment target or database grants.
- Favicon values can be root-relative icon URLs such as
  `/icons/easy-wind-preview-v1.svg` or synthetic HTTPS URLs. The consumer
  verifies whether a root-relative URL is bundled.
- The database schema accepts only synthetic `.invalid` endpoints and the synthetic
  runtime role. The runtime package contains no migration material. A
  separately scoped one-off migration process must use its own recipient,
  identity and least-privilege migration database credential. Keep that
  credential and its delivery entirely outside the application runtime.

[Official SOPS installation](https://getsops.io/docs/installation/) ·
[SOPS structured formats and integrity](https://getsops.io/docs/reference/) ·
[SOPS v3.12.2 publisher checksums and provenance](https://github.com/getsops/sops/releases/tag/v3.12.2)

## Packaging and cold starts

Build once from a reviewed commit using locked dependencies. The release inputs
are the Node modules, the three allowlisted ciphertext files, and the verified
Linux x64 SOPS executable at `release-config/bin/sops`. Keep the relative paths
and executable bit. The test installs SOPS and the test-only age tool at pinned
versions and checks the downloaded bytes against the script's SHA-256 pins.
The build can package those files without receiving an age identity. Run
supplies the identity to the process, then boot decrypts only the selected
document; warm calls reuse the same immutable config object inside their process.

For a future Vercel Node Function, inspect the actual traced output and explicitly
include the binary and ciphertext if tracing misses them. Vercel documents
`includeFiles` for its functions and `outputFileTracingIncludes` for Next.js.
Verify the Node version and TypeScript handling, architecture, executable mode,
child-process startup, build/runtime secret exposure, function bundle size and
cold-start latency in the target environment before activation. Vercel describes
environment variable scopes and secret storage, but secret storage alone does
not establish a runtime-only build boundary. Linux x64 hosted CI here runs
fresh stock Node processes against an isolated package directory. It does not
exercise Vercel's tracing, output, secret injection or function runtime.
[Vercel Node runtime](https://vercel.com/docs/functions/runtimes/node-js) ·
[Vercel file tracing](https://vercel.com/docs/functions/runtimes) ·
[Vercel limits](https://vercel.com/docs/functions/limitations) ·
[Vercel environment variables](https://vercel.com/docs/environment-variables)

### CI artifact handoff

The [artifact workflow](../.github/workflows/release-artifact.yml) builds the
synthetic Vercel output once and seals the same directory twice in distinct
temporary destinations. It fixes tar entry order, ownership and timestamps, and
uses a fixed gzip timestamp and an empty gzip filename. It compares the archives
and manifests byte for byte before uploading one pair with three-day retention.
A separate job verifies and exercises the downloaded output.

Both jobs pin Node 24.22.3. They use GitHub's rolling Ubuntu 24.04 x64 runner and
record its image and kernel along with the bundled Python, zlib and OpenSSL
versions in the job logs. The byte comparison establishes deterministic sealing
of one output tree under that toolchain. Independent rebuild reproducibility and
signed provenance require separate evidence.

## Rotation and history

Version configuration in Git through reviewed edits to the same three paths.
[.sops.yaml](../.sops.yaml) maps each exact path to its public age recipient.
Update the creation rule and ciphertext together when rotating a recipient.
The released Git revision or artifact digest provides provenance. SOPS checks
document integrity; anyone with an age public recipient can create new
ciphertext, and an earlier valid document for the same stage can still decrypt.
Access to the protected source and release process therefore matters.

For a coordinated rotation, provision a new native age identity for the
affected stage, re-encrypt its canonical document with a fresh SOPS data key
and the new recipient, then pair that Git revision with the matching runtime
identity. Roll back only to a reviewed revision whose ciphertext matches its
secured runtime key. After verification, retire the old identity under the
agreed retention policy. Rotate the underlying credentials if key exposure is
suspected. Changing recipients does not remove old ciphertext from Git history,
and a holder of the old identity can still read revisions encrypted to it.
SOPS preserves JSON key names in plaintext, so do not put sensitive identifiers
in field names. [SOPS format and key rotation](https://getsops.io/docs/reference/)

## Twelve-factor checklist

- **Codebase and dependencies** share one codebase and isolated, pinned
  dependencies. The synthetic proof adds no npm dependency.
- **Configuration** deliberately keeps encrypted structured configuration in
  version control as an exception. The runtime selector and age identity
  are supplied independently of source.
- **Backing services and processes** attach a database through the typed
  connection field. Keep durable state in backing services and handlers
  stateless across instances.
- **Build, release, run** package with no decryption, record the reviewed
  artifact and recipient mapping at release, and decrypt per runtime process.
- **Port binding and disposability** use the host's service entry point, keep
  cold boot bounded and close pools gracefully where the host supports shutdown.
  Scale through independent processes with bounded connection pools.
- **Local and production parity** use the same loader, schema and package
  contract across stages with different data and identities.
- **Logs and admin processes** send sanitized operational records to stdout
  under the host's logging contract. Run migrations and other admin jobs
  independently from serving processes.

[Twelve-Factor App](https://12factor.net/)

## Reproduce the proof

On Linux x64 with Node 24, pass a scratch directory outside the checkout.

```sh
bash tests/install-release-config-tools.sh /path/to/scratch/per-119-tools
node tests/release-config-sops.mjs /path/to/scratch/per-119-tools
npm run typecheck
npm test
```

The smoke test encrypts synthetic values over stdin, checks distinct runtime
recipients, tests wrong stages and identities, tampering and invalid schema,
and exercises fresh packaged starts and the warm config reference. It checks
for secret canaries in the package and in subprocess output. One test changes
the favicon URL under the same stage to exercise value-based consumption.
