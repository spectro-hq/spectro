# Offline synthetic quota capacity measurement

This directory is an **isolated, non-deployed experiment** for issue #22, implementing the
[offline quota capacity measurement method](../../docs/architecture/QUOTA_CAPACITY_METHOD_2026-12.md)
against the unchanged text-scope prototype in [`experiments/quota-admission`](../quota-admission).
It is offline synthetic evidence for the prototype ledger only; it is not C0 acceptance, a
production budget, a capacity ceiling, or authorization for PR2, retention, enforcement, online
shadow, deployment, or registration. ADR-067 remains **Proposed**.

Observed run results, raw evidence, retained failures, cleanup evidence, and reproducible commands
are recorded in [RESULTS.md](RESULTS.md) and
[the committed sampler-lifecycle full-run evidence](evidence/2026-12-27-sampler-lifecycle/)
(earlier pre-QA-fix, QA-fix, QA-followup and sampler-stability runs are preserved at
`evidence/2026-12-26-full/`, `evidence/2026-12-26-qa-fixes/`, `evidence/2026-12-26-qa-followup/` and
`evidence/2026-12-27-sampler-stability/`; see [`evidence/README.md`](evidence/README.md)). A
decision-oriented summary is in the
[capacity probe document](../../docs/architecture/QUOTA_CAPACITY_PROBE_2026-12.md).

Independent QA reproduced the committed capacity evidence at `ea247cc`: the full profile passed,
guard tests passed `21/21`, smoke runs passed `5/5`, concurrency regressions passed `3/3`, and
both sampler early-exit phases retained partial evidence. This is single-host, isolated synthetic
prototype evidence, not production evidence and not a coordinator self-verification run. Independent
QA at `6eb3b77` verified the three metering fixes (combined WAL interval rate recomputation,
after-load/after-lookup storage snapshot ordering, and `event_store` breakdown completeness); the
original intermittent flake was not uniquely root-caused. C0 owner acceptance, intended-host C1,
cross-domain/cross-store C3 recovery, managed-key custody/service, and owner-approved budgets/RPO/
RTO remain open. Later local follow-up added a 22nd guard test for failure terminal diagnostics;
the `21/21` result above is the independent QA count at `ea247cc`.

## What is measured

- **Synthetic workload** generated from deterministic protocol-valid events (validated with
  `@spectro/protocol` `validateEvent`/`validateEnvelope` and its byte bounds) using seed
  `20261226`. Three tenants share skewed traffic: `prj_capacity_alpha` (heavy, 100,000 identities),
  `prj_capacity_beta` (medium, 21,000 identities with 20 overlapping batches), and
  `prj_capacity_gamma` (light, 6,100 identities with small envelopes, pending attempts, three
  uncertain outcomes, and definitive release/retry). The 100-item envelopes are 128 KiB canonical
  each; small envelopes are 16 KiB. A single shared event UUID appears in all three tenants to
  verify scoped identity independence.
- **Admission transactions** through the prototype `quota.admit`/`quota.finish_attempt` functions
  as the unprivileged `capacity_runner` role, driven concurrently by `pgbench` (4 clients, 2
  threads, Unix socket), with 5 warm-up operations per client excluded from latency summaries.
  Measured phase: 2,628 admission transactions across 1,299 submissions and 1,303 cycles.
- **Processor identity lookups** separately through a read-only capacity query that batch-checks
  100 events per request against `quota.event_index` with exact digest and `first_ms` presence,
  driven by `pgbench` with 5 warm-up lookups per client. Measured phase: 1,280 lookups. This is a
  synthetic read-only lookup boundary, not the production processor or the prototype's
  `processor_apply` write path; `event_store` stays empty so ClickHouse payload storage is not
  conflated with the quota ledger.
- **Storage** for identities, links, reservations, attempts, policy state and the empty
  `event_store` placeholder, with table bytes and index bytes reported separately (per-row fixed
  costs and summary explicitly list policy state 204,800 B and empty `event_store` 16,384 B),
  before churn,
  after 5,000 tombstone updates across tenants, after `VACUUM (ANALYZE)`, and after
  `VACUUM (FULL, ANALYZE)`. Pending and uncertain identities/cycles/attempts remain in the measured
  set and are also broken out by state and `pg_column_size` tuple bytes.
- **WAL** per interval using `pg_current_wal_lsn()` advance as the primary generated-WAL measure
  and `pg_stat_wal` deltas alongside it, with a forced stats flush and short settle before each
  snapshot. Intervals cover warm-up/measured admission, analyze-before-lookup, warm-up/measured
  lookup, storage/verification overhead, churn, vacuum, backup dump, and target restore; the
  residual snapshot gap is reported explicitly.
