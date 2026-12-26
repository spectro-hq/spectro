#!/bin/sh
set -eu
set -o pipefail

payload=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
run=$(mktemp -d /tmp/quota-capacity-run.XXXXXX)
evidence="$run/evidence"
mkdir -p "$evidence" "$run/source" "$run/target" "$run/source/socket" "$run/target/socket" \
  "$run/backup" "$run/restore-scratch"
chmod 700 "$run/backup" "$run/restore-scratch"
source_started=false
target_started=false
sampler_pid=""
active_sampler_flag=""
restore_sampler_pid=""
current_stage='setup'
archive_started=false

log() {
  printf '%s\n' "$*" >&2
}

inject_failure() {
  if [ "${QUOTA_CAPACITY_FAIL_AT:-}" = "$1" ]; then
    log "injected failure at $1"
    exit 42
  fi
}

cleanup() {
  exit_status=$?
  trap - EXIT HUP INT TERM
  if [ -n "$active_sampler_flag" ]; then
    rm -f "$active_sampler_flag" >/dev/null 2>&1 || true
  fi
  if [ -n "$sampler_pid" ]; then
    kill "$sampler_pid" >/dev/null 2>&1 || true
    wait "$sampler_pid" >/dev/null 2>&1 || true
  fi
  if [ -n "$restore_sampler_pid" ]; then
    rm -f "$run/restore-sampler-on" >/dev/null 2>&1 || true
    kill "$restore_sampler_pid" >/dev/null 2>&1 || true
    wait "$restore_sampler_pid" >/dev/null 2>&1 || true
  fi
  if [ "$target_started" = true ]; then
    PGHOST="$run/target/socket" pg_ctl -D "$run/target/data" -m fast -w stop >/dev/null 2>&1 || true
  fi
  if [ "$source_started" = true ]; then
    PGHOST="$run/source/socket" pg_ctl -D "$run/source/data" -m fast -w stop >/dev/null 2>&1 || true
  fi
  if [ "$exit_status" -ne 0 ]; then
    rm -f "$evidence/PASS" >/dev/null 2>&1 || true
    {
      printf 'failure=true\n'
      printf 'status=failed\n'
      printf 'exit_code=%s\n' "$exit_status"
      printf 'stage=%s\n' "${current_stage:-unknown}"
      printf 'failed_at_utc=%s\n' "$(wall_now 2>/dev/null || date -u +%Y-%m-%dT%H:%M:%SZ)"
      printf '%s\n' 'note=Synthetic capacity measurement failed; partial evidence retained without PASS.'
    } > "$evidence/FAILURE" 2>/dev/null || true
    log "FAILURE evidence snapshot (exit $exit_status, stage ${current_stage:-unknown})"
    for file in "$evidence"/*.log "$evidence"/*.err "$evidence"/timings.tsv "$evidence"/assertions-*.log; do
      if [ -f "$file" ]; then
        log "--- $file"
        tail -n 120 "$file" >&2 || true
      fi
    done
    if [ "$archive_started" = false ]; then
      archive_started=true
      tar -czf - -C "$evidence" . || log 'failed to export failure evidence archive'
    else
      log 'evidence archive already started; skipping failure archive export'
    fi
  fi
  rm -rf "$run" >/dev/null 2>&1 || true
  exit "$exit_status"
}
trap cleanup EXIT HUP INT TERM

mono_now() {
  awk '{print $1}' /proc/uptime
}

wall_now() {
  date -u +%Y-%m-%dT%H:%M:%SZ
}

begin_interval() {
  current_label=$1
  current_stage=$1
  interval_start_mono=$(mono_now)
  interval_start_wall=$(wall_now)
}

end_interval() {
  interval_end_mono=$(mono_now)
  interval_end_wall=$(wall_now)
  interval_duration=$(awk -v a="$interval_start_mono" -v b="$interval_end_mono" 'BEGIN { printf "%.3f", b - a }')
  printf '%s\t%s\t%s\t%s\t%s|%s\n' \
    "$current_label" "$interval_start_mono" "$interval_end_mono" "$interval_duration" \
    "$interval_start_wall" "$interval_end_wall" >> "$evidence/timings.tsv"
}

spsql() {
  PGHOST="$run/source/socket" PGUSER=postgres psql -X -v ON_ERROR_STOP=1 "$@"
}

tpsql() {
  PGHOST="$run/target/socket" PGUSER=postgres psql -X -v ON_ERROR_STOP=1 "$@"
}

runner_psql() {
  PGHOST="$run/source/socket" PGUSER=capacity_runner psql -X -v ON_ERROR_STOP=1 "$@"
}

source_wal_snapshot() {
  spsql -qAt -d capacity_source -c 'SELECT pg_stat_force_next_flush();' > /dev/null
  sleep 0.05
  spsql -qAt -d capacity_source -f "$payload/wal_snapshot.sql" > "$evidence/wal-$1.json"
}

source_storage_snapshot() {
  spsql -qAt -d capacity_source -f "$payload/snapshot_storage.sql" > "$evidence/storage-$1.json"
}

target_wal_snapshot() {
  tpsql -qAt -d capacity_restored -c 'SELECT pg_stat_force_next_flush();' > /dev/null
  sleep 0.05
  tpsql -qAt -d capacity_restored -f "$payload/wal_snapshot.sql" > "$evidence/target-wal-$1.json"
}

sampler_start() {
  sampler_name=$1
  active_sampler_flag="$run/sampler-on-$sampler_name"
  : > "$evidence/sampler-$sampler_name.tsv"
  touch "$active_sampler_flag"
  (
    while [ -e "$run/sampler-on-$sampler_name" ]; do
      PGHOST="$run/source/socket" PGUSER=postgres PGAPPNAME=quota_capacity_sampler \
        psql -XqAt -d postgres -f "$payload/sampler.sql" \
        >> "$evidence/sampler-$sampler_name.tsv" 2>> "$evidence/sampler-$sampler_name.err" || true
      sleep 0.05
    done
  ) &
  sampler_pid=$!
}

sampler_stop() {
  sampler_name=$1
  rm -f "$run/sampler-on-$sampler_name"
  wait "$sampler_pid" 2>/dev/null || true
  sampler_pid=""
  active_sampler_flag=""
}

printf 'label\tstart_mono\tend_mono\tduration_s\twall\n' > "$evidence/timings.tsv"
cp "$payload/workload/meta.json" "$evidence/meta.json"
cp "$payload/workload/expectations.tsv" "$evidence/expectations.tsv"
cp "$payload/workload/manifest.sha256" "$evidence/workload-manifest.sha256"

current_stage='source_setup'
log 'starting source cluster'
initdb -D "$run/source/data" -A trust --locale=C > "$evidence/initdb-source.log" 2>&1
pg_ctl -D "$run/source/data" -o "-k $run/source/socket -h ''" \
  -l "$evidence/source-server.log" -w start > /dev/null 2>&1
source_started=true

PGHOST="$run/source/socket" PGUSER=postgres createdb capacity_source

spsql -q -d capacity_source -f "$payload/schema.sql" > "$evidence/apply-schema.log" 2>&1
spsql -q -d capacity_source -f "$payload/admission.sql" >> "$evidence/apply-schema.log" 2>&1
spsql -q -d capacity_source -f "$payload/recovery.sql" >> "$evidence/apply-schema.log" 2>&1
spsql -q -d capacity_source -f "$payload/capacity_setup.sql" > "$evidence/apply-capacity.log" 2>&1
(
  cd "$payload/workload"
  PGHOST="$run/source/socket" PGUSER=postgres \
    psql -X -v ON_ERROR_STOP=1 -q -d capacity_source -f "$payload/capacity_load.sql"
) > "$evidence/load.log" 2>&1
spsql -q -d capacity_source -f "$payload/capacity_precheck.sql" > "$evidence/assertions-precheck.log" 2>&1
spsql -q -d capacity_source -c "
  ANALYZE capacity.requests, capacity.request_events, capacity.operations,
    capacity.lookup_ops, capacity.expectations;
" > "$evidence/analyze-capacity.log" 2>&1
current_stage='source_ready'

spsql -qAt -d capacity_source -c 'SHOW server_version;' > "$evidence/source-version.txt"
pgbench --version > "$evidence/pgbench-version.txt"
{
  printf 'kernel=%s\n' "$(uname -a)"
  printf 'cpu.max=%s\n' "$(cat /sys/fs/cgroup/cpu.max 2>/dev/null || echo unknown)"
  printf 'memory.max=%s\n' "$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo unknown)"
  printf 'pids.max=%s\n' "$(cat /sys/fs/cgroup/pids.max 2>/dev/null || echo unknown)"
} > "$evidence/runtime-meta.env"

CLIENTS=$(spsql -qAt -d capacity_source -c "SELECT (value #>> '{}')::integer FROM capacity.expectations WHERE name = 'clients'")
OPS_PER_CLIENT=$(spsql -qAt -d capacity_source -c "SELECT (value ->> 'ops_per_client')::integer FROM capacity.expectations WHERE name = 'admission'")
WARMUP_OPS=$(spsql -qAt -d capacity_source -c "SELECT (value ->> 'warmup_ops_per_client')::integer FROM capacity.expectations WHERE name = 'admission'")
MEASURED_OPS=$((OPS_PER_CLIENT - WARMUP_OPS))
LOOKUP_PER_CLIENT=$(spsql -qAt -d capacity_source -c "SELECT (value ->> 'ops_per_client')::integer FROM capacity.expectations WHERE name = 'lookup'")
LOOKUP_WARMUP=$(spsql -qAt -d capacity_source -c "SELECT (value ->> 'warmup_ops_per_client')::integer FROM capacity.expectations WHERE name = 'lookup'")
LOOKUP_MEASURED=$((LOOKUP_PER_CLIENT - LOOKUP_WARMUP))
test "$CLIENTS" -gt 0
test "$MEASURED_OPS" -gt 0
test "$LOOKUP_MEASURED" -gt 0
THREADS=2

run_pgbench() {
  pgbench_label=$1
  pgbench_script=$2
  pgbench_transactions=$3
  PGHOST="$run/source/socket" PGUSER=capacity_runner PGAPPNAME=quota_capacity_pgbench \
    pgbench -n -c "$CLIENTS" -j "$THREADS" -t "$pgbench_transactions" --max-tries=1 \
      -l --log-prefix="$evidence/pgbench-$pgbench_label." \
      -f "$payload/$pgbench_script" capacity_source \
      > "$evidence/$pgbench_label.pgbench.txt" 2> "$evidence/$pgbench_label.pgbench.err"
}

# Admission workload --------------------------------------------------------
source_wal_snapshot 'before-admission-warmup'
begin_interval 'admission_warmup'
run_pgbench 'admission-warmup' 'pgbench_admit.sql' "$WARMUP_OPS"
end_interval
source_wal_snapshot 'after-admission-warmup'

begin_interval 'admission_measured'
sampler_start 'admission-measured'
run_pgbench 'admission-measured' 'pgbench_admit.sql' "$MEASURED_OPS"
sampler_stop 'admission-measured'
end_interval
source_wal_snapshot 'after-admission-measured'

# Capture post-load storage before lookup work. Exact row-count scans can set
# hint bits, so this inspection has its own timed WAL interval and boundary.
begin_interval 'storage_after_load_inspection'
source_storage_snapshot 'after-load'
end_interval
source_wal_snapshot 'after-load-storage'

# Planner statistics for the prototype tables before lookup measurement.
begin_interval 'analyze_before_lookup'
spsql -q -d capacity_source -c "
  ANALYZE quota.write_keys, quota.policies, quota.project_usage,
    quota.rate_buckets, quota.submissions, quota.cycles, quota.attempts,
    quota.event_index, quota.event_links, quota.event_store,
    quota.retired_scopes, quota.scope_recovery, quota.retention_state;
" > "$evidence/analyze-before-lookup.log" 2>&1
end_interval
source_wal_snapshot 'before-lookup-warmup'

# Processor identity lookup workload ---------------------------------------
begin_interval 'lookup_warmup'
run_pgbench 'lookup-warmup' 'pgbench_lookup.sql' "$LOOKUP_WARMUP"
end_interval
source_wal_snapshot 'after-lookup-warmup'

begin_interval 'lookup_measured'
sampler_start 'lookup-measured'
run_pgbench 'lookup-measured' 'pgbench_lookup.sql' "$LOOKUP_MEASURED"
sampler_stop 'lookup-measured'
end_interval
source_wal_snapshot 'after-lookup-measured'

# Post-lookup storage capture and state verification before reporting timing.
# Exact row counts scan every table and may set hint bits; their WAL is
# attributed to verification_overhead rather than to the measured lookup interval.
begin_interval 'verification_overhead'
source_storage_snapshot 'after-lookup'
spsql -q -d capacity_source -f "$payload/capacity_state.sql" > "$evidence/assertions-state.log" 2>&1
if runner_psql -qAt -d capacity_source -c 'SELECT * FROM quota.event_index;' \
  > "$evidence/role-denial.out" 2> "$evidence/role-denial.err"; then
  log 'capacity_runner unexpectedly read quota.event_index'
  exit 1
fi
grep -q 'permission denied' "$evidence/role-denial.err"
printf '%s\n' 'ok - capacity_runner cannot read quota.event_index directly' \
  > "$evidence/assertions-role.log"
spsql -qAt -d capacity_source -c "
  COPY (
    SELECT client_id, seq, op_kind, request_id, project, environment,
      expected_status, actual_status, op_now_ms, duration_us
    FROM capacity.outcomes ORDER BY client_id, seq
  ) TO STDOUT WITH (FORMAT csv)
" > "$evidence/outcomes.csv"

end_interval
source_wal_snapshot 'before-churn'
current_stage='before_churn'
inject_failure 'before_churn'

# Churn and maintenance -----------------------------------------------------
begin_interval 'churn'
spsql -q -d capacity_source -f "$payload/capacity_churn.sql" > "$evidence/assertions-churn.log" 2>&1
end_interval
source_wal_snapshot 'after-churn'
source_storage_snapshot 'after-churn'
spsql -q -d capacity_source -f "$payload/capacity_churn_check.sql" > "$evidence/assertions-churn-check.log" 2>&1
source_wal_snapshot 'before-vacuum'

begin_interval 'vacuum_analyze'
spsql -q -d capacity_source -c "
  VACUUM (ANALYZE) quota.write_keys, quota.policies, quota.project_usage,
    quota.rate_buckets, quota.submissions, quota.cycles, quota.attempts,
    quota.event_index, quota.event_links, quota.event_store,
    quota.retired_scopes, quota.scope_recovery, quota.retention_state;
" > "$evidence/vacuum-analyze.log" 2>&1
end_interval
source_wal_snapshot 'after-vacuum'
source_storage_snapshot 'after-vacuum'
spsql -q -d capacity_source -f "$payload/capacity_churn_check.sql" > "$evidence/assertions-vacuum-check.log" 2>&1
source_wal_snapshot 'before-vacuum-full'

begin_interval 'vacuum_full'
spsql -q -d capacity_source -c "
  VACUUM (FULL, ANALYZE) quota.write_keys, quota.policies, quota.project_usage,
    quota.rate_buckets, quota.submissions, quota.cycles, quota.attempts,
    quota.event_index, quota.event_links, quota.event_store,
    quota.retired_scopes, quota.scope_recovery, quota.retention_state;
" > "$evidence/vacuum-full.log" 2>&1
end_interval
source_wal_snapshot 'after-vacuum-full'
source_storage_snapshot 'after-vacuum-full'
spsql -q -d capacity_source -f "$payload/capacity_churn_check.sql" > "$evidence/assertions-vacuum-full-check.log" 2>&1
spsql -qAt -d capacity_source -f "$payload/state_breakdown.sql" > "$evidence/state-storage-breakdown.json"
spsql -qAt -d capacity_source -f "$payload/restored_state.sql" > "$evidence/source-final-state.json"

# Protected synthetic backup ------------------------------------------------
current_stage='backup_prepare'
source_wal_snapshot 'before-backup'
archive="$run/backup/quota-capacity.dump"
begin_interval 'backup_dump'
(
  umask 077
  PGHOST="$run/source/socket" PGUSER=postgres pg_dump -Fc -d capacity_source -n quota -f "$archive"
) > "$evidence/backup-dump.log" 2>&1
end_interval
source_wal_snapshot 'after-backup'
source_storage_snapshot 'after-backup'
printf '%s\n' "$(wc -c < "$archive")" > "$evidence/backup-size.txt"
sha256sum "$archive" > "$evidence/backup-sha256.txt"
stat -c '%a %U %G %s' "$archive" > "$evidence/backup-stat.txt"
pg_restore --list "$archive" > "$evidence/backup-toc.txt" 2>&1
if grep -qE '(^|[[:space:]])capacity([[:space:].]|$)' "$evidence/backup-toc.txt"; then
  log 'capacity harness schema leaked into backup archive'
  exit 1
fi
{
  printf 'source_data_kb\t%s\n' "$(du -sk "$run/source/data" | awk '{print $1}')"
  printf 'backup_kb\t%s\n' "$(du -sk "$run/backup" | awk '{print $1}')"
  printf 'restore_scratch_kb\t%s\n' "$(du -sk "$run/restore-scratch" | awk '{print $1}')"
  printf 'tmpfs_used_kb\t%s\n' "$(df -k /tmp | awk 'NR==2 {print $3}')"
} > "$evidence/backup-disk-usage.tsv"
current_stage='before_restore'
inject_failure 'before_restore'

# Concurrent restore into a separate disposable target cluster -------------
current_stage='target_setup'
log 'initializing target cluster'
initdb -D "$run/target/data" -A trust --locale=C > "$evidence/initdb-target.log" 2>&1
pg_ctl -D "$run/target/data" -o "-k $run/target/socket -h ''" \
  -l "$evidence/target-server.log" -w start > /dev/null 2>&1
target_started=true
PGHOST="$run/target/socket" PGUSER=postgres createdb capacity_restored
tpsql -q -d postgres -c 'CREATE ROLE capacity_runner LOGIN;' > "$evidence/target-setup.log" 2>&1
tpsql -q -d capacity_restored -c 'CREATE EXTENSION pgcrypto;' >> "$evidence/target-setup.log" 2>&1
target_wal_snapshot 'before-restore'

: > "$evidence/restore-storage-sampler.tsv"
touch "$run/restore-sampler-on"
(
  while [ -e "$run/restore-sampler-on" ]; do
    sample_mono=$(mono_now)
    sample_source=$(du -sk "$run/source/data" 2>/dev/null | awk '{print $1}')
    sample_target=$(du -sk "$run/target/data" 2>/dev/null | awk '{print $1}')
    sample_backup=$(du -sk "$run/backup" 2>/dev/null | awk '{print $1}')
    sample_scratch=$(du -sk "$run/restore-scratch" 2>/dev/null | awk '{print $1}')
    sample_total=$((sample_source + sample_target + sample_backup + sample_scratch))
    sample_df=$(df -k /tmp | awk 'NR==2 {print $3}')
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
      "$sample_mono" "$sample_source" "$sample_target" "$sample_backup" \
      "$sample_scratch" "$sample_total" "$sample_df" >> "$evidence/restore-storage-sampler.tsv"
    sleep 0.05
  done
) &
restore_sampler_pid=$!

begin_interval 'restore_parallel'
(
  umask 077
  PGHOST="$run/target/socket" PGUSER=postgres TMPDIR="$run/restore-scratch" \
    pg_restore --exit-on-error -j 2 -d capacity_restored "$archive"
) > "$evidence/restore.log" 2>&1
end_interval
rm -f "$run/restore-sampler-on"
wait "$restore_sampler_pid" 2>/dev/null || true
restore_sampler_pid=""
current_stage='restore_verification'

target_wal_snapshot 'after-restore'
tpsql -qAt -d capacity_restored -f "$payload/snapshot_storage.sql" > "$evidence/storage-restored-target.json"
tpsql -qAt -d capacity_restored -f "$payload/restored_state.sql" > "$evidence/restored-state.json"
cmp -s "$evidence/source-final-state.json" "$evidence/restored-state.json" || {
  log 'restored state summary differs from source'
  exit 1
}
source_manifest=$(spsql -qAt -d capacity_source -f "$payload/manifest.sql" | sha256sum | cut -d' ' -f1)
target_manifest=$(tpsql -qAt -d capacity_restored -f "$payload/manifest.sql" | sha256sum | cut -d' ' -f1)
printf '%s\n' "$source_manifest" > "$evidence/manifest-source.sha256"
printf '%s\n' "$target_manifest" > "$evidence/manifest-restored.sha256"
test "$source_manifest" = "$target_manifest"
tpsql -q -d capacity_restored -f "$payload/capacity_verify_restore.sql" > "$evidence/assertions-restore.log" 2>&1
{
  printf 'final_source_data_kb\t%s\n' "$(du -sk "$run/source/data" | awk '{print $1}')"
  printf 'final_target_data_kb\t%s\n' "$(du -sk "$run/target/data" | awk '{print $1}')"
  printf 'final_backup_kb\t%s\n' "$(du -sk "$run/backup" | awk '{print $1}')"
  printf 'final_scratch_kb\t%s\n' "$(du -sk "$run/restore-scratch" | awk '{print $1}')"
  printf 'final_tmpfs_used_kb\t%s\n' "$(df -k /tmp | awk 'NR==2 {print $3}')"
} > "$evidence/restore-final-disk-usage.tsv"

current_stage='evidence_export'
printf '%s\n' 'PASS - all container measurement stages completed' > "$evidence/PASS"
archive_started=true
tar -czf - -C "$evidence" .
