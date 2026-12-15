# Functional verification gate

A fresh ephemeral reviewer, separate from the implementer, judges whether the implementer actually exercised the change.
A green pipeline alone cannot establish that fact.

For each acceptance criterion supply the revision, environment, synthetic starting
state, actions through the real entry point, expected and observed outcomes,
and reproducible evidence such as a trace or sanitized transcript. Identify mocks,
skipped paths, failures and the boundary between manual and automated checks.

If local Chromium is unavailable, record where local execution stopped. A hosted
run may supply browser evidence. Record the full PR head SHA checked out by the
runner, OS, Node and Chromium versions, setup steps and exact browser command.
Link the run and its logs or trace showing the register UI being exercised:
mark an expense scheduled, shorten the horizon and check the low and schedule
state, show both tied lows, and enter an overdraft and check the shortfall.
Give expected and observed results for each. A test definition, unit-test
receipt or green job status alone does not show those interactions.

The gatekeeper compares evidence with the diff, checks that the revision matches,
looks for bypasses and requests a targeted rerun if evidence is ambiguous.
Independently reproduce risky behavior. Record pass, changes requested or blocked
per criterion with reasons. A new head requires checks, functional evidence and review for that SHA. Preserve recurring
lessons without storing personal information. The gatekeeper needs review access
and a separate identity, with no authority to modify or merge the implementation.

## Initial implementer report

Node 24.11.1 ran five passing ledger tests. Browser verification blocked before
page load. The browser test encodes the README exercise. Its assertions are
expected outcomes only. Independent gate pending.

## Follow-up implementer evidence

Base 7ba3bf9 plus local changes, macOS arm64, Node 24.11.1.
SHA-256 prefixes for browser test, migration and transfer service respectively
are 812136505f98, 0529ec18a2e1 and 01686466ab49.

- npm run typecheck passed. npm test passed 7/7. The ledger-level replay
  returned lows of $1,325, $825 after the repair, and $2,400 through today.
  The refund and second repair yielded two equal lows. A further $2,400.01
  expense produced a one-cent overdraft. This replay uses synthetic input
  directly and does not establish DOM behavior.
- tests/transfers.test.mjs called recordTransfer against PGlite 0.3.2.
  Reapplying the migration retained both opposite postings at exactly
  9007199254740993 minor units each. Duplicate IDs, same-account and
  cross-currency transfers failed as expected. Future posting flagged no
  checkpoints. Moving it back one day and subsequently deleting it each
  flagged just the two participating accounts on the affected day.
- npm run verify on the original register stopped before page load because
  macOS denied Chromium Mach port registration. The extended browser test
  passed syntax validation only. At the time of this report, browser CI had not run. No standalone
  PostgreSQL server or concurrent transactions tested. Independent review pending.
