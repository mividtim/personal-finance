# Working agreement

Read ROADMAP.md and only the relevant design sections. Use the least expensive
capable model available. Reserve medium reasoning for accounting invariants,
permissions, migration ambiguity and difficult debugging. Avoid duplicated
context, background model calls and unnecessary parallel work.

Scope ephemeral implementers to one issue. Use synthetic fixtures exclusively.
Never request production credentials. Keep financial records, screenshots of
real accounts, source IDs, tokens and personal configuration outside this tree,
issue trackers, CI, agent memory and logs. Review staged content before sharing.

Run npm test and exercise the actual changed surface locally. Record observed
results and limitations per docs/verification.md. Never self-approve. A reviewer
checks the code separately. Until an independently authorized gatekeeper exists,
leave the verification decision pending for a human.
