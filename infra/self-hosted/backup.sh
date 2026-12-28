#!/usr/bin/env bash
# Spectro single-host self-hosted backup.
#
# Creates a unique timestamped, mode-0700 directory with:
#   postgres.dump               PostgreSQL database (pg_dump -Fc)
#   postgres-globals.sql        PostgreSQL roles/grants (pg_dumpall --globals-only)
#   clickhouse-schema.sql       ClickHouse CREATE DATABASE (IF NOT EXISTS) plus
#                               CREATE TABLE for spectro.events_v1
#   events.native               ClickHouse events_v1 rows in Native format
#   clickhouse-final-count.txt  Row count captured after events.native
#   MANIFEST.txt                Backup manifest
#   SHA256SUMS                  SHA-256 checksums (sha256sum -c compatible)
#
# Credentials are read from the containers' own environments; this script never
# reads, writes, or prints secret values on the host. Run it on the deployment
# host with the profile's .env adjacent to the compose file. The output
# directory must not live inside the repository (the Docker build context), so
# database dumps can never leak into runtime images.
set -euo pipefail
umask 077

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(dirname "$(dirname "$SCRIPT_DIR")")"
REPO_ROOT_PHYSICAL="$(CDPATH= cd -- "$REPO_ROOT" && pwd -P)"

# Resolves a possibly nonexistent path to a physical (symlink-free) path by
# resolving the deepest existing ancestor with pwd -P, so a symlink pointing
# into the repository cannot smuggle an output directory past the build-context
# rejection below.
resolve_physical() {
  path="$1"
  if [ -e "$path" ] || [ -L "$path" ]; then
    CDPATH= cd -- "$path" >/dev/null 2>&1 && pwd -P
    return
  fi
  parent="$(dirname -- "$path")"
  base="$(basename -- "$path")"
  physical_parent="$(resolve_physical "$parent")" || return 1
  printf '%s/%s\n' "${physical_parent%/}" "$base"
}

usage() {
  cat <<'EOF'
Usage: infra/self-hosted/backup.sh [--output-dir DIR] [--project NAME] [--compose-file PATH]

Creates a timestamped backup of the running single-host profile.

Options:
  --output-dir DIR     Parent directory for the backup directory (default:
                       ${XDG_DATA_HOME:-$HOME/.local/share}/spectro-backups;
                       must NOT be inside the repository, even through symlinks)
  --project NAME       Docker Compose project name (default: spectro-self-hosted)
  --compose-file PATH  Compose file (default: infra/self-hosted/compose.yaml)
  --help               Show this help

Notes:
  - Requires the profile stack to be running (docker compose exec is used).
  - Live captures are best-effort only: events admitted to JetStream but not
    yet processed into ClickHouse at capture time are excluded, and the
    post-export count() in clickhouse-final-count.txt is NOT a consistent
    snapshot count while writes are active. Stopping only the ingest service
    leaves pending JetStream deliveries and an active processor draining them.
    For an exact capture, quiesce the pipeline first: stop web, api, and
    ingest; drain the processor (docker compose exec processor node
    services/processor/dist/status.js) until pending/ackPending are 0; then
    stop processor and nats. See docs/operations/SELF_HOSTED_COMMUNITY.md.
  - Never remove the data volumes when stopping or rolling back the stack;
    the volumes hold the live data.
EOF
}

output_dir="${XDG_DATA_HOME:-$HOME/.local/share}/spectro-backups"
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

mkdir -p "$output_dir"
resolved_output_dir="$(resolve_physical "$output_dir")" || {
  echo "backup.sh: --output-dir is not accessible: $output_dir" >&2
  exit 2
}
case "$resolved_output_dir/" in
  "$REPO_ROOT_PHYSICAL/"*)
    echo "backup.sh: refusing to write backups inside the repository (Docker build context): $resolved_output_dir" >&2
    echo "backup.sh: choose a directory outside the repository, e.g. /var/backups/spectro" >&2
    exit 2
    ;;
