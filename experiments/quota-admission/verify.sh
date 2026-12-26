#!/bin/sh
set -eu
set -o pipefail

work=$(mktemp -d /tmp/quota-admission-db.XXXXXX)
server_started=false
cross_started=false
cleanup() {
  if [ "$cross_started" = true ]; then
    pg_ctl -D "$work/cross/db" -m fast -w stop >/dev/null 2>&1 || true
  fi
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
psql -X -d fixture -f test_admission_regressions.sql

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
acl_snapshot() {
  psql -XqAt -d "$1" -c "
    SELECT line FROM (
      SELECT 'schema|' || n.nspname || '|' || coalesce(n.nspacl::text, '<default>') AS line
      FROM pg_namespace n
      WHERE n.nspname = 'quota'
      UNION ALL
      SELECT 'function|' || p.proname || '(' || pg_get_function_identity_arguments(p.oid)
        || ')|definer=' || p.prosecdef::text
        || '|config=' || coalesce(p.proconfig::text, '<none>')
        || '|acl=' || coalesce(p.proacl::text, '<default>')
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'quota'
      UNION ALL
      SELECT 'table|' || c.relname || '|acl=' || coalesce(c.relacl::text, '<default>')
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'quota' AND c.relkind IN ('r', 'p')
      UNION ALL
      SELECT 'default_acl|' || d.defaclobjtype::text || '|' || coalesce(d.defaclacl::text, '<default>')
      FROM pg_default_acl d
      JOIN pg_namespace n ON n.oid = d.defaclnamespace
      WHERE n.nspname = 'quota'
    ) rows
    ORDER BY line" | sha256sum | cut -d' ' -f1
}

# Mapping dump/restore: verify closed-scope isolation, caller controls, and
# ACL preservation. The archive excludes external fixture tables; fixtures.sql
# is reloaded after restore as in the fixture path.
mapping_before=$(manifest mapping complete)
mapping_acl_before=$(acl_snapshot mapping)
mapping_functions=$(psql -XqAt -d mapping -c "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'quota'")
mapping_domain_tables=$(psql -XqAt -d mapping -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'quota' AND c.relkind IN ('r', 'p') AND c.relname NOT IN ('fixture_input', 'fixtures')")
test "$(psql -XqAt -d mapping -c "SELECT count(*) FROM quota.scope_recovery WHERE is_open")" -eq 0
mapping_archive="$work/quota-mapping.dump"
pg_dump -Fc -d mapping -f "$mapping_archive" -T quota.fixture_input -T quota.fixtures
printf 'pg_dump mapping archive bytes: %s\n' "$(wc -c <"$mapping_archive")"
if pg_restore --list "$mapping_archive" | grep -qE '^[0-9]+; [0-9]+ [0-9]+ TABLE (DATA )?quota (fixture_input|fixtures) '; then
  printf '%s\n' 'external fixtures leaked into mapping archive' >&2
  exit 1
fi
createdb mapping_restored
pg_restore --exit-on-error --single-transaction -d mapping_restored "$mapping_archive"
test "$(psql -XqAt -d mapping_restored -c "SELECT (to_regclass('quota.fixture_input') IS NULL AND to_regclass('quota.fixtures') IS NULL)::text")" = true
printf '%s\n' 'ok - mapping archive excludes external fixture tables'
test "$(psql -XqAt -d mapping_restored -c "SELECT count(*) FROM quota.scope_recovery WHERE is_open")" -eq 0
test "$(manifest mapping_restored complete)" = "$mapping_before"
printf 'ok - mapping manifest survives real pg_dump/pg_restore with all scopes closed: %s\n' "$mapping_before"
psql -XqAt -d mapping_restored -f fixtures.sql >/dev/null
test "$(acl_snapshot mapping_restored)" = "$mapping_acl_before"
printf 'ok - mapping schema, function, table and default ACLs survive dump/restore: %s\n' "$mapping_acl_before"
test "$(psql -XqAt -d mapping_restored -c "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'quota'")" -eq "$mapping_functions"
test "$(psql -XqAt -d mapping_restored -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'quota' AND c.relkind IN ('r', 'p') AND c.relname NOT IN ('fixture_input', 'fixtures')")" -eq "$mapping_domain_tables"
psql -X -d mapping_restored -f test_caller.sql
test "$(manifest mapping_restored complete)" = "$mapping_before"
printf '%s\n' 'ok - restored mapping caller controls preserve mapping rows'
psql -X -d mapping_restored -f test_restore_permissions.sql
test "$(acl_snapshot mapping_restored)" = "$mapping_acl_before"
test "$(manifest mapping_restored complete)" = "$mapping_before"
printf '%s\n' 'ok - restored mapping permission probes leave mapping rows and quota ACLs unchanged'
test "$(psql -XqAt -d mapping_restored -c "SELECT count(*) FROM pg_roles WHERE rolname IN ('quota_unauthorized', 'quota_schema_probe')")" -eq 0
printf '%s\n' 'ok - synthetic permission probe roles were rolled back'

source_open=$(psql -XqAt -d fixture -c "SELECT count(*) FROM quota.scope_recovery WHERE is_open")
test "$source_open" -gt 0
before=$(manifest fixture complete)
archive="$work/quota-fixture.dump"
pg_dump -Fc -d fixture -f "$archive" -T quota.fixture_input -T quota.fixtures
printf 'pg_dump archive bytes: %s\n' "$(wc -c <"$archive")"
if pg_restore --list "$archive" | grep -qE '^[0-9]+; [0-9]+ [0-9]+ TABLE (DATA )?quota (fixture_input|fixtures) '; then
  printf '%s\n' 'external fixtures or recovery policy leaked into archive' >&2
  exit 1
fi
createdb recovered
pg_restore --exit-on-error --single-transaction -d recovered "$archive"
after=$(manifest recovered complete)
test "$before" = "$after"
printf 'ok - deterministic database manifest survives real pg_dump/pg_restore: %s\n' "$after"
test "$(psql -XqAt -d recovered -c "SELECT (to_regclass('quota.fixture_input') IS NULL AND to_regclass('quota.fixtures') IS NULL)::text")" = true
printf '%s\n' 'ok - fixture archive excludes external fixture tables'

for fault in missing_link missing_identity lost_uncertainty renewed_anchor; do
  fault_hash=$(manifest recovered "$fault")
  test "$fault_hash" != "$before"
  printf 'ok - recovery projection detects %s: %s\n' "$fault" "$fault_hash"
done
test "$(manifest recovered complete)" = "$before"
printf '%s\n' 'ok - fault projections never mutate restored rows'

# Negative control: raw restore preserves scope_recovery.is_open from the
# archive. There is no automatic close-on-restore; this fixture was dumped
# with open scopes and caller visibility is live before any explicit closure.
raw_open=$(psql -XqAt -d recovered -c "SELECT count(*) FROM quota.scope_recovery WHERE is_open")
test "$raw_open" -eq "$source_open"
test "$raw_open" -gt 0
printf 'ok - raw pg_restore preserves %s open scopes without automatic closure\n' "$raw_open"
raw_visible=$(psql -XqAt -d recovered -c "SET ROLE quota_caller; SELECT quota.visible_count('prj_history', 'production', 1769817605000);")
test "$raw_visible" -eq 1
printf 'ok - raw restored open scope exposes %s event to quota_caller before explicit closure\n' "$raw_visible"

# Explicit harness/operator mitigation, not a claim of automatic safe defaults.
psql -XqAt -d recovered -c 'UPDATE quota.scope_recovery SET is_open = false;' >/dev/null
test "$(psql -XqAt -d recovered -c "SELECT count(*) FROM quota.scope_recovery WHERE is_open")" -eq 0
printf '%s\n' 'ok - explicit manual harness closure closes restored scopes (not automatic default-safe)'
psql -XqAt -d recovered -f fixtures.sql >/dev/null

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

# Cross-cluster role absence: quota_caller is cluster-global and is not in
# pg_dump. This uses a second fresh initdb cluster inside the same disposable
# container (separate PGDATA/socket, no shared catalogs) to reproduce a restore
# into a cluster without that role. It is not an independent container, host,
# or failure domain.
mkdir "$work/cross" "$work/cross/socket"
initdb -D "$work/cross/db" -A trust --locale=C >/dev/null
pg_ctl -D "$work/cross/db" -o "-k $work/cross/socket -h ''" -l "$work/cross/postgres.log" -w start >/dev/null
cross_started=true
cross_psql() {
  PGHOST="$work/cross/socket" psql "$@"
}
cross_createdb() {
  PGHOST="$work/cross/socket" createdb "$1"
}
test "$(cross_psql -XqAt -d postgres -c "SELECT count(*) FROM pg_roles WHERE rolname = 'quota_caller'")" -eq 0
cross_createdb cross_missing_role
if PGHOST="$work/cross/socket" pg_restore --exit-on-error --single-transaction -d cross_missing_role "$mapping_archive" >"$work/cross-missing.out" 2>"$work/cross-missing.err"; then
  printf '%s\n' 'mapping restore without quota_caller unexpectedly succeeded' >&2
  exit 1
fi
grep -q 'role "quota_caller" does not exist' "$work/cross-missing.err"
test "$(cross_psql -XqAt -d cross_missing_role -c "SELECT count(*) FROM pg_namespace WHERE nspname = 'quota'")" -eq 0
test "$(cross_psql -XqAt -d cross_missing_role -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'quota'")" -eq 0
printf '%s\n' 'ok - cross-cluster mapping restore without quota_caller fails closed and rolls back atomically'