- **Protected synthetic backup and parallel restore**: `pg_dump -Fc -n quota` (archive mode 600 in
  a mode-700 directory, SHA-256 recorded, TOC checked for no capacity harness objects), restored
  with `pg_restore --exit-on-error -j 2` into a separate fresh `initdb` cluster in the same
  disposable container while the source cluster is retained. Peak combined storage is sampled
  during restore; deterministic manifest hashes, state summaries, row counts, integrity faults and
  recovery state are compared afterward.
- **Arithmetic scenarios** for one-month measured and twelve-month extrapolated identity/link
  growth, adding measured ledger, WAL, backup archive, restore target and parallel-restore peak
  storage where supported, with explicit missing-input labels. The 30-day payload retention model
  is not applied to identity deletion.

## Run

Prerequisites:

- repository dependencies installed;
- Bash (`/usr/bin/env bash`) and Node.js 22.12 or newer;
- Docker with the local `postgres:18-alpine` image already present (the runner inspects it and
  never pulls);
- no database credentials, external services, or host mounts.

From the repository root:

```sh
./experiments/quota-capacity/run.sh
```

The command builds the existing `@spectro/protocol` package, generates deterministic synthetic
workload files on the host, streams them into a fresh container through stdin, runs every state,
churn, backup, restore and cleanup assertion, models the raw observations, and writes evidence
under a unique `.local/quota-capacity/<UTC timestamp>-XXXXXX/` directory (ignored by git). It
prints `summary.md` and the retained evidence path. The committed sampler-lifecycle evidence in
[`evidence/2026-12-27-sampler-lifecycle`](evidence/2026-12-27-sampler-lifecycle) is a copy of one
full rerun; the earlier `evidence/2026-12-26-full`, `evidence/2026-12-26-qa-fixes`,
`evidence/2026-12-26-qa-followup` and `evidence/2026-12-27-sampler-stability` runs remain
untouched, with provenance in [`evidence/README.md`](evidence/README.md).

`QUOTA_CAPACITY_OUT` may name a new path or an existing **empty** directory. The runner refuses a
non-empty or non-directory output path with exit status 2 before generating workload, building,
or contacting Docker, and never clears or modifies an existing output directory. Occupancy is
atomic: a new path is created with exclusive `mkdir`, and both new and existing empty directories
are then claimed with an exclusive `.quota-capacity-run-claim` lock directory created by `mkdir`
(released on exit); `raw/` is reserved immediately after the claim before any evidence is written.
Two concurrent runs targeting the same output path therefore cannot both proceed: one wins the
atomic claim, and the other is explicitly rejected with exit status 2 before touching the
directory or its evidence.
Reusing a successful output directory for a later failing run (or a failed directory for a later
successful run) is likewise rejected without merging `raw/`, overwriting artifacts, or leaving
stale `PASS`/`FAILURE`/`summary.md`/`model.json`/`failure.json` files; the guard tests cover
user-file, success→failure, failure→success, and simultaneous same-path concurrency cases.

Failure paths also retain evidence: `verify-capacity.sh` stops any active sampler and both
clusters, writes an explicit `FAILURE` marker (`failure=true`, `status=failed`, `exit_code`,
`stage`, `failed_at_utc`), exports the full partial evidence directory as an archive, and removes
only its own runtime directory while preserving the nonzero exit status. `run.sh` extracts the
partial archive into the host `raw/` directory on failure, records `failure.json`
(`status: "failed"`, exit code, archive/extraction/marker flags, message), records `cleanup.json`
and returns nonzero without running the success model. The test-only
`QUOTA_CAPACITY_FAIL_AT=before_churn` (or `before_restore`) injection exits 42 after the admission
and lookup samples/snapshots have been generated; the guard test uses it to prove raw pgbench
logs, sampler TSVs, WAL/storage snapshots, `outcomes.csv`, `raw/FAILURE` and `failure.json` remain
on the host and the container and temporary workspace are still cleaned up. On container failure,
`run.sh` prints the controlled `raw/FAILURE` marker and any `raw/sampler-*.failure` diagnostic files
directly to stderr instead of an arbitrary `container.log` tail, so the key sampler failure headline
is visible without dumping unrelated initdb/assertion/log content; the original `container.log` and
all `raw/` files remain retained unchanged and the nonzero exit status is preserved.

Model interpretation failures are diagnosable rather than silent: `run.sh` captures the model exit
code, writes `failure.json` with `stage: "model"`, exit code, log names and message, prints
`model.stderr.log` (and non-empty `model.stdout.log`) to stderr, retains raw evidence and model logs,
and exits with the model's code. `model.mjs` still rejects empty, missing or malformed sampler TSV
files (never synthesizing rows) with the file path, error-file path and collected error-byte count.
Sampling uses one persistent `psql -XqAt` session per measured phase running `sampler.sql` with
`\watch` (20 ms for admission, 2 ms for lookup) after a backend-readiness handshake; this replaces
per-iteration `psql` process startup that could lose the race with a very short smoke lookup.
Sampler lifecycle is checked explicitly: each phase writes `sampler-<name>.lifecycle.log`, and
`sampler_stop` accepts only an intentional SIGTERM stop with exit status 143 and an empty stderr
log. A sampler that exits early, exits with an unexpected status, writes stderr, cannot be
signalled, or is stopped from an invalid lifecycle state causes `sampler-<name>.failure` and a
nonzero exit with the original partial TSV/stderr/lifecycle evidence preserved in the failure
archive. The test-only `QUOTA_CAPACITY_SAMPLER_FAIL_AT=admission-measured` (or
`lookup-measured`) injection deterministically terminates the PostgreSQL sampler backend after at
least two real sampler rows appear during pgbench, exercising this early-exit path without
fabricating samples. Storage-snapshot ordering validation reports separate lower-bound and
upper-bound errors.

