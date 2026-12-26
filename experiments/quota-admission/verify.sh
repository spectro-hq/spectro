#!/bin/sh
set -eu
set -o pipefail

work=$(mktemp -d /tmp/quota-admission-db.XXXXXX)
server_started=false
cleanup() {
  if [ "$server_started" = true ]; then
    pg_ctl -D "$work/db" -m fast -w stop >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT HUP INT TERM

mkdir "$work/socket"
initdb -D "$work/db" -A trust --locale=C >/dev/null
pg_ctl -D "$work/db" -o "-k $work/socket -h ''" -l "$work/postgres.log" -w start >/dev/null
server_started=true
export PGHOST="$work/socket" PGUSER=postgres PGDATABASE=postgres

createdb fixture
psql -X -d fixture -c 'SHOW server_version;'
psql -X -d fixture -f schema.sql
psql -X -d fixture -f admission.sql
psql -X -d fixture -f recovery.sql
psql -X -d fixture -f fixtures.sql
psql -X -d fixture -f seed.sql
psql -X -d fixture -f test_basic.sql

# Dedicated isolated database with four scopes across two projects and two
# environments for scope-mapping and cross-tenant recovery controls.
createdb mapping
psql -X -d mapping -f schema.sql
psql -X -d mapping -f admission.sql
psql -X -d mapping -f recovery.sql
psql -X -d mapping -f fixtures.sql
psql -X -d mapping -f mapping_seed.sql
psql -X -d mapping -f test_mapping_setup.sql
psql -X -d mapping -f test_mapping_recovery.sql
# Real executable-role controls for visibility permissions and isolation.
psql -X -d mapping -f test_caller.sql

# Same submission: two independent sessions and roles meet the registry lock.
psql -XqAt -d fixture -c "SET ROLE quota_caller; SELECT quota.admit_fixture('same_race', 'key_race', '2026-01-10 00:00:00+00', 60000, 400);" >"$work/same-a" &
pid_a=$!
sleep 0.05
psql -XqAt -d fixture -c "SET ROLE quota_caller; SELECT quota.admit_fixture('same_race', 'key_race', '2026-01-10 00:00:00+00', 60000, 0);" >"$work/same-b" &
pid_b=$!
wait "$pid_a"
wait "$pid_b"
test "$(grep -h '"status": "owner"' "$work/same-a" "$work/same-b" | wc -l)" -eq 1
test "$(grep -h '"status": "admission_in_progress"' "$work/same-a" "$work/same-b" | wc -l)" -eq 1
printf '%s\n' 'ok - concurrent identical submission has one owner and one in-progress caller'

# Different submissions: eight independent sessions contend for a four-event month.
pids=''
for i in 0 1 2 3 4 5 6 7; do
  psql -XqAt -d fixture -c "SET ROLE quota_caller; SELECT quota.admit_fixture('atomic_$i', 'key_atomic', '2026-01-10 00:00:00+00');" >"$work/atomic-$i" &
  pids="$pids $!"
done
for pid in $pids; do wait "$pid"; done
test "$(grep -h '"status": "owner"' "$work"/atomic-* | wc -l)" -eq 4
test "$(grep -h '"status": "rate_limited"' "$work"/atomic-* | wc -l)" -eq 4
printf '%s\n' 'ok - concurrent distinct submissions stop atomically at the monthly candidate'

if psql -XqAt -d fixture -c 'SET ROLE quota_caller; SELECT * FROM quota.event_index;' >"$work/denied.out" 2>"$work/denied.err"; then
  printf '%s\n' 'quota_caller unexpectedly read a private table' >&2
  exit 1
fi
grep -q 'permission denied' "$work/denied.err"
printf '%s\n' 'ok - executable role cannot read private identity tables directly'

psql -X -d fixture -f test_advanced.sql
psql -X -d fixture -f test_callbacks.sql

current_policy=$(psql -XqAt -d fixture -c "SELECT doc -> 'currentPolicy' ->> 'text' FROM quota.fixture_input")
current_signature=$(psql -XqAt -d fixture -c "SELECT doc -> 'currentPolicy' ->> 'signature' FROM quota.fixture_input")
old_policy=$(psql -XqAt -d fixture -c "SELECT doc -> 'oldPolicy' ->> 'text' FROM quota.fixture_input")
old_signature=$(psql -XqAt -d fixture -c "SELECT doc -> 'oldPolicy' ->> 'signature' FROM quota.fixture_input")
known_v1_input=$(psql -XqAt -d fixture -c "SELECT answer ->> 'input' FROM quota.fixture_input, jsonb_array_elements(doc -> 'knownAnswers') answer WHERE (answer ->> 'version')::int = 1")
known_v1_tag=$(psql -XqAt -d fixture -c "SELECT answer ->> 'tag' FROM quota.fixture_input, jsonb_array_elements(doc -> 'knownAnswers') answer WHERE (answer ->> 'version')::int = 1")
known_v2_input=$(psql -XqAt -d fixture -c "SELECT answer ->> 'input' FROM quota.fixture_input, jsonb_array_elements(doc -> 'knownAnswers') answer WHERE (answer ->> 'version')::int = 2")
known_v2_tag=$(psql -XqAt -d fixture -c "SELECT answer ->> 'tag' FROM quota.fixture_input, jsonb_array_elements(doc -> 'knownAnswers') answer WHERE (answer ->> 'version')::int = 2")

manifest() {
  psql -XqAt -d "$1" -c "COPY (SELECT quota.manifest_rows('$2')) TO STDOUT" | sha256sum | cut -d' ' -f1
}
before=$(manifest fixture complete)
archive="$work/quota-fixture.dump"
pg_dump -Fc -d fixture -f "$archive" -T quota.fixture_input -T quota.fixtures
printf 'pg_dump archive bytes: %s\n' "$(wc -c <"$archive")"
if pg_restore --list "$archive" | grep -q 'fixture_input\|quota.fixtures'; then
  printf '%s\n' 'external fixtures or recovery policy leaked into archive' >&2
  exit 1
fi
createdb recovered
pg_restore --exit-on-error --single-transaction -d recovered "$archive"
after=$(manifest recovered complete)
test "$before" = "$after"
printf 'ok - deterministic database manifest survives real pg_dump/pg_restore: %s\n' "$after"

for fault in missing_link missing_identity lost_uncertainty renewed_anchor; do
  fault_hash=$(manifest recovered "$fault")
  test "$fault_hash" != "$before"
  printf 'ok - recovery projection detects %s: %s\n' "$fault" "$fault_hash"
done
test "$(manifest recovered complete)" = "$before"
printf '%s\n' 'ok - fault projections never mutate restored rows'

psql -XqAt -d recovered -f fixtures.sql >/dev/null
psql -XqAt -d recovered -c 'UPDATE quota.scope_recovery SET is_open = false;'

if psql -XqAt -d recovered \
  -v ON_ERROR_STOP=1 -v old_policy="$old_policy" -v old_signature="$old_signature" \
  -f test_stale_policy.sql \
  >"$work/stale.out" 2>"$work/stale.err"; then
  printf '%s\n' 'stale recovery policy unexpectedly reopened backup' >&2
  exit 1
fi
if ! grep -q 'stale_policy' "$work/stale.err"; then
  printf '%s\n' 'stale-policy control failed with an unexpected error:' >&2
  command cat "$work/stale.err" >&2
  exit 1
fi
printf '%s\n' 'ok - independent minimum revision rejects correctly signed old policy'

if psql -XqAt -d recovered \
  -v ON_ERROR_STOP=1 -v current_policy="$current_policy" \
  -f test_tampered_policy.sql \
  >"$work/tampered.out" 2>"$work/tampered.err"; then
  printf '%s\n' 'tampered recovery policy unexpectedly authenticated' >&2
  exit 1
fi
if ! grep -q 'policy_authentication_failed' "$work/tampered.err"; then
  printf '%s\n' 'tampered-policy control failed with an unexpected error:' >&2
  command cat "$work/tampered.err" >&2
  exit 1
fi
printf '%s\n' 'ok - modified recovery policy fails authentication'

psql -X -d recovered \
  -v current_policy="$current_policy" -v current_signature="$current_signature" \
  -v known_v1_input="$known_v1_input" -v known_v1_tag="$known_v1_tag" \
  -v known_v2_input="$known_v2_input" -v known_v2_tag="$known_v2_tag" \
  -f test_restore.sql
psql -X -d fixture -f test_source_retirement.sql

psql -X -d fixture -c "SELECT
  (SELECT count(*) FROM quota.event_index) AS identities,
  (SELECT count(*) FROM quota.event_links) AS links,
  (SELECT count(*) FROM quota.cycles) AS cycles,
  (SELECT count(*) FROM quota.attempts) AS attempts,
  (SELECT count(*) FILTER (WHERE state = 'uncertain') FROM quota.cycles) AS uncertain_cycles,
  pg_total_relation_size('quota.event_index') AS identity_bytes,
  pg_total_relation_size('quota.event_links') AS link_bytes;"
printf '%s\n' 'PASS - all isolated synthetic quota admission and recovery checks passed'

cleanup
server_started=false
trap - EXIT HUP INT TERM
