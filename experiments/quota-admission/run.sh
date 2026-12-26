#!/usr/bin/env bash
set -euo pipefail

prototype=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH= cd -- "$prototype/../.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/quota-admission-input.XXXXXX")
cleanup() {
  rm -rf "$work"
}
trap cleanup EXIT HUP INT TERM

# Use the repository validator without changing package/workspace configuration.
cd "$root"
pnpm --filter @spectro/protocol build
docker image inspect postgres:18-alpine >/dev/null
node "$prototype/generate-fixtures.mjs" >"$work/fixtures.json"

tar -cf - \
  -C "$prototype" \
  schema.sql admission.sql recovery.sql fixtures.sql seed.sql \
  test_basic.sql test_admission_regressions.sql test_advanced.sql test_callbacks.sql test_restore.sql test_source_retirement.sql \
  test_stale_policy.sql test_tampered_policy.sql \
  mapping_seed.sql test_mapping_setup.sql test_mapping_recovery.sql test_caller.sql test_restore_permissions.sql verify.sh \
  -C "$work" fixtures.json |
  docker run --rm -i --network none --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,size=1g \
    --cpus=2 --memory=1g --pids-limit=128 \
    --cap-drop ALL --security-opt no-new-privileges \
    --user postgres --entrypoint sh postgres:18-alpine -eu -c '
      work=$(mktemp -d /tmp/quota-admission-run.XXXXXX)
      tar -xf - -C "$work"
      cd "$work"
      exec sh ./verify.sh
    '