cross_createdb cross_partial_mapping
set +e
PGHOST="$work/cross/socket" pg_restore -d cross_partial_mapping "$mapping_archive" >"$work/cross-partial-mapping.out" 2>"$work/cross-partial-mapping.err"
cross_rc=$?
set -e
test "$cross_rc" -ne 0
grep -q 'role "quota_caller" does not exist' "$work/cross-partial-mapping.err"
grep -q 'errors ignored on restore' "$work/cross-partial-mapping.err"
test "$(cross_psql -XqAt -d cross_partial_mapping -c "SELECT count(*) FROM pg_namespace WHERE nspname = 'quota'")" -eq 1
test "$(cross_psql -XqAt -d cross_partial_mapping -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'quota' AND c.relkind IN ('r', 'p')")" -eq "$mapping_domain_tables"
test "$(cross_psql -XqAt -d cross_partial_mapping -c "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'quota'")" -eq "$mapping_functions"
test "$(cross_psql -XqAt -d cross_partial_mapping -c "SELECT count(*) FROM quota.scope_recovery WHERE is_open")" -eq 0
test "$(cross_psql -XqAt -d cross_partial_mapping -c "SELECT has_schema_privilege('public', 'quota', 'USAGE')::text")" = false
test "$(cross_psql -XqAt -d cross_partial_mapping -c "SELECT has_function_privilege('public', p.oid, 'EXECUTE')::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'quota' AND p.proname = 'visible_count'")" = true
test "$(cross_psql -XqAt -d cross_partial_mapping -c "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'quota' AND p.proacl IS NOT NULL")" -eq 0
printf 'observed partial mapping restore: exit=%s schema=1 tables=%s functions=%s open=0 schema_public_usage=false visible_count_public_execute=true\n' \
  "$cross_rc" "$mapping_domain_tables" "$mapping_functions"
