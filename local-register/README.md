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
restricted PG18 rehearsal, the signed modes, or the static demo. There is no
file picker or import of user data.

The default remains `cedar-walkthrough-v1` (2034-02-27 through 2034-03-01,
237500¢ opening, 255000¢ close). Select `cedar-followup-v1` to rehearse
2034-03-02 through 2034-03-31. The independent fictional opening is 255000¢
and the expected close is 280001¢. Its only postings are March 2 Demo payroll
(+40000¢), March 15 Demo groceries (-12501¢), and March 31 Demo transit pass
(-2498¢). Selection clears the preview and writes nothing. The first close
must already be approved and valid to preview or commit the follow-up.

The disposable full-role import session suppresses SQL and error-value logging
for the balance validation and commit connections only. This setting never applies to the regular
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

### Synthetic deploy-candidate launcher

Use `node local-register/candidate.mjs` only with a freshly populated disposable
synthetic database. The default is edit-only with the fictional account and the 2034
horizon. The hosted candidate test enables
`SCHEDULE_CANDIDATE_CREATE=1` only after installing the fixture-only restricted
create capability. The dedicated login can execute that one fixed-account
operation, not insert into the tables or read receipts. A non-login role runs
the existing atomic create/receipt operation with policies scoped to the
fictional account. A lost response uses the same locked-draft retry as the
local register, across reloads of the same tab and HTTPS origin.

Set `SCHEDULE_CANDIDATE_MODE=synthetic`, `SCHEDULE_GATEWAY_OWNER=1` and the
identity-only JSON in `SCHEDULE_GATEWAY_CONFIG` (`issuer`, `audience`, and
`ownerSubject`; no key fields). Set `SCHEDULE_CANDIDATE_KEY_BUNDLE` to an
absolute path to the operator-controlled trust file described below. Set each of
`SCHEDULE_CANDIDATE_DB_HOST` (127.0.0.1), `SCHEDULE_CANDIDATE_DB_PORT`,
`SCHEDULE_CANDIDATE_DB_NAME` (easywind_synthetic),
`SCHEDULE_CANDIDATE_DB_USER` (easywind_candidate_ prefix), and
`SCHEDULE_CANDIDATE_DB_PASSWORD` (inject the dedicated test secret; no
fixture fallback). PostgreSQL must require password auth, and use a separate
database owner and restricted account/horizon grants as exercised in CI.
The app preflights connectivity, non-admin identity and register read before
listening. Leave the fixture DB and local statement rehearsal settings unset.

#### Candidate scheduled-write logging prerequisite (synthetic only)

Use PostgreSQL client `psql` 16 or newer for bound parameters. Before
launch, the DBA must provision and attest these defaults for the dedicated login
**in the candidate database only** (use `ALTER ROLE … IN DATABASE … SET …`
as administrator; do not grant the app SET privileges or change shared logging):

| Setting | Required value |
| --- | --- |
| log_statement | none |
| log_duration | off |
| log_min_duration_statement, log_min_duration_sample | -1 |
| log_transaction_sample_rate | 0 |
| log_parameter_max_length, log_parameter_max_length_on_error | 0 |
| log_error_verbosity | terse |
| log_min_messages | error |

A mismatch fails startup and prevents each scheduled write on its own
connection, including create replay and conflicts. Bound SQL keeps values out
of statement text; disabling parameter capture and using terse diagnostics
keeps expected write errors visible without tuple detail or SQL context.
The app deliberately reports a fixed failure message instead of printing child
process diagnostics. Do not put identity or secrets in loggable DB names.
The DBA/operator must separately verify no statement/parameter capture in
audit extensions, proxies, collectors, or tracing, and that installed
triggers/functions cannot echo values in primary error messages. Any external
auth proxy must omit assertion headers and request bodies from logs. Run the
disposable canary rehearsal for the chosen configuration before considering
anything beyond synthetic use. No actual host settings or real-data use are
authorized by this change.

Set `SCHEDULE_CANDIDATE_LOCAL_HOST` to the exact loopback Host header
the test proxy forwards, including its port if forwarded.
`SCHEDULE_CANDIDATE_WRITE_ORIGIN` is independently required and is the exact
public HTTPS browser origin, without a path or trailing slash. Forward the
browser Origin unchanged; neither forwarded identity nor forwarded host/origin
headers substitute for the signed assertion or these configured values.
The app always binds to loopback, independently of that HTTPS origin.

#### Candidate trust bundle (synthetic only)

Store JSON with `issuedAt`, `expiresAt`, and `keys` (one or two entries).
Each entry has `kid`, `alg` (`RS256`), `pem` (RSA public SPKI PEM,
2048–4096 bits), `notBefore`, and `notAfter`. All timestamps are integer Unix
seconds. Bundle validity is at most seven days. Key windows must fit inside
the bundle window; overlap is optional. Keep the previous key in the next
snapshot only for its intended overlap, then remove it. Issue each changed
snapshot with a strictly newer `issuedAt`, no later than the host clock.

