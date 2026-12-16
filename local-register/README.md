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
  -f db/001.sql -f db/002-scheduled-entries.sql -f db/003-scheduled-create-receipts.sql -f local-register/fixtures.sql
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