printf '%s\n' 'ok - partial mapping restore without role is not atomic; ACL entries fall back to default PUBLIC execute'

cross_createdb cross_partial_fixture
set +e
PGHOST="$work/cross/socket" pg_restore -d cross_partial_fixture "$archive" >"$work/cross-partial-fixture.out" 2>"$work/cross-partial-fixture.err"
cross_rc=$?
set -e
test "$cross_rc" -ne 0
grep -q 'role "quota_caller" does not exist' "$work/cross-partial-fixture.err"
grep -q 'errors ignored on restore' "$work/cross-partial-fixture.err"
test "$(cross_psql -XqAt -d cross_partial_fixture -c "SELECT count(*) FROM quota.scope_recovery WHERE is_open")" -eq "$source_open"
test "$(cross_psql -XqAt -d cross_partial_fixture -c "SELECT quota.visible_count('prj_history', 'production', 1769817605000)")" -eq 1
test "$(cross_psql -XqAt -d cross_partial_fixture -c "SELECT has_function_privilege('public', p.oid, 'EXECUTE')::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'quota' AND p.proname = 'visible_count'")" = true
printf 'observed partial fixture restore: exit=%s open=%s visible_to_superuser=1 visible_count_public_execute=true\n' \
  "$cross_rc" "$source_open"
printf '%s\n' 'ok - partial fixture restore without role keeps open scopes and exposes an event before any closure'

PGHOST="$work/cross/socket" psql -Xq -d postgres -c 'CREATE ROLE quota_caller NOLOGIN;'
cross_createdb cross_provisioned
PGHOST="$work/cross/socket" pg_restore --exit-on-error --single-transaction -d cross_provisioned "$mapping_archive"
test "$(cross_psql -XqAt -d cross_provisioned -c "SELECT count(*) FROM quota.scope_recovery WHERE is_open")" -eq 0
test "$(cross_psql -XqAt -d cross_provisioned -c "SELECT count(*) FROM quota.event_index WHERE project LIKE 'prj_mapping_%'")" -eq 8
test "$(cross_psql -XqAt -d cross_provisioned -c "SET ROLE quota_caller; SELECT quota.visible_count('prj_mapping_alpha', 'production', 1769817605000);")" -eq 0
test "$(cross_psql -XqAt -d cross_provisioned -c "SELECT has_function_privilege('public', p.oid, 'EXECUTE')::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'quota' AND p.proname = 'visible_count'")" = false
PGHOST="$work/cross/socket" psql -XqAt -d cross_provisioned -f fixtures.sql >/dev/null
test "$(PGHOST="$work/cross/socket" acl_snapshot cross_provisioned)" = "$mapping_acl_before"
printf '%s\n' 'ok - pre-provisioning quota_caller permits atomic mapping restore on a fresh cluster with preserved ACLs'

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
cross_started=false
trap - EXIT HUP INT TERM
