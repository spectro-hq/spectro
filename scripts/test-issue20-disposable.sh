#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
compose_file="$root/infra/docker/compose.issue20.yaml"
project="spectro-issue20"

cleanup() {
  docker compose -f "$compose_file" -p "$project" down --volumes --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

cleanup
docker compose -f "$compose_file" -p "$project" up -d --wait

export SPECTRO_POSTGRES_URL="postgres://spectro:spectro_local@127.0.0.1:${SPECTRO_ISSUE20_POSTGRES_PORT:-15432}/spectro"
export SPECTRO_CLICKHOUSE_URL="http://127.0.0.1:${SPECTRO_ISSUE20_CLICKHOUSE_PORT:-18123}"
export SPECTRO_CLICKHOUSE_USER="spectro"
export SPECTRO_CLICKHOUSE_PASSWORD="spectro_local"
export SPECTRO_CLICKHOUSE_DATABASE="spectro"
export SPECTRO_NATS_URL="nats://127.0.0.1:${SPECTRO_ISSUE20_NATS_PORT:-14222}"
export SPECTRO_INTEGRATION_COMPOSE_FILE="$compose_file"
export SPECTRO_INTEGRATION_COMPOSE_PROJECT="$project"
export SPECTRO_INTEGRATION_POSTGRES_SERVICE="postgres"

pnpm --filter @spectro/api migrate
pnpm test:integration
