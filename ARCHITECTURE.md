# Architecture

Current demo uses static HTML and a pure JavaScript projection. Target a
TypeScript modular monolith with PostgreSQL, migrations, exact minor units,
balanced postings and explicit currencies. Avoid separate services until needed.

Index by account, effective date, ordering key and stable ID. Fetch via cursors.
Materialize reconciled checkpoints. Backdated changes invalidate affected
checkpoints and require discrepancy review. Forecast edits leave history intact.

Import through private staging. Preserve row provenance, parse formulas without
executing them, detect layout changes and compare reconstructed closing balances
against subsequent openings. Never silently plug differences. Import idempotently.
Advance Plaid cursors atomically with additions, changes and removals. Keep
observations distinct from ledger facts so pending replacements cannot double count.

Expose the same authorized domain operations through Fastify, MCP and feature-
detected WebMCP. React register and MCP Apps share Lit components. Provide
compact structured forecasts, minimum dates, explanations and scenario diffs.
Scope reads by account. Preview and audit writes with idempotency keys.
Keep production tools unavailable to development agents. No payment initiation.