esac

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
    custody (including the profile .env file and its SPECTRO_ALERT_SECRET_KEY
    and SPECTRO_AUTH_CSRF_SECRET) remains the operator's responsibility.
  - Live captures are best-effort only and are NOT a coordinated
    point-in-time snapshot: events admitted to JetStream but not yet
    processed into ClickHouse at capture time are excluded, and the
    post-export count() in clickhouse-final-count.txt is not a consistent
    snapshot count while writes are active. Stopping only ingest leaves
    pending JetStream deliveries and an active processor draining them. For
    an exact capture, quiesce first: stop web, api, and ingest; drain the
    processor (docker compose exec processor node
    services/processor/dist/status.js) until pending/ackPending are 0; then
    stop processor and nats.
  - Off-host copies must be encrypted (age/gpg or host-level encrypted
    storage). Never copy an unencrypted backup to shared or public storage.
  - Validate backups by restore, not by existence. See the isolated restore
    drill in docs/operations/SELF_HOSTED_COMMUNITY.md.
EOF

stamp="$(date +%Y%m%d-%H%M%S)"
random_suffix="$(openssl rand -hex 4)"
backup_dir="$resolved_output_dir/spectro-self-hosted-backup-$stamp-$random_suffix"
mkdir -m 700 "$backup_dir" || {
  echo "backup.sh: could not create the backup directory exclusively: $backup_dir" >&2
  exit 1
}

compose() {
  docker compose --project-name "$project" --file "$compose_file" "$@"
}

# Container-side credential variables come from the Compose service environment
# (POSTGRES_PASSWORD / CLICKHOUSE_PASSWORD), never from host-side .env names.
compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -Fc -U spectro_admin spectro' \
  > "$backup_dir/postgres.dump"

compose exec -T postgres sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" pg_dumpall -U spectro_admin --globals-only' \
  > "$backup_dir/postgres-globals.sql"

{
  echo "-- Spectro ClickHouse schema export (restore-friendly; run with clickhouse-client --multiquery)"
  echo "CREATE DATABASE IF NOT EXISTS spectro;"
  compose exec -T clickhouse sh -c \
    'clickhouse-client -u spectro_admin --password "$CLICKHOUSE_PASSWORD" -q "SHOW CREATE TABLE spectro.events_v1 FORMAT TSVRaw"'
  echo ";"
} > "$backup_dir/clickhouse-schema.sql"

compose exec -T clickhouse sh -c \
  'clickhouse-client -u spectro_admin --password "$CLICKHOUSE_PASSWORD" -q "SELECT * FROM spectro.events_v1 FORMAT Native"' \
  > "$backup_dir/events.native"

compose exec -T clickhouse sh -c \
  'clickhouse-client -u spectro_admin --password "$CLICKHOUSE_PASSWORD" -q "SELECT count() FROM spectro.events_v1"' \
  > "$backup_dir/clickhouse-final-count.txt"

{
  echo "backup: spectro-self-hosted"
  echo "created: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "project: $project"
  echo "compose-file: $compose_file"
  echo "capture-mode: live (best-effort; not a consistent snapshot count unless the pipeline was quiesced)"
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

{
  cd "$backup_dir"
  for name in \
    postgres.dump \
    postgres-globals.sql \
    clickhouse-schema.sql \
    events.native \
    clickhouse-final-count.txt \
    MANIFEST.txt
  do
    checksum="$(openssl dgst -sha256 "$name" | sed 's/^.*= //')"
    printf '%s  %s\n' "$checksum" "$name"
  done
} > "$backup_dir/SHA256SUMS"

chmod 0600 "$backup_dir"/*.dump "$backup_dir"/*.sql "$backup_dir"/*.native 2>/dev/null || true

echo "Backup complete: $backup_dir"
echo "Verify by restore. Encrypt any copy that leaves this host. Never delete the data volumes."