Only the trusted operator should be able to write the file or replace any
element of its path; the service needs read/traverse access only. Write a
complete replacement in the same directory with restricted permissions, then
rename it atomically over the configured regular file. Never write it in
place or use symlinks. The candidate reads a capped snapshot at startup and
for each assertion-bearing request. An invalid, expired, inaccessible or
older snapshot denies access rather than reusing previous keys; the same
issuance time can only repeat identical bytes. Rollback detection is
in-memory, not durable across restart, so operator-controlled provisioning
must never reinstall retired trust. Already-authorized requests are not
revoked mid-flight. No assertion-controlled trust, URL lookup, network key
fetch, or private key storage is supported.

CI uses generated test credentials/keys and a disposable local TLS adapter,
not live Access. Pending: operator-approved provisioning and rotation of
live Access keys, scoped database grants and logging/secret review,
a supported service supervisor, database recovery/restart ownership, and
verified live routing/authentication. No real data or deployment is approved.


### Explicit forecast dates (isolated rehearsal only)

Use **Apply date range** with a verified statement close date and an end date.
The opening is the approved balance at the close of the selected UTC calendar
day; projections start the next day and include the end day. The range must
contain 1–366 projected days. Both dates are saved in the URL
(`?statement=YYYY-MM-DD&end=YYYY-MM-DD`), and a refresh rechecks the selected
account's close. Invalid ranges and unavailable or review-required closes show
no forecast; the app does not substitute the fictional sample balance.
Use **Apply opening** to return to the original fixture horizon. No date range
changes the schedule write policy or enables stateful reads on the static demo.
The signed-owner candidate uses its fixed 2034 scope by default.

#### Signed-owner candidate date range (synthetic PostgreSQL 18)

For a disposable rehearsal, provision the optional
`db/optional/candidate-forecast-read.sql` after migrations 001–007. Grant
`EXECUTE` on `public.candidate_forecast_snapshot(text,date,date,date,date)`
to the dedicated candidate login. Keep the existing 2034 schedule-write scope.
Opt in on the signed candidate process with
`SCHEDULE_CANDIDATE_FORECAST_READ='{"account":"fictional-checking","firstClose":"2033-12-31","lastDay":"2035-12-31"}'`.
Startup checks this scope against the database capability. Every picker or
range read confirms the same scope using bound parameters and a read-only
transaction guarded by the candidate logging checks.

Choose **Saved statement close**, enter an end date through December 31, 2035,
and choose **Apply date range**. The signed range is read-only and compares the
projected low with a fictional $1,000 reserve. Matched postings after the
close and outstanding checks can each contribute one effect. A matched posting
already included in the approved opening contributes no further effect.
Unresolved or overdue checks require review before a balance is shown.
**Return to the 2034 register** restores the fixed editing view.

Run `bash tests/candidate-forecast-browser.sh` after `npm ci` and
`npx playwright install chromium` to exercise this profile. The rehearsal
uses actual Chromium HTTPS with a disposable, pinned test certificate and a
restricted PostgreSQL login. The later matching statement is seeded directly
in the disposable database to exercise forecast behavior.

#### Signed-owner statement import (synthetic PostgreSQL 18)

With the signed date range enabled, provision
`db/optional/candidate-statement-import.sql` in the disposable database and
grant the dedicated candidate login `EXECUTE` on
`public.candidate_stage_csv_period(text,date,date,numeric,numeric,jsonb)`.
Use the candidate logging profile above with `log_min_error_statement=panic`
for this login in this database. Set `SCHEDULE_CANDIDATE_STATEMENT_IMPORT=1`
to mount `/statement-import`. The form and API are available only to the
signed owner, and the API accepts JSON POSTs from the exact configured origin.

Preview one 2034 statement for `fictional-checking`, with 1–400 rows and a
period of up to 62 days. Preview checks the CSV, dates and exact cents without
consulting the database. On confirmation, PostgreSQL checks the prior-day
checkpoint and period availability, then saves the postings and approved close
in one transaction. After an uncertain result, submit the same statement with
the same reference. Both the forecast and the retry use the saved database state.

Run `bash tests/candidate-statement-import-browser.sh` with the browser test
prerequisites above to exercise two consecutive fictional statements.

## Optional cancellation rehearsal

Apply `db/007-scheduled-cancellation.sql` to the disposable synthetic database and
set `SCHEDULE_CANCELLATION_REHEARSAL=1` when starting its loopback register. Keep
this setting on when reopening the same rehearsal database. The saved table keeps
cancelled payments in place for restoration, but excludes their effects from the
forecast. Tracked checks are not eligible. The signed-owner candidate does not
expose this route or its controls, even when the rehearsal flag is set.

### Track an outstanding check (synthetic rehearsal only)

With `SCHEDULE_CHECK_INTENT_REHEARSAL=1` in the disposable local register,
choose an approved opening, then use **Track outstanding check** on an active
scheduled debit. Enter the estimated clearing date on or after the scheduled
issuance date. The register moves the debit to that date in the selected
close's forecast when it falls within the horizon; it does not mark the check
cleared. The unchanged default sample remains a separate fictional forecast.
The signed-owner rehearsal and candidate do not expose the action.
If a save is not confirmed, use the refreshed register to check the result.

