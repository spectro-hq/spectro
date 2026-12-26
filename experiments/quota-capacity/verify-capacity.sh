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
sampler_active_name=""
sampler_state='idle'
sampler_injection_pid=""
sampler_injection_name=""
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
  if [ -n "$sampler_pid" ]; then
    kill -TERM "$sampler_pid" >/dev/null 2>&1 || true
    wait "$sampler_pid" >/dev/null 2>&1 || true
  fi
  if [ -n "${sampler_injection_pid:-}" ]; then
    kill -TERM "$sampler_injection_pid" >/dev/null 2>&1 || true
    wait "$sampler_injection_pid" >/dev/null 2>&1 || true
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

sampler_lifecycle() {
  lifecycle_name=$1
  lifecycle_event=$2
  printf '%s\t%b\n' "$(wall_now)" "$lifecycle_event" \
    >> "$evidence/sampler-$lifecycle_name.lifecycle.log"
}

sampler_process_alive() {
  if [ -z "${sampler_pid:-}" ]; then
    return 1
  fi
  if ! kill -0 "$sampler_pid" 2>/dev/null; then
    return 1
  fi
  if [ -r "/proc/$sampler_pid/stat" ]; then
    sampler_proc_state=$(awk '{print $3}' "/proc/$sampler_pid/stat" 2>/dev/null || printf '?')
    if [ "$sampler_proc_state" = 'Z' ]; then
      return 1
    fi
  fi
  return 0
}

sampler_fail() {
  sampler_name=$1
  sampler_reason=$2
  sampler_exit_code=$3
  sampler_err_bytes=0
  if [ -f "$evidence/sampler-$sampler_name.err" ]; then
    sampler_err_bytes=$(wc -c < "$evidence/sampler-$sampler_name.err" | tr -d ' ')
  fi
  sampler_lifecycle "$sampler_name" \
    "state=failed\treason=$sampler_reason\texit_code=$sampler_exit_code\terr_bytes=$sampler_err_bytes"
  cat > "$evidence/sampler-$sampler_name.failure" <<EOF
sampler=$sampler_name
state=failed
reason=$sampler_reason
exit_code=$sampler_exit_code
error_file=sampler-$sampler_name.err
error_bytes=$sampler_err_bytes
failed_at_utc=$(wall_now)
EOF
  log "sampler $sampler_name failed: $sampler_reason (exit_code=$sampler_exit_code, err_bytes=$sampler_err_bytes)"
  log "--- sampler-$sampler_name.lifecycle.log"
  tail -n 120 "$evidence/sampler-$sampler_name.lifecycle.log" >&2 || true
  log "--- sampler-$sampler_name.err"
  tail -n 120 "$evidence/sampler-$sampler_name.err" >&2 || true
  sampler_state='failed'
  exit 1
}

sampler_start() {
  sampler_name=$1
  sampler_interval=$2
  sampler_script="$run/sampler-$sampler_name.sql"
  sampler_active_name=$sampler_name
  sampler_state='starting'
  rm -f "$evidence/sampler-$sampler_name.failure" \
    "$evidence/sampler-$sampler_name.injection.log"
  cp "$payload/sampler.sql" "$sampler_script"
  printf '\\watch %s\n' "$sampler_interval" >> "$sampler_script"
  : > "$evidence/sampler-$sampler_name.tsv"
  : > "$evidence/sampler-$sampler_name.err"
  : > "$evidence/sampler-$sampler_name.lifecycle.log"
  PGHOST="$run/source/socket" PGUSER=postgres PGAPPNAME=quota_capacity_sampler \
    psql -XqAt -v ON_ERROR_STOP=1 -d postgres -f "$sampler_script" \
    >> "$evidence/sampler-$sampler_name.tsv" 2>> "$evidence/sampler-$sampler_name.err" &
  sampler_pid=$!
  sampler_lifecycle "$sampler_name" \
    "state=started\tpid=$sampler_pid\tinterval=$sampler_interval\tintentional_stop=false"
}

sampler_wait_ready() {
  sampler_name=$1
  sampler_timeout=500
  while [ "$sampler_timeout" -gt 0 ]; do
    if ! sampler_process_alive; then
      set +e
      wait "$sampler_pid" 2>/dev/null
      sampler_exit_code=$?
      set -e
      sampler_pid=""
      sampler_fail "$sampler_name" 'exited before becoming ready' "$sampler_exit_code"
    fi
    if [ "$(spsql -qAt -d postgres -c "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'quota_capacity_sampler' AND datname = 'postgres'")" -gt 0 ]; then
      sampler_state='ready'
      sampler_lifecycle "$sampler_name" 'state=ready'
      return 0
    fi
    sleep 0.01
    sampler_timeout=$((sampler_timeout - 1))
  done
  if sampler_process_alive; then
    sampler_state='stopping_timeout'
    sampler_lifecycle "$sampler_name" 'state=stopping_timeout\tsignal=SIGTERM'
    kill -TERM "$sampler_pid" 2>/dev/null || true
  fi
  set +e
  wait "$sampler_pid" 2>/dev/null
  sampler_exit_code=$?
  set -e
  sampler_pid=""
  sampler_fail "$sampler_name" 'did not become ready within timeout' "$sampler_exit_code"
}

