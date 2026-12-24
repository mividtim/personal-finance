#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export FIXTURE_RELEASE_TOOLS="${1:?provide the release tools directory}"
export FIXTURE_RELEASE_SCRATCH=$(mktemp -d)
trap 'if [[ -n ${container:-} ]]; then docker rm -f "$container" >/dev/null; fi; rm -rf "$FIXTURE_RELEASE_SCRATCH"' EXIT

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -addext subjectAltName=IP:127.0.0.1 -keyout "$FIXTURE_RELEASE_SCRATCH/server.key" \
  -out "$FIXTURE_RELEASE_SCRATCH/server.crt" 2>/dev/null
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
export MIGRATION_PASSWORD=$(openssl rand -hex 24)
export MANAGED_SCOPED_PASSWORD=$(openssl rand -hex 24)
container=$(docker run -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD \
  postgres:18.6-bookworm@sha256:f1ea2a1a4fb7b68d4836be1fdcb8a6466a89b072158bf9d97663600538c294c5 \
  -c log_statement=none -c log_min_messages=error -c log_min_error_statement=panic -c log_error_verbosity=terse \
  -c log_parameter_max_length=0 -c log_parameter_max_length_on_error=0)
docker cp "$FIXTURE_RELEASE_SCRATCH/server.key" "$container:/server.key"
docker cp "$FIXTURE_RELEASE_SCRATCH/server.crt" "$container:/server.crt"
docker exec "$container" chown postgres /server.key
docker exec "$container" chmod 600 /server.key
docker exec "$container" chmod 644 /server.crt
for attempt in {1..60}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
docker exec -i "$container" psql -XqAt -v ON_ERROR_STOP=1 -U postgres >/dev/null <<'SQL'
ALTER SYSTEM SET ssl_cert_file = '/server.crt';
ALTER SYSTEM SET ssl_key_file = '/server.key';
ALTER SYSTEM SET ssl = on;
SELECT pg_reload_conf();
SQL

mapping=$(docker port "$container" 5432/tcp)
[[ "$mapping" =~ ^127\.0\.0\.1:([0-9]+)$ ]]
export MIGRATION_PORT="${BASH_REMATCH[1]}" MIGRATION_HOST=127.0.0.1
case "${FIXTURE_RELEASE_TARGET:-}" in
  '') export MIGRATION_DATABASE=easywind_release_test ;;
  preview|production) export MIGRATION_DATABASE="easywind_release_${FIXTURE_RELEASE_TARGET}" ;;
  *) exit 2 ;;
esac
export MIGRATION_CA="$FIXTURE_RELEASE_SCRATCH/server.crt"
export MIGRATION_EXPECTED_TARGET="finance_migrator@127.0.0.1:$MIGRATION_PORT/$MIGRATION_DATABASE"
export MANAGED_SCOPED_USER=easywind_scoped_operator MANAGED_SCOPED_OFFLINE_PROVISIONER=fixture_offline_provisioner
export MANAGED_SCOPED_PORT="$MIGRATION_PORT" MANAGED_SCOPED_HOST="$MIGRATION_HOST"
export MANAGED_SCOPED_DATABASE="$MIGRATION_DATABASE" MANAGED_SCOPED_CA="$MIGRATION_CA"
export MANAGED_SCOPED_EXPECTED_TARGET="$MANAGED_SCOPED_USER@127.0.0.1:$MIGRATION_PORT/$MIGRATION_DATABASE"
PYTHONPATH=migrations python tests/managed-release.py
