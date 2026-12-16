#!/usr/bin/env bash
# Synthetic only; no managed service or printed raw database output.
set -euo pipefail
container=easywind-monthly-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
trap 'echo "Monthly PostgreSQL rehearsal failed; private diagnostics withheld." >&2' ERR
docker run --rm -d --name "$container" -p 127.0.0.1::5432 \
  -e POSTGRES_DB=easywind_synthetic -e POSTGRES_USER=fixture_admin \
  -e POSTGRES_PASSWORD=disposable-ci-only postgres:16.10-bookworm \
  -c log_statement=none -c log_min_error_statement=panic \
  -c log_min_messages=panic -c log_error_verbosity=terse >/dev/null 2>&1
mapping="$(docker port "$container" 5432/tcp 2>/dev/null)"
[[ "$mapping" =~ ^127\.0\.0\.1:([0-9]+)$ ]]
export PGPASSWORD=disposable-ci-only PGHOST=127.0.0.1 PGPORT="${BASH_REMATCH[1]}"
export PGUSER=fixture_admin PGDATABASE=easywind_synthetic
for _ in {1..60}; do
  if pg_isready >/dev/null 2>&1; then break; fi
  sleep 1
done
sql() { psql -Xqw -v ON_ERROR_STOP=1 "$@" >/dev/null 2>&1; }
sql -f db/001.sql -f db/002-scheduled-entries.sql -f db/003-scheduled-create-receipts.sql \
  -f db/004-statement-close.sql -f db/005-check-cutoff.sql -f db/006-csv-period.sql \
  -f db/007-scheduled-cancellation.sql \
  -c 'CREATE ROLE postgres NOLOGIN; CREATE ROLE easywind_candidate_ci NOLOGIN; CREATE ROLE per93_public_probe NOLOGIN;' \
  -f tests/restricted-pg18-role.sql -f tests/candidate-create-role.sql
sql -f db/008-monthly-checking.sql -f tests/postgres-monthly-checking-seed.sql
# Reapply over saved rows, then test from a separate client connection.
sql -f db/008-monthly-checking.sql
sql -f tests/postgres-monthly-checking.sql
# Require successful log capture, but print neither captured logs nor matches.
logs="$(docker logs "$container" 2>&1)"
if grep -Eq 'PER93_(MANUAL|LEAP)_PRIVATE_CANARY|fixture-bill|9007199254740993' <<<"$logs"; then
  echo 'Unexpected private payload in disposable PostgreSQL logs.' >&2
  exit 1
fi
echo "PASS $(git rev-parse HEAD): migration reapply, fresh connection, monthly bounds and clamps, exact cents and IDs, refusal, baseline integrity, private roles and logging."