For development-only faster iteration the generator also supports `QUOTA_CAPACITY_PROFILE=smoke`;
smoke results are not capacity evidence and are not the committed run. The full profile is the
default and is what must be reproduced for review.

The container uses:

- `--network none`, `--rm`, `--read-only`, and a temporary `noexec` `/tmp` tmpfs (6 GiB);
- 2 CPUs, 4 GiB memory, a PID limit of 256, dropped capabilities, `no-new-privileges`, user
  `postgres`;
- no host bind mounts, published ports, external volumes, or credentials;
- PostgreSQL 18.6 from local `postgres:18-alpine` with two fresh `initdb -A trust --locale=C`
  clusters (source and restore target) on private Unix sockets;
- deterministic workload inputs in a separate `capacity` schema excluded from the quota-only
  archive; all quota DDL/function files are the unchanged
  [`quota-admission`](../quota-admission) prototype files.

The runner rejects `DOCKER_HOST`/`DOCKER_CONTEXT` overrides before any Docker call and records
container removal and temporary-work-directory removal in `cleanup.json`. It never prunes, stops,
or deletes other Docker resources.

## Verification before timing is reported

`capacity_state.sql` runs after the measured workload and before churn/backup/restore/evidence
emission; a failure after this point still exports the already generated samples and snapshots
with a `FAILURE` marker, not a `PASS` marker. It checks the full expected state against the deterministic plan derived by the
generator (row counts, per-project submission/cycle/attempt/identity/link/usage states,
outcome/status counts, pending leases, sticky uncertain cycles), prototype project/scope integrity
faults, cross-tenant isolation (including a shared UUID with distinct scoped digests and
cross-tenant/cross-environment lookup returning zero), overlap first-admission preservation and
links, duplicate success without extra cycles, release/retry anchors and links, and that
`capacity_runner` cannot directly read private quota tables. The host model only builds evidence
and model outputs after the container's `PASS` marker and re-verifies pgbench counts, manifest
equality, restored state equality and expected sample sizes.

The measurement policy uses the approved 100,000-event/250 MiB monthly inputs per project with a
synthetic wide-burst measurement profile (1,000,000 event capacity/refill and 1 GiB byte
capacity/refill) so admission latency is not dominated by the unapproved candidate-A burst
limiter. No production burst, monthly entitlement, or capacity ceiling is selected.

## Boundaries and non-claims

This is single-host, single-container, synthetic PostgreSQL prototype evidence only. It does not
measure or establish:

- representative ClickHouse payload storage, merges, physical TTL, or a fixed wire-to-disk ratio;
  `event_store` is an empty synthetic placeholder;
- production ingestion, API, processor, JetStream, SDK/CORS, usage API, Console, notifications,
  KMS/managed keys, custody, or erasure;
- intended-host C1 hardware/filesystem/network behavior, multi-host contention, connection-pool
  saturation, multiple concurrency levels, or long-running load;
- independent failure-domain recovery, cross-store PostgreSQL/ClickHouse/JetStream checkpoint
  recovery (C3), or production RPO/RTO; source and target share one container/host;
- identity retention or deletion policy: the 30-day model is payload visibility only and the
  twelve-month arithmetic assumes no identity/link deletion;
- C0 owner acceptance/completion, owner budget acceptance, intended-host C1, cross-domain
  cross-store C3 recovery, managed-key custody/service, PR2, online shadow, enforcement, retention
  activation, deployment, or registration. (Independent QA reproduced the offline synthetic
  capacity evidence at `ea247cc`; that does not satisfy these remaining gates.)

Latency numbers are local Unix-socket measurements under one synthetic wide-burst profile and one
concurrency level; they are not production capacity or latency forecasts. `pgbench` records
integer-microsecond transaction latency, so very fast samples can round to `0 us` at the
clock-resolution floor. Zero-microsecond samples are retained as valid lower-bound observations,
not dropped: `min_us`/`mean_us` can be slightly understated and sub-millisecond percentiles are
resolution-limited; the values are wall-clock local-socket measurements, not CPU time. Evidence
records `zero_us_count`/`zero_us_fraction` and `latency.method.zero_us_note`. See
[RESULTS.md](RESULTS.md) for observed values, retained failures, and the full limitation list.
