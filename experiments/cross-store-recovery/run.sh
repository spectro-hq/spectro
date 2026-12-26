#!/usr/bin/env bash
set -euo pipefail

experiment=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH= cd -- "$experiment/../.." && pwd)

cd "$root"

if [ ! -d node_modules ]; then
  echo "Workspace dependencies are missing; run pnpm install --offline --frozen-lockfile first." >&2
  exit 1
fi

# Build only the existing real packages used by the offline fixture drivers.
pnpm --filter @spectro/protocol --filter @spectro/artifacts --filter @spectro/pipeline --filter @spectro/processor build

node "$experiment/run.mjs"