### Confirm a posted check match (synthetic rehearsal only)

Under the same flag, choose a verified statement close, then select **Review
posted match** on a tracked check. The list uses existing observed ledger
postings with the same checking account and signed cents, on or after
issuance. Choose the workbook, sheet, and row explicitly, even if there is
only one option. Nothing is selected automatically. More than 20 candidates
require review outside this rehearsal. The action changes only the link;
it does not create postings or adjust the statement close. If confirmation
isn't returned, inspect the refreshed register before retrying. The standalone
static demo and signed-owner surfaces do not offer this operation.

### Saved monthly debits (isolated fictional rehearsal only)

With migration 008 and `SCHEDULE_MONTHLY_REHEARSAL=1` on the ordinary
synthetic loopback register, apply a custom date range from an approved close.
Saved monthly debits appear as read-only rows after tracked check effects and
before manual items on the same day. Monthly ties use the series ID order.
The close day is excluded and the range end included. More than 256 occurrences
withholds the entire forecast; shorten the range to retry. The default range,
flag-off mode and signed-owner candidate do not read these occurrences.

### Synthetic monthly bill creation

On the disposable fixture register only, set both `SCHEDULE_MONTHLY_REHEARSAL=1`
and `SCHEDULE_MONTHLY_CREATE_REHEARSAL=1`. Give the new bill a first date,
an inclusive end no more than 366 days away, and an exact negative amount in
cents (for example, `-1027`). Preview shows the first and last planned dates
without saving. Explicit save confirms the immutable series; apply an approved
close and date range to see its persisted occurrences. An uncertain save can
be retried with the same identifier after reloading the same browser tab.
There are no edit/cancel actions, bank instructions, history writes, or
monthly creation routes in either signed-owner mode or static hosting.

### Skip or restore one synthetic monthly occurrence

Apply a bounded statement-close forecast on the disposable fixture register
with migrations 008 and 009 and both `SCHEDULE_MONTHLY_REHEARSAL=1` and
`SCHEDULE_MONTHLY_SKIP_REHEARSAL=1`. Choose **Skip month** on the bill row
(not a same-day manual item). The skipped row stays visible with no running
balance and a **Restore month** action; its original effective date and exact
debit are unchanged. The default outlook, other accounts, signed modes and
static demo do not gain access to this action. This is not a payment action.

After a failed or lost response the register rereads the applied range and
does not retry the write automatically. The fixture route locks the same
series before checking the supplied prior state, so concurrent writes through
that route cannot knowingly apply opposite stale state. This is a boolean
comparison, not a revision token: it cannot detect two transitions returning
to the original state, and does not coordinate with callers writing directly
to the domain outside the fixture route. The fresh view is a database snapshot,
not a guarantee that another tab cannot make a later change.

### Temporary candidate owner diagnostics

Off by default. For a separately approved fictional-candidate diagnostic
session only, start the existing candidate process with
`SCHEDULE_OWNER_DIAGNOSTICS=1` **only** if its existing stderr is
operator-private and is not forwarded to any new destination. Remove the
setting and restart after the session; even if left set, each process emits at
most one line per stage in its first five minutes from initialization. A
restart with the setting still enabled opens another window. Stages describe
app-observed failures, not Cloudflare edge denials, and do not establish who
sent a request. An earlier denial can consume a stage's slot. Do not change
Access policy, identity mapping, or trust provisioning on that basis. HTTP
responses and authorization rules remain unchanged.

### Read-only linked card payoff (isolated fictional rehearsal)

In the disposable fixture from `tests/fixtures/card-payoff-rehearsal.sql`,
start the loopback register with `SCHEDULE_CARD_PAYOFF_REHEARSAL=1`. Apply
2036-02-10 as the approved close and 2036-02-11 as the forecast end, then
check the comparison box. The booked transfer is already in approved
checking; only the future fictional payment changes the payment-only
projection. Card liability is shown separately and is not checking cash or
part of the saved forecast. Reload resets opt-in. Other cutoffs, missing or
review-needed evidence, and disabled or signed-owner modes never show the
linked figures. This doesn't change the register, card or any payment.

### Fictional purchase timing

Use the fixture in `tests/fixtures/purchase-timing-rehearsal.sql` with the
usual local migrations (001–005). Start the disposable loopback app with
`SCHEDULE_PURCHASE_TIMING_REHEARSAL=1`. The optional local-only
`SCHEDULE_PURCHASE_TIMING_RESERVE_CENTS=200000` selects the fixture's
$2,000 reserve instead of the normal $500. Apply the approved 2034-02-28
close and end the forecast 2034-04-05. Compare $2,000 on March 11 vs
March 16 with a common April 5 installment of $400. Both end at $2,600;
only March 11 falls below reserve. The lowest-balance date can be the
opening close if no later balance is lower. Scenario debits follow saved
effects on the same day. Nothing is saved or sent, rechecking the
existing approved forecast uses only the usual read route, and the
panel and script are absent in signed-owner and default modes.
