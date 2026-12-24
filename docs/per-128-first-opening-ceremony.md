# PER-128 synthetic first-opening ceremony

The rehearsal starts from the reviewed #116 head
`04859530ecd56619ec24e153639646599c1c39e7`. It exercises the existing
first-opening capability from #110 and the composed hosted runtime and ledger
binding. The hosted job builds the package, starts its native Node entry behind
the fixture HTTPS listener, and drives it with signed Chromium and a fresh
disposable PostgreSQL 18 TLS database. This is the synthetic encrypted fixture
path. PER-137 covers managed bootstrap and PER-138 covers provisioned release
verification. The fixture uses a locally signed assertion and a local pinned
HTTPS key endpoint.

## Witness and receipts

The [fictional bank document](../tests/fixtures/fictional-first-opening.json)
contains a previous-day balance advice, a completed statement, and a separate
schedule item. The source is invented. No bank document or export is involved.
The [independent verifier](../tests/first-opening-source.py) uses Python Decimal,
ISO dates and the standard CSV writer. It derives both the CSV submitted to the
browser and the expected values from the source fields, without importing the
app parser, reconciler or forecast code.

| Witness | Exact result |
| --- | --- |
| Completed statement period | March 1–3, 2046 |
| Reconciled prior-day opening | February 28, 2046, 120,407 cents |
| Signed rows in source order | +9,845, −2,599, −97 cents |
| Approved March 3 close | 127,556 cents |
| Separate March 4 scheduled debit | −11 cents |
| March 4 ending and low | 127,545 cents |

The prior-day amount is the reported close minus the net of the three signed
rows. The advice independently reports the same 120,407 cents for February 28.
The scheduled debit contributes only to the forecast.

## Operator runbook

1. The DBA installs the existing reviewed scopes and binds the ledger UUID to
   the authorized USD account and database. The DBA provisions the distinct
   TLS operator login with only the opening wrapper, for precisely the
   previous day of the completed statement. The runtime has its own scoped
   read, edit, forecast and import logins. Database provisioning stays stable
   during the opening.
2. The operator verifies the source and prior-day balance and matches the
   witnessed account, currency, day and ledger UUID to the DBA's provisioned
   scope. The signed owner page first shows no usable close or forecast. A
   completed statement can reconcile in preview, but confirmation refuses it
   while the prior-day checkpoint is missing.
3. On the dedicated operator connection, verify the login, PostgreSQL TLS,
   READ COMMITTED and safe logging before binding the witnessed integer cents
   to `SELECT public.candidate_record_first_opening($1::numeric)`. Record the
   `accepted` result with the witnessed date and amount. The same amount
   returns `replayed` while the opening is still the sole checkpoint. A
   conflict ends the attempt. The opening creates a checkpoint only, and the
   approved-close picker stays empty. The wrapper takes cents alone, so the
   witness comparison takes place before execution.
4. The signed owner previews the completed statement, checks the date,
   signed rows and close against the witness, then confirms. The statement
   receipt reports `accepted`. An exact retry reports `replayed`. The forecast
   opens from the approved close and includes the separate scheduled debit.
   The fixture verifies that result again after restarting PostgreSQL and the
   packaged app and opening a fresh Chromium context.

The automated rehearsal uses separate connections for the DBA witness and the
opening operator. It refuses altered witness account, date and UUID before
sending cents. Against PostgreSQL it checks fractional or conflicting
openings, rejects runtime opening and binding writes, and compares row values
and transaction IDs around refused operations. Chromium checks native status
codes for invalid requests, unresolved openings, stale page scope, overlapping
periods and changed batch contents. A deliberately wrong configured UUID is
also refused by the database-backed handler with a matching page precondition.
The fresh database contains no seeded opening. The job collects sanitized
pass lines and tests actual app and PostgreSQL logs for synthetic canaries.
