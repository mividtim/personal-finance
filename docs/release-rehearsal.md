# PER-116 Git-owned release rehearsal

The pull request workflow runs a Node-only rehearsal from the exact PR head.
It uses a read-only checkout with credentials discarded, no GitHub deployment
environment, and no provider adapter. It invokes local Git and uses a directory
as a lock. The fixture models a reviewed, protected main SHA, provider receipts,
database targets, role bindings, and routing. The checkout SHA in each log is
real. The review and main evidence in those logs is synthetic.

From a clean checkout with Node 24, run

```sh
candidate=$(git rev-parse HEAD)
node release/rehearse.mjs "$candidate"
node release/rehearse.mjs "$candidate" preview-wrong-db
node release/rehearse.mjs "$candidate" production-migration
node release/rehearse.mjs "$candidate" stale-before-promote
node --test tests/release-rehearsal.test.mjs
```

The first command returns success and logs the Preview alias and Production
promotion with the exact IDs smoked. Each fault command exits 1 and records
where the release stopped and which fixture routes remain in effect. The test
suite also checks the CLI exit codes, build/QA/stage receipts, access denial,
routing ambiguity, and a competing invocation with the lock already held. The
checkout lock fails immediately on contention and is released on normal
completion or failure. Terrapin is an isolated local rehearsal using fixtures.
For a stale local lock after a process kill, first verify that no rehearsal is
running before removing the lock directory from Git's common directory.

## Future protected release

This runbook describes the activation contract. Provider wiring requires a
separately reviewed change and an authorized synthetic provider run.

| Boundary | Preview | Production |
| --- | --- | --- |
| GitHub environment | Proposed `easywind-preview-synthetic`, main only | `easywind-synthetic`, main only, separately approved |
| Vercel environment | Preview; assign the approved Preview domain after smoke | Production; stage without domains, then promote to the approved Production domain |
| Neon data | Synthetic-only database and credentials | Distinct database and credentials; activation rehearsal uses authorized synthetic data |
| Migration access | GitHub environment, dedicated direct TLS migration binding | Separate GitHub environment and direct TLS migration binding |
| Runtime access | Vercel Preview server-only, restricted pooled runtime binding | Vercel Production server-only, separate restricted pooled runtime binding |