sampler_stop() {
  sampler_name=$1
  if [ -z "${sampler_pid:-}" ] || [ "${sampler_state:-}" != 'ready' ] || [ "${sampler_active_name:-}" != "$sampler_name" ]; then
    sampler_lifecycle "$sampler_name" \
      "state=failed\treason=invalid_lifecycle_for_stop\tpid=${sampler_pid:-none}\tstate=${sampler_state:-none}"
    log "sampler $sampler_name stop requested in invalid lifecycle state (pid=${sampler_pid:-none}, state=${sampler_state:-none}, active=${sampler_active_name:-none})"
    sampler_state='failed'
    exit 1
  fi
  if ! sampler_process_alive; then
    set +e
    wait "$sampler_pid" 2>/dev/null
    sampler_exit_code=$?
    set -e
    sampler_pid=""
    sampler_fail "$sampler_name" \
      'exited before intentional stop; sampling is incomplete' "$sampler_exit_code"
  fi
  sampler_state='stopping'
  sampler_lifecycle "$sampler_name" 'state=stopping\tintentional_stop=true\tsignal=SIGTERM'
  if ! kill -TERM "$sampler_pid" 2>/dev/null; then
    set +e
    wait "$sampler_pid" 2>/dev/null
    sampler_exit_code=$?
    set -e
    sampler_pid=""
    sampler_fail "$sampler_name" \
      'could not signal live sampler; it exited early and sampling is incomplete' \
      "$sampler_exit_code"
  fi
  set +e
  wait "$sampler_pid" 2>/dev/null
  sampler_exit_code=$?
  set -e
  sampler_pid=""
  if [ "$sampler_exit_code" -ne 143 ]; then
    sampler_fail "$sampler_name" \
      'unexpected exit status after intentional SIGTERM (expected 143; incomplete sampling)' \
      "$sampler_exit_code"
  fi
  sampler_err_bytes=0
  if [ -f "$evidence/sampler-$sampler_name.err" ]; then
    sampler_err_bytes=$(wc -c < "$evidence/sampler-$sampler_name.err" | tr -d ' ')
  fi
  if [ "$sampler_err_bytes" -ne 0 ]; then
    sampler_fail "$sampler_name" \
      'sampler wrote errors to stderr; sampling is incomplete' "$sampler_exit_code"
  fi
  sampler_state='stopped'
  sampler_active_name=""
  sampler_lifecycle "$sampler_name" \
    "state=stopped\tintentional_stop=true\texit_code=$sampler_exit_code\terr_bytes=0"
}

inject_sampler_early_exit() {
  sampler_name=$1
  if [ "${QUOTA_CAPACITY_SAMPLER_FAIL_AT:-}" != "$sampler_name" ]; then
    return 0
  fi
  log "scheduling injected sampler early exit after readiness and partial output: $sampler_name"
  sampler_injection_name=$sampler_name
  (
    set +e
    injection_tries=0
    injection_rows=0
    while [ "$injection_rows" -lt 2 ] && [ "$injection_tries" -lt 1000 ]; do
      injection_rows=$(wc -l < "$evidence/sampler-$sampler_name.tsv" | tr -d ' ')
      if [ "$injection_rows" -ge 2 ]; then
        break
      fi
      sleep 0.005
      injection_tries=$((injection_tries + 1))
    done
    if [ "$injection_rows" -lt 2 ]; then
      printf 'injected_sampler=%s\nresult=no_partial_rows\nrows=%s\n' \
        "$sampler_name" "$injection_rows" > "$evidence/sampler-$sampler_name.injection.log"
      exit 1
    fi
    spsql -qAt -d postgres -c "
      SELECT pg_terminate_backend(pid)
      FROM pg_stat_activity
      WHERE application_name = 'quota_capacity_sampler'
        AND datname = 'postgres';
    " > "$evidence/sampler-$sampler_name.injection.log" 2>&1
    injection_wait_tries=0
    while sampler_process_alive && [ "$injection_wait_tries" -lt 500 ]; do
      sleep 0.01
      injection_wait_tries=$((injection_wait_tries + 1))
    done
    if sampler_process_alive; then
      printf 'injected_sampler=%s\nresult=still_alive\n' \
        "$sampler_name" >> "$evidence/sampler-$sampler_name.injection.log"
      exit 1
    fi
    exit 0
  ) &
  sampler_injection_pid=$!
}

sampler_injection_wait() {
  if [ -z "${sampler_injection_pid:-}" ]; then
    return 0
  fi
  sampler_injection_check_name=$sampler_injection_name
  set +e
  wait "$sampler_injection_pid" 2>/dev/null
  sampler_injection_rc=$?
  set -e
  sampler_injection_pid=""
  if [ "$sampler_injection_rc" -ne 0 ]; then
    log "injected sampler early exit setup failed for $sampler_injection_check_name"
    tail -n 120 "$evidence/sampler-$sampler_injection_check_name.injection.log" >&2 || true
    exit 1
  fi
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

sampler_start 'admission-measured' 0.02
sampler_wait_ready 'admission-measured'
begin_interval 'admission_measured'
inject_sampler_early_exit 'admission-measured'
run_pgbench 'admission-measured' 'pgbench_admit.sql' "$MEASURED_OPS"
sampler_injection_wait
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

sampler_start 'lookup-measured' 0.002
sampler_wait_ready 'lookup-measured'
begin_interval 'lookup_measured'
inject_sampler_early_exit 'lookup-measured'
run_pgbench 'lookup-measured' 'pgbench_lookup.sql' "$LOOKUP_MEASURED"
sampler_injection_wait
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
