# Personal Finance

Self-hosted cash-flow planning, starting with an offline register prototype.
Open web/index.html directly in a browser. No service or account required.
Use fictional entries only. Reloading discards edits.

Try adding a −500 expense today. The forecast low should fall from $1,325
to $825. Mark the expense scheduled, then shorten the horizon to today.
The low should become $2,400 and the expense should stay scheduled.

Use Node 24 and npm ci. Run npm run typecheck and npm test.
For browser verification run npx playwright install chromium, then npm run verify.

The TypeScript transfer library is separate from the static demo. Its integration
test runs db/001.sql twice in a fresh in-memory PostgreSQL instance via PGlite.
Transfers are same-currency pairs. Checkpoints represent end-of-day balances.
An invalidated checkpoint retains its value for review. Never use a flagged
checkpoint as the starting point for a projection.

See SPEC.md, ARCHITECTURE.md and ROADMAP.md.

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
