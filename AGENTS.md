# Working agreement

Read ROADMAP.md and only the relevant design sections. Use the least expensive
capable model available. Reserve medium reasoning for accounting invariants,
permissions, migration ambiguity and difficult debugging. Avoid duplicated
context, background model calls and unnecessary parallel work.

Scope ephemeral implementers to one issue. Use synthetic fixtures exclusively.
Never request production credentials. Keep financial records, screenshots of
real accounts, source IDs, tokens and personal configuration outside this tree,
issue trackers, CI, agent memory and logs. Review staged content before sharing.

Run npm test and exercise the actual changed surface. If local Chromium is
unavailable, follow the hosted evidence requirements in docs/verification.md.
Before an ordinary protected merge, a fresh ephemeral reviewer separate from
the implementer must review the exact PR head and pass each acceptance criterion.
Never self-approve. If independent review is unavailable, keep the gate pending.
All required GitHub checks and approvals still apply.
