#!/usr/bin/env bash
# Spectro single-host self-hosted backup.
#
# Creates a timestamped, mode-0700 directory with:
#   postgres.dump               PostgreSQL database (pg_dump -Fc)
#   postgres-globals.sql        PostgreSQL roles/grants (pg_dumpall --globals-only)
#   clickhouse-schema.sql       ClickHouse CREATE statements for the spectro database
#   events.native               ClickHouse events_v1 rows in Native format
#   clickhouse-final-count.txt  Row count captured after events.native
#   MANIFEST.txt                Backup manifest
#   SHA256SUMS                  SHA-256 checksums of every artifact
#
# Credentials are read from the containers' own environments; this script never
# reads, writes, or prints secret values on the host. Run it on the deployment
# host with the profile's .env adjacent to the compose file.
set -euo pipefail
umask 077

usage() {
  cat <<'EOF'
Usage: infra/self-hosted/backup.sh [--output-dir DIR] [--project NAME] [--compose-file PATH]

Creates a timestamped backup of the running single-host profile.

Options:
  --output-dir DIR     Parent directory for the timestamped backup directory
                       (default: ./backups)
  --project NAME       Docker Compose project name (default: spectro-self-hosted)
  --compose-file PATH  Compose file (default: infra/self-hosted/compose.yaml)
  --help               Show this help

Notes:
  - Requires the profile stack to be running (docker compose exec is used).
  - Backups are not a coordinated point-in-time snapshot: events admitted to
    JetStream but not yet processed into ClickHouse at capture time are excluded.
  - Never remove the data volumes when stopping or rolling back the stack;
    the volumes hold the live data.
EOF
}

output_dir="./backups"
project="spectro-self-hosted"
compose_file="infra/self-hosted/compose.yaml"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --output-dir)
      [ "$#" -ge 2 ] || { echo "backup.sh: --output-dir requires a value" >&2; exit 2; }
      output_dir="$2"
      shift 2
      ;;
    --project)
      [ "$#" -ge 2 ] || { echo "backup.sh: --project requires a value" >&2; exit 2; }
      project="$2"
      shift 2
      ;;
    --compose-file)
      [ "$#" -ge 2 ] || { echo "backup.sh: --compose-file requires a value" >&2; exit 2; }
      compose_file="$2"
      shift 2
      ;;
    --help)
      usage
      exit 0
      ;;
    *)
      echo "backup.sh: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! command -v docker >/dev/null 2>&1; then
  echo "backup.sh: docker CLI not found" >&2
  exit 1
fi
if ! command -v openssl >/dev/null 2>&1; then
  echo "backup.sh: openssl CLI not found (needed for SHA256SUMS)" >&2
  exit 1
fi

cat >&2 <<'EOF'
backup.sh: warnings before capturing:
  - This backup contains customer event data. Keep the output directory on
    trusted storage and encrypt any copy that leaves this host; credential
    custody remains the operator's responsibility.
  - This is not a coordinated point-in-time snapshot. Events admitted to
    JetStream but not yet processed into ClickHouse at capture time are not
    included; pause ingestion first or accept the skew before relying on it.
  - Off-host copies must be encrypted (age/gpg or host-level encrypted
    storage). Never copy an unencrypted backup to shared or public storage.
  - Validate backups by restore, not by existence. See the isolated restore
    drill in docs/operations/SELF_HOSTED_COMMUNITY.md.
EOF

stamp="$(date +%Y%m%d-%H%M%S)"
backup_dir="$output_dir/spectro-self-hosted-backup-$stamp"
mkdir -p "$backup_dir"
chmod 0700 "$backup_dir"

compose() {
  docker compose --project-name "$project" --file "$compose_file" "$@"
}

compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_ADMIN_PASSWORD" pg_dump -Fc -U spectro_admin spectro' \
  > "$backup_dir/postgres.dump"

compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_ADMIN_PASSWORD" pg_dumpall -U spectro_admin --globals-only' \
  > "$backup_dir/postgres-globals.sql"

compose exec -T clickhouse sh -c \
  'clickhouse-client -u spectro_admin --password "$CLICKHOUSE_ADMIN_PASSWORD" -q "SHOW CREATE DATABASE spectro"' \
  > "$backup_dir/clickhouse-schema.sql"

compose exec -T clickhouse sh -c \
  'clickhouse-client -u spectro_admin --password "$CLICKHOUSE_ADMIN_PASSWORD" -q "SELECT * FROM spectro.events_v1 FORMAT Native"' \
  > "$backup_dir/events.native"

compose exec -T clickhouse sh -c \
  'clickhouse-client -u spectro_admin --password "$CLICKHOUSE_ADMIN_PASSWORD" -q "SELECT count() FROM spectro.events_v1"' \
  > "$backup_dir/clickhouse-final-count.txt"

{
  echo "backup: spectro-self-hosted"
  echo "created: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "project: $project"
  echo "compose-file: $compose_file"
  echo ""
  echo "files:"
  for name in \
    postgres.dump \
    postgres-globals.sql \
    clickhouse-schema.sql \
    events.native \
    clickhouse-final-count.txt
  do
    printf '%s %s bytes\n' "$name" "$(wc -c < "$backup_dir/$name")"
  done
} > "$backup_dir/MANIFEST.txt"

(
  cd "$backup_dir"
  for name in \
    postgres.dump \
    postgres-globals.sql \
    clickhouse-schema.sql \
    events.native \
    clickhouse-final-count.txt \
    MANIFEST.txt
  do
    openssl dgst -sha256 "$name"
  done
) > "$backup_dir/SHA256SUMS"

chmod 0600 "$backup_dir"/*.dump "$backup_dir"/*.sql "$backup_dir"/*.native 2>/dev/null || true

echo "Backup complete: $backup_dir"
echo "Verify by restore. Encrypt any copy that leaves this host. Never delete the data volumes."
