#!/usr/bin/env bash
set -euo pipefail

# Run from the repository root with Docker, psql 16+, OpenSSL, Node and Chromium.
container="easywind-per111-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}-$$"
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
docker run --rm -d --name "$container" -p 127.0.0.1::5432 \
  -e POSTGRES_DB=easywind_synthetic -e POSTGRES_PASSWORD=disposable-ci-only \
  postgres:18.6-bookworm >/dev/null
mapping="$(docker port "$container" 5432/tcp)"
[[ "$mapping" =~ ^127\.0\.0\.1:([0-9]+)$ ]]
export PGHOST=127.0.0.1 PGPORT="${BASH_REMATCH[1]}" PGUSER=postgres PGDATABASE=easywind_synthetic
export PGPASSWORD=disposable-ci-only SCHEDULE_DB_PORT="$PGPORT"
for _ in {1..60}; do
  if pg_isready -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" >/dev/null; then break; fi
  sleep 1
done
printf 'Revision %s\n' "$(git rev-parse HEAD)"
printf 'Runner %s\n' "$(uname -srmo)"
psql --version
psql -XAtw -v ON_ERROR_STOP=1 \
  -f db/001.sql -f db/002-scheduled-entries.sql -f db/003-scheduled-create-receipts.sql \
  -f db/004-statement-close.sql -f db/005-check-cutoff.sql -f db/006-csv-period.sql \
  -f db/007-scheduled-cancellation.sql >/dev/null
node tests/candidate-statement-import-browser.mjs
db_log="$(docker logs "$container" 2>&1)"
if rg -qi 'PER111-log-sentinel|cedar-first|cedar-second|select public\.candidate_stage_csv_period|csv-period-v1' <<< "$db_log"; then
  echo 'Unexpected statement import data or command in PostgreSQL logs.' >&2
  exit 1
fi
echo 'PostgreSQL logs contain no synthetic statement markers or import command.'
