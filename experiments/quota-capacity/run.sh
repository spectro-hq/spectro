#!/usr/bin/env bash
set -euo pipefail

if [ -n "${DOCKER_HOST:-}" ] || [ -n "${DOCKER_CONTEXT:-}" ]; then
  printf '%s\n' 'Unset Docker endpoint overrides before running this offline experiment.' >&2
  exit 2
fi

experiment=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH= cd -- "$experiment/../.." && pwd)
prototype="$root/experiments/quota-admission"
profile=${QUOTA_CAPACITY_PROFILE:-full}
seed=${QUOTA_CAPACITY_SEED:-20261226}
case "$profile" in
  full | smoke) ;;
  *)
    printf 'unknown QUOTA_CAPACITY_PROFILE: %s\n' "$profile" >&2
    exit 2
    ;;
esac

work=""
claim_dir=""
cleanup_work() {
  if [ -n "$work" ]; then
    rm -rf "$work"
  fi
}
release_claim() {
  if [ -n "$claim_dir" ]; then
    rmdir "$claim_dir" 2>/dev/null || true
    claim_dir=""
  fi
}
cleanup_run() {
  cleanup_work
  release_claim
}
trap cleanup_run EXIT HUP INT TERM

has_any_entries() {
  local dir=$1
  shopt -s nullglob dotglob
  local entries=("$dir"/*)
  shopt -u nullglob dotglob
  [ "${#entries[@]}" -gt 0 ]
}

has_entries_other_than() {
  local dir=$1 ignore=$2 entry base
  shopt -s nullglob dotglob
  local entries=("$dir"/*)
  shopt -u nullglob dotglob
  for entry in "${entries[@]}"; do
    base=${entry##*/}
    if [ "$base" != "$ignore" ]; then
      return 0
    fi
  done
  return 1
}

evidence=""
if [ -n "${QUOTA_CAPACITY_OUT:-}" ]; then
  candidate=${QUOTA_CAPACITY_OUT%/}
  if [ -z "$candidate" ]; then
    printf 'QUOTA_CAPACITY_OUT must not be the filesystem root\n' >&2
    exit 2
  fi
  if [ -e "$candidate" ] && [ ! -d "$candidate" ]; then
    printf 'QUOTA_CAPACITY_OUT is not a directory: %s\n' "$candidate" >&2
    exit 2
  fi
  if [ -d "$candidate" ]; then
    if has_any_entries "$candidate"; then
      printf 'Refusing to reuse non-empty QUOTA_CAPACITY_OUT: %s\n' "$candidate" >&2
      exit 2
    fi
  else
    parent=$(dirname -- "$candidate")
    mkdir -p "$parent"
    if ! mkdir "$candidate" 2>/dev/null; then
      printf 'Refusing to reuse non-empty QUOTA_CAPACITY_OUT (concurrent creation): %s\n' "$candidate" >&2
      exit 2
    fi
  fi
  claim_name=".quota-capacity-run-claim"
  if ! mkdir "$candidate/$claim_name" 2>/dev/null; then
    printf 'Refusing to reuse non-empty QUOTA_CAPACITY_OUT (concurrent claim): %s\n' "$candidate" >&2
    exit 2
  fi
  claim_dir="$candidate/$claim_name"
  if has_entries_other_than "$candidate" "$claim_name"; then
    printf 'Refusing to reuse non-empty QUOTA_CAPACITY_OUT: %s\n' "$candidate" >&2
    exit 2
  fi
  evidence=$candidate
else
  output_base="$root/.local/quota-capacity"
  mkdir -p "$output_base"
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  evidence=$(mktemp -d "$output_base/$stamp-XXXXXX")
fi
evidence=$(CDPATH= cd -- "$evidence" && pwd)
if [ -n "$claim_dir" ]; then
  claim_dir="$evidence/$claim_name"
fi
if ! mkdir "$evidence/raw"; then
  printf 'Failed to reserve raw evidence directory: %s\n' "$evidence/raw" >&2
  exit 2
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/quota-capacity-input.XXXXXX")
container_name="quota-capacity-$$-$(date -u +%s)"

print_failure_diagnostics() {
  local marker="$evidence/raw/FAILURE"
  local sampler_failure
  if [ -f "$marker" ]; then
    printf '%s\n' '--- raw/FAILURE' >&2
    command cat "$marker" >&2 || true
  fi
  shopt -s nullglob
  for sampler_failure in "$evidence"/raw/sampler-*.failure; do
    if [ -f "$sampler_failure" ]; then
      printf '%s\n' "--- raw/${sampler_failure##*/}" >&2
      command cat "$sampler_failure" >&2 || true
    fi
  done
  shopt -u nullglob
}

