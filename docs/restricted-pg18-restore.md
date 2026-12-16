# Fictional PostgreSQL 18 restricted-register rehearsal

The dedicated hosted Ubuntu workflow creates two disposable PostgreSQL 18.1
Bookworm clusters. The source is unpublished; the target is published only on
runner loopback. The PER-66 style pristine-target guard runs before restore;
the private custom archive is removed and never uploaded. The separately
provisioned login does not own the database or its tables. The fixture
administrator restores schema and data in one transaction without applying
archive ownership or ACLs, then applies the fixture grants.

The unchanged fixture server specifies the login name `postgres`. This cluster
uses `fixture_admin` as its bootstrap administrator, leaving `postgres` as a
separate ordinary login. The role can connect to the fixture database, use
`public`, select checking-only schedule/checkpoint/close rows through RLS,
execute the two corresponding read functions, and edit four non-identity
schedule columns through the existing edit function or directly within that
same RLS boundary. The fixture intentionally does not grant create/receipt
operations, deletions, posting or check-intent reads, checkpoint approval, DDL or role
administration. The app's new-entry affordance is not supported by this test
role. The policy is fixture-only, not a proposed production authentication or
grant model. No deployment, actual host, macOS, launchd or live data is tested.
