# Fictional PostgreSQL backup and restore rehearsal

The [rehearsal workflow](../.github/workflows/fictional-postgres-restore.yml) runs
on GitHub-hosted Ubuntu 24.04 with Node.js 24 and two PostgreSQL 16.10
Bookworm service containers. It checks out the exact tested revision. From
that workflow's repository root, the command is
`node tests/postgres-restore-rehearsal.mjs`. The workflow supplies its two
disposable Docker service IDs, exposes no database ports, and uses no repository
secrets. There is no supported mode for a workstation, existing DB URL, or remote
operator host.

The harness checks the service role, fixed database name, server version,
cluster identity, and target schema against a schema-only dump of the pristine
source cluster's `template1`. The comparison includes dumpable objects such as
routines, types, operators, ownership and ACLs, not just tables. A fixed dump
restriction key makes the two schema streams comparable without omitting SQL;
neither stream is written or logged. The harness refuses source, non-fixture
database, same-cluster and nonempty-target selections. It explicitly creates a
routine-only target, verifies restore is refused and the target is unchanged,
then drops that routine before the successful restore. It uses `pg_dump --format=custom`
on the fictional source and `pg_restore --single-transaction --exit-on-error`
on the separate fixture target only, without `--create` or `--clean`.
Both clients come from the pinned PostgreSQL image. The archive is private
(0700 temporary directory, 0600 file), is removed on exit, and is never
uploaded or printed. Logs give only stage verdicts; a failed preflight, command
or assertion stops the rehearsal. Do not bypass a failed guard or reuse the
target; fix the failure and run the workflow again with fresh fixtures.

The source applies reviewed migrations db/001 through db/004. The comparison
checks counts, the approved close and checkpoint, account-scoped schedule
values/order, a create receipt replay after an edit, and the full forecast output generated from those
persisted inputs by the existing checking projector. It also checks the source
fixture afterward. This is not a boot of a restored application service, a
production disaster recovery test, or approval to rehearse on any live host.