finalize_cleanup() {
  local container_leftover work_removed=false
  container_leftover=$(docker ps -a --filter "name=^/${container_name}$" --format '{{.ID}}' 2>/dev/null || true)
  if [ ! -e "$work" ]; then
    work_removed=true
  fi
  cat > "$evidence/cleanup.json" <<EOF
{
  "container_name": "$container_name",
  "container_removed": $([ -z "$container_leftover" ] && printf 'true' || printf 'false'),
  "host_bind_mounts": 0,
  "network_mode": "none",
  "read_only_root": true,
  "tmpfs_limit": "6g",
  "work_dir_removed": $work_removed,
  "evidence_retained": "$evidence",
  "docker_prune_or_stop_used": false
}
EOF
}

cd "$root"
pnpm --filter @spectro/protocol build > "$evidence/protocol-build.log" 2>&1
docker image inspect postgres:18-alpine > "$evidence/image-inspect.log" 2>&1
node "$experiment/generate-workload.mjs" --out "$work/workload" --profile "$profile" --seed "$seed" \
  > "$evidence/generate.stdout.log" 2> "$evidence/generate.log"
mkdir -p "$evidence/workload-map"
cp "$work/workload/operations.tsv" "$work/workload/lookups.tsv" "$work/workload/meta.json" \
  "$work/workload/expectations.tsv" "$work/workload/manifest.sha256" "$evidence/workload-map/"

image_id=$(docker image inspect postgres:18-alpine --format '{{.Id}}')
image_digest=$(docker image inspect postgres:18-alpine --format '{{join .RepoDigests ","}}')
docker_server=$(docker version --format '{{.Server.Version}}')
docker_client=$(docker version --format '{{.Client.Version}}')
source_revision=$(git -C "$root" rev-parse HEAD)
worktree_dirty=false
if [ -n "$(git -C "$root" status --porcelain)" ]; then
  worktree_dirty=true
