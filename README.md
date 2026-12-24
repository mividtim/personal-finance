# Personal Finance

Self-hosted cash-flow planning, starting with an offline register prototype.
Open web/index.html directly in a browser. No service or account required.
Use fictional entries only. Reloading discards edits and restores the default forecast.

Select **Preview a synthetic workbook** in the demo and choose **Load workbook
opening** to start a new forecast from the reviewed year-end close. The next
workbook opening is the reconciliation check. The demo reports why it refuses
an unreconciled opening or one outside its exact cents range.

For the full-year walkthrough, select **Reconciled Maple full-year sample**,
load the opening, and enter a **$3,000** cumulative improvement target. The
fictional 2033 forecast opens at $4,150.00 and includes $4,700.00 of monthly pay,
$3,840.00 in regular bills and expenses, and $560.00 in tagged restaurant
spending. Dining rises to $700.01 in July and falls to $480.03 in November.
The 50% reduction saves $280.00 in regular months, $350.00 in July and $240.01
in November, rounded down per debit. Savings total $2,870.00 after October
and $3,110.01 after the November 18 debit, when the target first clears.
Both paths reach a low of $1,755.00 on January 3. Baseline cash ends at
$7,689.96 and reduced-spend cash ends at $11,079.97.

Try adding a −500 expense today. The forecast low should fall from $1,325
to $825. Mark the expense scheduled, then shorten the horizon to today.
The low should become $2,400 and the expense should stay scheduled.

## Easy Wind favicon

The offline app uses the bundled slate icon. A handler serving the app can
pass the HTML template and resolved `releaseConfig.assets` to
`renderFavicon` in `src/favicon.ts`. The renderer accepts the exact
root-relative URLs `/icons/easy-wind-local-v1.svg`,
`/icons/easy-wind-preview-v1.svg` and `/icons/easy-wind-production-v1.svg`.
Serve `web/icons/` at `/icons/`. Missing or unsupported values keep the
bundled slate icon. External URLs, including the synthetic `.invalid`
bootstrap fixtures, fall back to slate. Update the asset filename version
when its artwork changes so browsers use the new URL.

## Read the Lantern scenario over MCP

Start the stdio server with `node mcp/forecast-stdio.mjs`. After MCP
initialization, call `read_sample_scenario` with `scenario: "lantern-restaurant"`,
`through: "2033-02-28"` and a positive safe integer `targetCents`. The
tool uses the bundled reconciled Lantern opening and projected entries.
Balances and monthly savings are integer cents. `firstTargetDate` is
`null` when cumulative savings stay below the target.

## Run the synthetic smoke checks

From the repository root, use Node.js 24 and npm. Check `node --version`
before starting. The [hosted check](.github/workflows/check.yml) uses a fresh
Ubuntu 24.04 runner and selects Node 24 without pinning a patch version.
Run each command in order and stop if one fails.

```sh
npm ci
npm run typecheck
npm test
npx playwright install --with-deps chromium
npm run verify
```

`npm ci` installs the versions recorded in `package-lock.json` and replaces
any existing `node_modules`. On Ubuntu, the Playwright install downloads the
matching Chromium build and installs system libraries, which may require sudo.
The browser check opens `web/index.html` directly and exercises the fictional
register entries above, then checks tied lows and an overdraft. No server or
account setup is needed. If Chromium cannot launch locally, record where it
stopped and use the [hosted verification instructions](docs/verification.md)
to collect browser evidence for the same revision.

The TypeScript transfer library is separate from the static demo. Its integration
test runs db/001.sql twice in a fresh in-memory PostgreSQL instance via PGlite.
Transfers are same-currency pairs. Checkpoints represent end-of-day balances.
An invalidated checkpoint retains its value for review. Never use a flagged
checkpoint as the starting point for a projection.

See the [ordered PostgreSQL 18 migration runner](migrations/README.md) for
release checks, synthetic verification and rollback boundaries.

### Scheduled checking entries (synthetic PostgreSQL domain)

On a disposable PostgreSQL database, apply `db/001.sql` and then
`db/002-scheduled-entries.sql`. For an existing fictional account, call
`create_scheduled_entry(account, id, date, position, description, delta)`
and `read_scheduled_entries(account)`. Pass a signed integer in the
account's minor units. Entries sort by date, position, then stable ID.
Call `edit_scheduled_entry` with the same account and ID to change the
entry. It rejects missing IDs and never inserts or moves an entry between
accounts. Duplicate creates and invalid edits leave prior state intact.

The existing PostgreSQL CI job verifies new connections can read committed
creates and edits. This is an internal persistence operation, not an
authorization boundary or a connection to the static browser demo.

See SPEC.md, ARCHITECTURE.md and ROADMAP.md.

## License

Licensed under the [Apache License, Version 2.0](LICENSE).


### Synthetic candidate owner matching

The synthetic candidate's `SCHEDULE_GATEWAY_CONFIG` accepts either
`{issuer, audience, ownerSubject}` (subject-pinned) or
`{issuer, audience, ownerEmail}` (an explicit opt-in). Configure exactly one,
before startup. The email mode compares one exact, case-sensitive address against
the [identity-provider-verified email in the signed Cloudflare application token](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/).
Forwarded identity headers, machine identities, and mismatched subjects in
subject-pinned mode cannot grant access. Developer/fixture mode remains
subject-pinned. Email mode relies on the identity provider's control of the
address, including any later reassignment. This synthetic test does not establish
live identity mapping, non-owner denial at the edge, or deployment readiness.