Store the exact approved hostnames and Vercel project/team IDs in protected
configuration. Scope each credential to its stage and environment. Never pass
a runtime DB URL through the GitHub build/test job, a migration credential to
Vercel, or a Vercel deployment credential to a PR or fork job. Keep Git unlinked
and All Deployments protection in place. Before staging, verify the project and
the deployment settings, including an existing deployment (first deployment
behavior differs), no automatic assignment of the Preview domain, and scope
and isolation of both PostgreSQL bindings. Verify both hostnames still resolve
to their expected deployments after routing. Record sanitized evidence for each
check. See [Vercel deployment methods](https://vercel.com/docs/deployments) and
[Vercel domain assignment](https://vercel.com/docs/cli/alias).

Prefer a short-lived Vercel CLI OIDC exchange where the account and each
required operation support it. Grant `id-token: write` only where an exchange
is needed. Bind the policy to the exact GitHub repository, audience, protected
environment, workflow ref, main ref and Vercel project. Inspect the effective
permissions for pull/build settings, stage and inspect, alias, and promote.
Verify the Preview identity cannot change Production routing or load Production
credentials. Where an operation requires a token, use a separate, narrowly
scoped expiring credential subject to the same isolation. If the provider
cannot enforce the required boundary with available roles, keep activation
blocked. A team-wide admin token is outside the contract. See
[Vercel CLI OIDC](https://vercel.com/docs/cli/oidc).

### Order and evidence

1. Resolve the exact independently reviewed full SHA from protected GitHub
   evidence and compare it to the protected remote main tip and a clean
   detached checkout. Require both protected environments to bind approval
   and the run to that SHA. Validate again before each migration and routing
   operation under the release lock. Treat missing evidence and a superseded
   candidate as failures. Pin Actions by full commit and the Vercel CLI by a
   tested exact version. Keep release artifacts, approval evidence and outputs
   scoped to that run and SHA.
2. Hold one stable release concurrency group, covering both targets from
   preflight through routing verification. Use `cancel-in-progress: false`.
   Keep production approval inside the serialized release, with the same
   approved SHA and the Preview evidence. Every release workflow that can
   touch these routes must share the same group. Check for stale candidates
   when a queued job starts. The CI group protects the release sequence and
   PER-113 protects the database even if a migration runner connects outside
   that group. See [GitHub deployment concurrency](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/control-deployments).
3. Build once per target from the same checkout, each in a clean work area
   with target-scoped settings. Pull the named environment
   (`vercel pull --environment=preview` or `--environment=production`).
   Build with `vercel build --environment=preview` or `vercel build --prod`.
   Keep the target, SHA and digest of the archived `.vercel/output` together.
   Run exact-SHA project tests and target-specific package QA, bind the
   receipt to that digest, and verify it again before upload. Transfer the
   same sealed output to the upload step. Preview and Production can produce
   different bytes and each has its own build and receipt. Pull only settings
   and build-time values intended for CI. Confirm the pinned CLI and project
   can keep server-only runtime secrets out of pulled files and output;
   otherwise leave the provider adapter blocked. See
   [Vercel build](https://vercel.com/docs/cli/build) and
   [Vercel prebuilt deploys](https://vercel.com/docs/cli/deploying-from-cli).
4. For that target, invoke the merged PER-113 runner from the approved
   checkout as `python migrations/run.py`. Its [draft interface](https://github.com/mividtim/personal-finance/pull/97)
   uses `MIGRATION_HOST`, `MIGRATION_PORT`, `MIGRATION_DATABASE`,
   `MIGRATION_CA` and masked `MIGRATION_PASSWORD` only in the migration
   process. Supply the independently protected `MIGRATION_EXPECTED_TARGET`
   (`finance_migrator@host:port/database`) from the environment approval
   boundary. Never calculate it from the connection inputs. Use the direct
   endpoint with verified TLS and the dedicated non-admin role. Verify the
   runner's locked validation of ordered checksums, history/schema, and
   per-file transaction receipts. Abort before upload on any nonzero status
   or missing target evidence. No Neon API key is needed for ordinary SQL.
5. Stage Preview with `vercel deploy --prebuilt --environment=preview`.
   Stage Production with `vercel deploy --prebuilt --prod --skip-domain`.
   Require the provider's ready deployment ID and its generated URL plus
   expected project, target, source SHA, artifact binding, protection and
   no stable-domain assignment. Compare provider and release evidence before
   smoke. Probe that generated URL over HTTPS. Require unauthorized clients
   to be blocked by provider protection and verify the distinct application
   auth boundary via an authorized test client without relaxing protection.
   Require expected health, revision, runtime dataset and signed-owner
   access. Check strict host/origin and rejected/absent/non-owner assertions.
   Use a synthetic runtime marker without exposing DB details. Run the
   target's smoke checks before changing either of its stable routes.
6. Map the smoked Preview ID to its verified generated URL and use
   `vercel alias set <staged-preview-url> <preview-domain>`. Proceed with
   Production only after that alias verifies. Use `vercel promote
   <staged-production-id>` on the same Production ID that passed smoke,
   then verify the stable route resolves to that ID with protection still
   active. See [Vercel deploy](https://vercel.com/docs/cli/deploy) and
   [Vercel promote](https://vercel.com/docs/cli/promote).

### Failure and acceptance

- Source, hosting, isolation, build, QA and DB-target failures block migration
  in the affected environment. Migration failure blocks upload. Stage, runtime
  scope, protection and smoke failures block the affected routing command. A
  Production failure after a successful Preview leaves that Preview in place.
  Preserve the previous Production route on pre-promotion failures. If a
  provider auto-assigns a route or returns an ambiguous receipt, stop and
  reconcile provider state before retrying or taking any routing action.
- PER-113 commits each file and its receipt together. A failed file may leave
  an earlier prefix committed. Keep the prior application compatible with
  every committed prefix. On disconnect or ambiguity, verify receipts under
  the database lock before retry. Rehearse app rollback to the recorded prior
  deployment while schema-compatible, and practice forward repair or a
  separately authorized restore for schema/data recovery.
- Live acceptance needs the merged PER-113 runner and PER-115 handler with
  the PER-114 adapter and the PER-110/111 signed paths. The scoped forecast
  and import capability dependencies need their own proven grants. Verify
  the exact synthetic Neon migration and runtime roles in each target,
  including denied DDL/owner access from runtime and denied cross-target
  access. Run protected HTTPS smoke with authorized owner, rejected requests,
  bounded forecast and statement-import checks appropriate to the enabled
  fixture, and host/origin checks against a direct staged deployment. Record
  independent exact-head review and provider evidence. The rehearsal cannot
  establish role permissions, deployment protection, actual provider identity
  scope, browser behavior, or database recovery.