fi
schema_digests=$(node --input-type=module -e '
  import { createHash } from "node:crypto";
  import { readFileSync } from "node:fs";
  const files = process.argv.slice(1);
  const result = {};
  for (const file of files) {
    result[file.split("/").slice(-2).join("/")] = createHash("sha256")
      .update(readFileSync(file))
      .digest("hex");
  }
  process.stdout.write(JSON.stringify(result));
' "$prototype/schema.sql" "$prototype/admission.sql" "$prototype/recovery.sql" \
  "$experiment/capacity_setup.sql" "$experiment/verify-capacity.sh")
worktree_status=$(git -C "$root" status --porcelain | node --input-type=module -e '
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  process.stdout.write(JSON.stringify(text ? text.trimEnd().split("\n") : []));
')

HOST_META_FILE="$evidence/host-meta.json" \
SOURCE_REVISION="$source_revision" \
WORKTREE_DIRTY="$worktree_dirty" \
WORKTREE_STATUS="$worktree_status" \
SCHEMA_DIGESTS="$schema_digests" \
PROFILE="$profile" \
SEED="$seed" \
IMAGE_ID="$image_id" \
IMAGE_DIGEST="$image_digest" \
DOCKER_SERVER="$docker_server" \
DOCKER_CLIENT="$docker_client" \
HOST_PLATFORM="$(uname -s)" \
HOST_RELEASE="$(uname -r)" \
HOST_ARCH="$(uname -m)" \
HOST_CPUS="$(sysctl -n hw.ncpu 2>/dev/null || echo unknown)" \
HOST_MEMORY_BYTES="$(sysctl -n hw.memsize 2>/dev/null || echo 0)" \
NODE_VERSION="$(node --version)" \
PNPM_VERSION="$(pnpm --version)" \
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
COMMAND="QUOTA_CAPACITY_PROFILE=$profile QUOTA_CAPACITY_SEED=$seed ./experiments/quota-capacity/run.sh" \
node --input-type=module -e '
  import { writeFileSync } from "node:fs";
  const env = process.env;
  const record = {
    sourceRevision: env.SOURCE_REVISION,
    worktreeDirty: env.WORKTREE_DIRTY === "true",
    worktreeStatus: JSON.parse(env.WORKTREE_STATUS),
    schemaDigests: JSON.parse(env.SCHEMA_DIGESTS),
    profile: env.PROFILE,
    seed: Number.parseInt(env.SEED, 10),
    command: env.COMMAND,
    startedAtUtc: env.STARTED_AT,
    host: {
      platform: env.HOST_PLATFORM,
      release: env.HOST_RELEASE,
      arch: env.HOST_ARCH,
      cpus: Number.parseInt(env.HOST_CPUS, 10) || env.HOST_CPUS,
      memoryBytes: Number.parseInt(env.HOST_MEMORY_BYTES, 10) || env.HOST_MEMORY_BYTES,
    },
    tools: {
      node: env.NODE_VERSION,
      pnpm: env.PNPM_VERSION,
      dockerServer: env.DOCKER_SERVER,
      dockerClient: env.DOCKER_CLIENT,
    },
    image: {
      reference: "postgres:18-alpine",
      id: env.IMAGE_ID,
      repoDigests: env.IMAGE_DIGEST ? env.IMAGE_DIGEST.split(",") : [],
    },
    container: {
      cpus: 2,
      memory: "4g",
      pidsLimit: 256,
      network: "none",
      readOnlyRoot: true,
      tmpfs: "/tmp:rw,noexec,nosuid,size=6g",
      capDrop: "ALL",
      noNewPrivileges: true,
      user: "postgres",
    },
  };
  writeFileSync(env.HOST_META_FILE, `${JSON.stringify(record, null, 2)}\n`);
'

printf '%s\n' "QUOTA_CAPACITY_PROFILE=$profile QUOTA_CAPACITY_SEED=$seed ./experiments/quota-capacity/run.sh" \
  > "$evidence/commands.txt"

set +e
tar -cf - \
  -C "$work" workload \
  -C "$prototype" schema.sql admission.sql recovery.sql \
  -C "$experiment" \
  capacity_setup.sql capacity_load.sql capacity_precheck.sql capacity_state.sql \
  capacity_churn.sql capacity_churn_check.sql capacity_verify_restore.sql manifest.sql \
  pgbench_admit.sql pgbench_lookup.sql restored_state.sql sampler.sql snapshot_storage.sql \
  state_breakdown.sql wal_snapshot.sql verify-capacity.sh |
  docker run --rm -i --network none --read-only --name "$container_name" \
    -e QUOTA_CAPACITY_FAIL_AT \
    -e QUOTA_CAPACITY_SAMPLER_FAIL_AT \
    --tmpfs /tmp:rw,noexec,nosuid,size=6g \
    --cpus=2 --memory=4g --pids-limit=256 \
    --cap-drop ALL --security-opt no-new-privileges \
    --user postgres --entrypoint sh postgres:18-alpine -eu -c '
      payload=$(mktemp -d /tmp/quota-capacity-payload.XXXXXX)
      tar -xf - -C "$payload"
      cd "$payload"
      exec sh ./verify-capacity.sh
    ' > "$evidence/container-evidence.tgz" 2> "$evidence/container.log"
container_rc=$?
set -e

archive_available=false
archive_extracted=false
if [ -s "$evidence/container-evidence.tgz" ]; then
  archive_available=true
  if tar -xzf "$evidence/container-evidence.tgz" -C "$evidence/raw" 2> "$evidence/extract.log"; then
    archive_extracted=true
  fi
fi

if [ "$container_rc" -ne 0 ] || [ "$archive_available" != true ] || [ "$archive_extracted" != true ]; then
  failure_rc=$container_rc
  if [ "$failure_rc" -eq 0 ]; then
    failure_rc=1
  fi
  failure_marker_present=false
  if [ -f "$evidence/raw/FAILURE" ]; then
    failure_marker_present=true
  fi
  failure_message='container measurement failed'
  if [ "$archive_available" != true ]; then
    failure_message="container measurement failed without evidence archive (exit $container_rc)"
  elif [ "$archive_extracted" != true ]; then
    failure_message="container measurement failed; evidence archive extraction failed (exit $container_rc)"
  fi
  cat > "$evidence/failure.json" <<EOF
{
  "status": "failed",
  "container_exit_code": $container_rc,
  "archive_available": $archive_available,
  "archive_extracted": $archive_extracted,
  "failure_marker_present": $failure_marker_present,
  "message": "$failure_message",
  "finished_at_utc": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
  printf '%s\n' "$failure_message" >&2
  print_failure_diagnostics
  cleanup_work
  finalize_cleanup
  printf 'Failure evidence retained at: %s\n' "$evidence" >&2
  exit "$failure_rc"
fi

cleanup_work
finalize_cleanup

set +e
node "$experiment/model.mjs" \
  --evidence-dir "$evidence/raw" \
  --workload-dir "$evidence/workload-map" \
  --host-meta "$evidence/host-meta.json" \
  --cleanup "$evidence/cleanup.json" \
  --out-dir "$evidence" > "$evidence/model.stdout.log" 2> "$evidence/model.stderr.log"
model_rc=$?
set -e
if [ "$model_rc" -ne 0 ]; then
  cat > "$evidence/failure.json" <<EOF
{
  "status": "failed",
  "stage": "model",
  "model_exit_code": $model_rc,
  "model_stderr_log": "model.stderr.log",
  "model_stdout_log": "model.stdout.log",
  "message": "model failed to interpret container evidence; raw evidence and model logs retained",
  "finished_at_utc": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
  printf '%s\n' "model failed to interpret container evidence (exit $model_rc)" >&2
  printf '%s\n' '--- model.stderr.log' >&2
  cat "$evidence/model.stderr.log" >&2 || true
  if [ -s "$evidence/model.stdout.log" ]; then
    printf '%s\n' '--- model.stdout.log' >&2
    cat "$evidence/model.stdout.log" >&2 || true
  fi
  printf 'Model failure evidence retained at: %s\n' "$evidence" >&2
  exit "$model_rc"
fi
cat "$evidence/summary.md"
printf '\nEvidence retained at: %s\n' "$evidence"
