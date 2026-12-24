# Optional candidate database scope

The scripts in `db/optional` run separately after core migrations 001–009 on
PostgreSQL 18. These scripts target fresh installations. Upgrading existing
optional roles, functions, or policies requires a separately reviewed procedure.
A DBA in a trusted schema installs `candidate-scope.sql` once,
then installs the forecast, statement import, or schedule edit capability as
needed. The DBA enables RLS on the tables listed in the chosen script and
reviews policies needed by other database users before changing RLS. Each
wrapper checks its own effective RLS and policy definitions on use.

Provision a distinct login for each capability. For each login, add one row to
`easywind_scope.capability` with its PostgreSQL role, an existing USD account
ID, the capability, and its first and last day. The account and currency
foreign key must remain valid for the life of the assignment. The database
assigns a scope by authenticated session login. Connections using one shared
login and switching roles still represent that shared login. Remove the scope
row when retiring a login.

Give the login schema usage and execute on its matching public wrapper. Keep
application logins out of the private scope schema and the non-login definer
roles. Verify that the login has no inherited or default grants to raw tables
or native operations and that untrusted roles cannot create objects in the
public schema. Run the forecast and edit wrappers at READ COMMITTED. The
forecast also supports read-only transactions.

| Capability | Public wrapper | Scope and limits |
| --- | --- | --- |
| Forecast | `candidate_forecast_snapshot` | First eligible close and final projection day. Up to 24 closes and 366 projected days. Supplied account and dates are compared with the provisioned scope. Returns up to 400 total scheduled and check details and 256 KiB of JSON. Requests that exceed either limit are refused. Checks issued before the provisioned window contribute detail only when they affect the projection. Unmatched observations and older overdue assumptions contribute to the aggregate review flag. |
| Import | `candidate_stage_csv_period` | Inclusive statement dates, up to 62 days, 400 rows, and 256 KiB of normalized JSON. The prior-day opening and later same-account checkpoints may lie beyond the import window. Native staging preserves exact cents, replay receipts, and atomic invalidation. |
| Schedule | `candidate_edit_scheduled_entry` | Inclusive dates for the existing row and its updated form. The wrapper uses the existing schedule edit operation and leaves creation and cancellation permissions separate. |

For import, bind parameters and verify the PostgreSQL logging configuration
before transmitting statement data. The wrapper's logging checks and sanitized
errors cover execution inside the function. It cannot sanitize failures during
connection, binding, parsing, or argument conversion. Core migrations and
the existing synthetic fixture provisioning remain separate.

Changing a scope or revoking access is not an immediate cancellation mechanism
for calls already in flight. This rehearsal does not verify revocation while
an import waits on locks. Before activating a live scope transition, quiesce
the affected sessions and verify the revocation procedure separately.
