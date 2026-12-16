# Local synthetic checking register

This separate test runtime does not change the file-based static demo. It uses
one fixed fictional USD checking account, a fixed 2034 horizon, and the
existing browser projection. It writes scheduled intent only, not history.
Do not use a real database or real data. This is not a production service.

On a **fresh disposable** PostgreSQL 16 instance listening on 127.0.0.1,
create an empty database named `easywind_synthetic` with the disposable
Postgres role `postgres` and test password `disposable-ci-only`. Install the
`psql` CLI and Node.js 24. From the repository root:

```sh
export SCHEDULE_DB_PORT=5432  # change to match the disposable instance
PGPASSWORD=disposable-ci-only psql -Xw -v ON_ERROR_STOP=1 -h 127.0.0.1 \
  -p "$SCHEDULE_DB_PORT" -U postgres -d easywind_synthetic \
  -f db/001.sql -f db/002-scheduled-entries.sql -f db/003-scheduled-create-receipts.sql -f db/004-statement-close.sql -f db/005-check-cutoff.sql -f local-register/fixtures.sql
node local-register/server.mjs
```

Open the printed loopback URL. Save a bill using a negative amount or a
paycheck using a positive amount; use Edit to change it. Same-day order
breaks ties before the stable entry ID. Restart only the Node process and
open the printed URL again to confirm persistence. Do not rerun fixtures
against the same database: they are intended for an empty instance.

If a new save cannot be confirmed, choose **Retry same save**. The same tab
keeps the fictional draft and create ID across reloads on the same loopback URL.
If the tab is closed or the URL changes, inspect the saved entries before
submitting the draft again. A retry returns the original create receipt even if
the saved entry was subsequently edited, and never writes a second entry.

The dedicated Chromium workflow uses an isolated real PostgreSQL container.
For the automated check locally, initialize a separate fresh database as
above, install via `npm ci` and `npx playwright install chromium`, then run
`node tests/scheduled-register-browser.mjs`. The test inserts entries and
an intentional database constraint; discard its database afterwards.

Use **Forecast opening** and **Apply opening** to select the verified fixture
statement close. The printed opening and as-of date are rechecked against
PostgreSQL on apply, reload, and after confirmed saves. This is a snapshot, not
a live feed: apply again or reload to pick up out-of-band ledger edits. A copied
selection URL can be opened after restart; a bare URL starts in sample mode.
Ordinary scheduled entries through the close remain editable but contribute
nothing to the forecast. They may still be outstanding. The register does not
infer that they cleared. For explicitly tracked checks, the expected clearing
date is used until a confirmed match replaces it with the actual posting date.
Checks posted through the close are already included in the opening and
are not deducted again. Check debits without an intraday order are applied
before ordinary scheduled entries on the same date. For a selected close,
tracked checks are read-only; the browser does not create or resolve matches.
An unmatched check posting or an estimated clearing date on or before the
close without a match withholds projected balances but leaves the verified
opening visible. An unavailable or reviewed close never falls back to the
sample. The sample remains an unverified scheduled-entry demonstration.

### Optional fictional statement-import rehearsal

Use a fresh, disposable full-role fixture database. Include
`-f db/006-csv-period.sql` before the fixture SQL in the setup command above,
then install only the fictional prior-day checkpoint:

```sh
PGPASSWORD=disposable-ci-only psql -Xw -v ON_ERROR_STOP=1 -h 127.0.0.1 \
  -p "$SCHEDULE_DB_PORT" -U postgres -d easywind_synthetic \
  -c "INSERT INTO checkpoints (account,through_day,balance) VALUES ('fictional-checking','2034-02-26',237500)"
SCHEDULE_STATEMENT_REHEARSAL=1 node local-register/server.mjs
```

The panel previews the bundled Cedar walkthrough without writing. Confirm
the independently supplied statement balances, then commit explicitly and
open the saved statement forecast. You can retry the same batch without
duplicating postings. This panel is off by default and not offered in the
restricted PG18 rehearsal. There is no file picker or import of user data.

The disposable full-role import session suppresses SQL and error-value logging
for the commit connection only. This setting never applies to the regular
register or the restricted restore. Hosted tests inspect database logs without
printing them and fail if a fixture transaction or balance canary appears.

### Synthetic signed owner rehearsal

The fixture server remains bound to loopback. Leave both `SCHEDULE_GATEWAY_OWNER`
and `SCHEDULE_GATEWAY_CONFIG` unset for its normal fictional fixture mode. For
this opt-in test, set `SCHEDULE_GATEWAY_OWNER=1` and provide local JSON with
`issuer` (exact HTTPS origin), `audience`, `ownerSubject`, `kid`, and
`pem` (generated RSA public key, SPKI format, at least 2048 bits). Missing or
invalid configuration prevents startup. Do not supply credentials or private keys.

The server requires exactly one `Cf-Access-Jwt-Assertion` header before serving
any route, including HTML and scripts. Bare forwarded identity is not accepted;
the existing host and write-origin guards still apply. The hosted
`tests/gateway-owner-browser.mjs` rehearsal generates its keys privately in
memory and injects synthetic assertions locally. It does not configure or
contact a gateway and is not evidence of live authentication, trusted key
discovery/rotation, or production readiness.
