# Issue #22 - Offline synthetic quota capacity probe

2026-12-27 · baseline `8815b8312d89c9e9d012f7c0b4b736d1a0dd4d75` plus sampler-stability,
sampler-lifecycle hardening and model-failure-diagnostics working-tree changes to
`verify-capacity.sh`, `model.mjs`, `model-validation.mjs` and `run.sh` (earlier runs are preserved
at `evidence/2026-12-26-full`, `evidence/2026-12-26-qa-fixes`, `evidence/2026-12-26-qa-followup`
and `evidence/2026-12-27-sampler-stability`) ·
[method](./QUOTA_CAPACITY_METHOD_2026-12.md) ·
[experiment README](../../experiments/quota-capacity/README.md) ·
[observed results](../../experiments/quota-capacity/RESULTS.md) ·
[raw sampler-lifecycle evidence](../../experiments/quota-capacity/evidence/2026-12-27-sampler-lifecycle/summary.md) ·
[evidence provenance](../../experiments/quota-capacity/evidence/README.md) ·
[ADR-067 (Proposed)](../adr/ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md)

**Status: offline synthetic prototype capacity evidence independently reproduced for the C0
capacity/probe scope; C0 owner acceptance and later gates remain open.** One full sampler-lifecycle
synthetic rerun passed all state, churn, backup, restore and cleanup assertions, with non-empty
persistent sampler observations, validated sampler lifecycle/exit status/stderr in both measured
phases, and a deterministic early-exit failure regression. That implementation run was
self-verification, not independent QA. Independent QA at `ea247cc` separately reproduced the
committed capacity evidence: full profile passed, guard suite `21/21`, smoke `5/5`, concurrency
regressions `3/3`, and both sampler early-exit phases retained partial evidence. Independent QA at
`6eb3b77` independently verified the three metering fixes (combined WAL interval rate
recomputation, after-load/after-lookup storage snapshot ordering, and `event_store` breakdown
completeness). The original intermittent flake was not uniquely root-caused. This reproduction is
single-host, isolated synthetic evidence, not production evidence; C0 owner acceptance, intended-host
C1 testing, cross-domain/cross-store C3 recovery, managed-key custody/service, and owner-approved
budgets/RPO/RTO remain open. No numeric production ceiling is selected, and no PR2, retention,
online shadow, enforcement, deployment, registration, or production capacity claim is made.
Earlier evidence directories remain untouched rather than being relabeled.

## What was measured

The experiment reuses the unchanged text-scope prototype (`schema.sql`, `admission.sql`,
`recovery.sql` from `experiments/quota-admission`) inside a fresh `--network none --read-only`
container: PostgreSQL 18.6 from local `postgres:18-alpine` (`sha256:6def1cb8d5ffa3443c527419cc13f395ab328c27bf90fcb1e80831aae4103bc3`),
2 CPUs, 4 GiB memory, 6 GiB `noexec` `/tmp` tmpfs, no host mounts or credentials. The generator
used seed `20261226` and protocol-validated synthetic events.

- **Skewed multi-tenant workload:** three projects (`prj_capacity_alpha` 100,000 identities;
  `prj_capacity_beta` 21,000 identities with 20 overlapping batches; `prj_capacity_gamma` 6,100
  identities with small envelopes, 2 pending cycles, 3 uncertain outcomes and 4 definitive
  release/retry cycles). The 100-item envelopes were 128 KiB canonical each; small envelopes were
  16 KiB. A shared event UUID appeared in every tenant with distinct scoped digests.
  - 1,299 submissions, 1,303 cycles, 1,304 attempts, 127,100 scoped identities, 128,500 links,
    128,100 charged items / 167,010,248 charged canonical bytes.
  - Verified state: cycles confirmed 1,294 / publishing 2 / uncertain 3 / released 4; attempts ack
    1,294 / refused 5 / uncertain 2 / stale_ack 1 / publishing 2; identities confirmed 126,600 /
    pending 200 / uncertain 300; links active 128,100 / released 400; `event_store` 0.
  - Verified before timing was reported: per-project counts, usage equality to non-released cycle
    reservations, empty prototype project/scope integrity faults, cross-tenant lookup returning
    zero, overlap first-admission preservation, duplicate-success idempotency, release/retry
    anchors and links, pending leases, sticky uncertainty and caller-role direct-read denial.
    Churn (5,000 tombstones) and both VACUUM stages rechecked unchanged state totals and integrity.
- **Admission transactions:** 2,648 operations (20 warm-up excluded; 2,628 measured) through the
  prototype's `quota.admit`/`quota.finish_attempt` as `capacity_runner`, driven by `pgbench` with
  4 clients / 2 threads on a Unix socket, using a synthetic wide-burst measurement profile with
  the approved 100,000-event/250 MiB monthly inputs.
- **Processor identity lookups:** 1,280 measured read-only batch lookups (20 warm-up excluded), 100
  events per lookup against `quota.event_index` with digest and `first_ms` checks. This is a
  synthetic capacity lookup boundary, not the production processor or `processor_apply`; the empty
  `event_store` avoids conflating ClickHouse payload storage with the quota ledger.
- **Storage, WAL, backup and parallel restore:** table and index sizes separately, before/after
  churn and `VACUUM (ANALYZE)` / `VACUUM (FULL, ANALYZE)`; WAL per interval by LSN advance with
  `pg_stat_wal` alongside; protected `pg_dump -Fc -n quota` archive (mode 600) and
  `pg_restore --exit-on-error -j 2` into a second fresh `initdb` cluster in the same container
  while retaining the source; sampled combined peak storage and manifest/state equality checks.

## Key offline observations

Latency is local Unix-socket `pgbench` latency under 4 clients / 2 threads and one synthetic
wide-burst profile; it is not production capacity or latency evidence.

| Measurement                         | Observed result                                                                                                                                                                                                                                                                    |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admission latency (2,628 measured)  | 8.66 s, 303.464/s; p50 7.732 ms, p95 31.959 ms, p99 50.347 ms, max 149.615 ms; 20 warm-up ops excluded; zero-microsecond samples 0/2,628                                                                                                                                           |
| Lookup latency (1,280 measured)     | 0.26 s, 4,923.077/s; p50 0.408 ms, p95 0.902 ms, p99 2.045 ms, max 48.759 ms; after explicit `ANALYZE` interval; zero-microsecond samples 3/1,280 (0.23%)                                                                                                                          |
| Lock waits / saturation (admission) | 428 samples: 394 with lock waiters, max 3 waiters; max 4 active clients vs 100 `max_connections` (4%, unsaturated); lookup 85 samples, 85 with active clients, zero lock waiters                                                                                                   |
| Compacted quota schema (127.1k IDs) | 58,499,072 bytes (55.789 MiB): 38,060,032 table + 20,439,040 index; identities 32,866,304; links 24,117,248                                                                                                                                                                        |
| Pre-maintenance (after load) schema | 96,919,552 bytes (92.430 MiB); after churn 97,665,024 bytes; after `VACUUM (ANALYZE)` 97,878,016 bytes (still ~1.67× compacted)                                                                                                                                                    |
| Admission WAL (full load, LSN)      | 156,909,784 bytes (149.641 MiB) LSN advance over 8.77 s; `pg_stat_wal` 155,171,457 bytes                                                                                                                                                                                           |
| Lookup WAL (1,280 lookups, LSN)     | 36,976 bytes (~29 bytes/request) after the pre-lookup after-load storage inspection; includes unlogged-progress commit records. Short `storage_after_load_inspection` interval reported LSN 0 vs delayed `pg_stat_wal` 771,812 bytes (async counter lag caveat)                    |
| `VACUUM (FULL)` WAL (LSN)           | 56,315,920 bytes (53.707 MiB) for the rewrite/compaction; recorded separately, not a routine step                                                                                                                                                                                  |
| Backup archive                      | 6,070,674 bytes (5.789 MiB), SHA-256 `4cfd900398f99b57d60545147bb3f150b004a6d33b429aea66af4e2835b5526c`, mode 600; 87 TOC lines; no harness schema                                                                                                                                 |
| Parallel restore (`-j 2`, local)    | 1.59 s; manifest and state summaries equal; 3 open scopes, 200 pending and 300 uncertain identities, 5,000 tombstones preserved; restored quota schema 59,056,128 bytes (1.0095× source)                                                                                           |
| Restore peak combined storage       | 549,392,384 bytes (523.941 MiB) = source PGDATA 381,552 KiB (includes WAL/base) + target PGDATA 149,032 KiB + archive 5,932 KiB + scratch 0; quota-only sum (source schema + archive + restored schema) 123,625,874 bytes (117.899 MiB); target backend temp sort 17,473,536 bytes |
| Per-row measured (table+index)      | identity 258.586 B, link 187.683 B, cycle 408.657 B, submission 365.771 B, attempt 219.877 B; fixed policy state 204,800 B + fixed empty `event_store` placeholder 16,384 B                                                                                                        |

Pending and uncertain records are included in all table/index totals and broken out separately:
200 pending identities (35,400 `pg_column_size` tuple bytes), 300 uncertain identities (53,700
tuple bytes), 2 publishing + 3 uncertain cycles, and 2 publishing + 2 uncertain + 1 stale_ack
attempts. Without `ANALYZE`, an earlier exploratory run measured p50 80.096 ms / p95 88.951 ms /
p99 96.290 ms (1,280 samples, 17.63 s); that pre-fix observation is retained, and the reported
lookup latency above follows the timed `analyze_before_lookup` stage. The `after-load` storage
snapshot is captured immediately after admission and validated against the `wal-after-load-storage`
boundary (before `ANALYZE`/lookup; not merely before the later `before-lookup-warmup` snapshot),
while `after-lookup` is captured after `after-lookup-measured`; their quota table/index sizes and
row counts match. Zero-microsecond latency samples are a `pgbench` integer-microsecond
clock-resolution-floor limitation: this sampler-lifecycle rerun recorded 0/2,628 (0.00%) admission
and 3/1,280 (0.23%) lookup zero samples (earlier evidence also had `min_us = 0`). Zero samples remain in the
sample set as valid lower-bound observations; `min_us`/`mean_us` can be slightly understated and
sub-millisecond percentiles are resolution-limited, while throughput counts all transactions. They
are wall-clock local-socket measurements, not CPU time.

### One-month and twelve-month arithmetic scenarios

These are arithmetic extrapolations from measured per-row bytes, not forecasts or approved budgets.
The `100k` scenarios normalize to 100,000 identities per cohort using the measured 1.011015
link/identity ratio and ledger ratios; twelve-month scenarios assume twelve identical cohorts with
no identity/link deletion, a fixed policy-state copy and fixed empty `event_store` placeholder once,
measured archive compression ratio, and fixed initdb/catalog/WAL PGDATA overhead once plus measured
schema/archive scaling. Every scenario breakdown includes the 16,384-byte `event_store` placeholder
and sums to `ledger_bytes`.

| Scenario (arithmetic where labelled) | Identities |     Links | Ledger bytes | WAL LSN bytes | Backup archive bytes | Restore target bytes | Restore peak combined bytes |
| ------------------------------------ | ---------: | --------: | -----------: | ------------: | -------------------: | -------------------: | --------------------------: |
| measured workload month (actual)     |    127,100 |   128,500 |   58,499,072 |   156,909,784 |            6,070,674 |           59,056,128 |                 549,392,384 |
| measured workload ×12 arithmetic     |  1,525,200 | 1,542,000 |  699,555,771 | 1,882,917,408 |           72,595,597 |          706,217,274 |               1,904,180,609 |
| 100k-identity month arithmetic       |    100,000 |   101,101 |   46,073,008 |   123,453,803 |            4,781,173 |           46,511,737 |                 523,177,887 |
| 100k-identity ×12 arithmetic         |  1,200,000 | 1,213,218 |  550,445,018 | 1,481,445,640 |           57,121,799 |          555,686,617 |               1,589,065,403 |

Missing inputs are labelled in the model output: representative ClickHouse payload storage and
merge/TTL behavior, WAL archiving/replication/standby and backup-version copies, managed-key
custody/recovery material storage, catalog/fixed overhead growth and bloat/compression drift,
intended-host C1 hardware/network and multi-replica/pool behavior, cross-store C3 recovery and
independent failure-domain RPO/RTO, and production burst/enforcement behavior. The 30-day model
applies to event payload visibility only; identity, link, reservation, attempt and tombstone rows
have no approved automatic deletion horizon here, so extrapolating 30-day payload retention into
identity deletion would be invalid.

## QA follow-up fixes

Independent QA at `3ee144d` reported three issues: (1) combined `admission_total`/`lookup_total`
WAL rates were not recomputed after `duration_s` was adjusted; (2) `after-load` and `after-lookup`
storage snapshots were both captured after lookup; and (3) `one_month_actual.breakdown_bytes`
omitted the 16,384-byte `event_store` placeholder while `ledger_bytes` included it. The fixes are:
recompute both rate fields through one helper with model-level assertions; capture `after-load`
before analyze/lookup with a dedicated `storage_after_load_inspection` WAL interval/boundary
(`wal-after-load-storage.json`) and assert snapshot ordering plus equal quota table/index/row
shapes; and include `event_store` in all scenario breakdowns with exact breakdown-to-ledger sum
assertions (arithmetic ledger sums rounded components). Targeted guard regressions cover all
three fixes and the zero-microsecond limitation. Independent QA at `6eb3b77` verified these three
metering fixes.

A subsequent QA follow-up requested two accuracy improvements: the `after-load` upper bound now
checks `wal-after-load-storage` (the pre-ANALYZE boundary) rather than only
`before-lookup-warmup`, with an exported negative test that tampers `after-load` into the ANALYZE
window; and `per_row_bytes`/summary now explicitly list fixed empty `event_store` 16,384 B
(`event_store_fixed`) alongside policy state 204,800 B. The duplicate summary blank line was also
removed. Raw pre-QA-fix evidence remains at `evidence/2026-12-26-full`; the first QA-fix rerun
remains at `evidence/2026-12-26-qa-fixes`; the follow-up rerun is at
`evidence/2026-12-26-qa-followup`.

## Sampler stability and model failure diagnostics

Final QA at `6eb3b77` observed one guard-suite run with 17/18 passing where the concurrent-run
winner exited status 1 with empty stdout/stderr; a rerun passed. The proposed explanation was a
short smoke lookup producing an empty sampler TSV, the model rejecting it, and `run.sh` redirecting
model output to `model.stderr.log` without displaying it.

Investigation found the hypothesis **consistent but not deterministically reproduced**: five
sequential old-code smoke runs all exited 0, with lookup measured phase 0.060–0.070 s and only 1–2
sampler TSV lines. The old sampler used a background shell loop spawning a separate `psql` process
per iteration with a 50 ms sleep; under a short measured lookup (6.7–8.8 ms active span in an
instrumented `\watch 0.01` smoke observation, which still produced only one row) scheduling or
process startup can lose the race, leaving `sampler-lookup-measured.tsv` with 0 data rows. The model
then fails with `empty sampler lookup-measured`, and the old runner discarded that stderr from the
terminal, yielding status 1 with empty output. The exact original scheduling race was not captured
in a failing run, so this remains an evidence-supported failure path rather than a confirmed unique
root cause.

Fixes (no synthetic sample rows and no masking of failures):

- `verify-capacity.sh` starts one persistent `psql -XqAt` sampler session per measured phase on a
  copy of `sampler.sql` with `\watch` appended (`0.02` admission, `0.002` lookup), waits until
  `pg_stat_activity` shows the `quota_capacity_sampler` backend on `postgres`, and stops it with
  SIGTERM after pgbench. The full rerun produced 1,120 admission sampler lines (428 sample
  snapshots, all with active pgbench clients) and 152 lookup lines (85 sample snapshots, all with
  active clients, zero lock waiters); sampler error files were empty (0 bytes).
- `model.mjs` / `validateSamplerRows()` still reject missing, empty or malformed sampler TSVs; the
  error now includes the TSV path, error-file path and collected error-byte count.
- `run.sh` captures the model exit code, writes `failure.json` with `stage: "model"`, exit code,
  log paths and message, prints `model.stderr.log` (and non-empty stdout) to stderr, retains all
  raw evidence and logs, and exits with the model code. A deterministic fake-`node` guard test makes
  `model.mjs` print a simulated sampler failure and exit 9, then asserts exit 9, visible stderr,
  `failure.json` fields, retained `raw/PASS`, and absence of success artifacts.
- `validateStorageSnapshotOrder()` now reports distinct lower-bound (`must not precede ...
(lower bound)`) and upper-bound (`must not follow wal-after-load-storage boundary (upper bound)`)
  messages, with tamper tests asserting each message; the before-lookup-warmup boundary message is
  also distinct.

Limitation: `/tmp` sampler observations are best-effort wall-clock snapshots on the persistent
psql connection, not guaranteed exact-interval telemetry under extreme host CPU starvation. If the
sampler misses rows or writes malformed output, the model fails visibly with retained diagnostics
instead of fabricating samples; the 2 ms lookup cadence and readiness handshake removed the
observed smoke race, and subsequent guard-suite smoke runs all produced non-empty lookup samples.

## Sampler lifecycle hardening follow-up

Independent review found that the previous `sampler_stop` ignored `kill`/`wait` status, so a
persistent sampler could emit partial rows and then exit with an error while the run still
succeeded with understated lock-wait peaks. The fix adds explicit sampler lifecycle state, PID and
`/proc/<pid>/stat` zombie/liveness checks, and per-phase `sampler-<name>.lifecycle.log` events.
`sampler_stop` now accepts only an intentional SIGTERM termination with exit status `143` and a
zero-byte stderr log; early exit, unexpected status, non-empty stderr, failed signaling or invalid
lifecycle state write `sampler-<name>.failure`, log diagnostics and exit nonzero so the existing
failure trap preserves partial TSV/stderr/lifecycle/pgbench evidence under `FAILURE` without `PASS`.
Sampler `psql` also uses `-v ON_ERROR_STOP=1`.

A deterministic real-container guard test uses test-only
`QUOTA_CAPACITY_SAMPLER_FAIL_AT=admission-measured`: after readiness it waits for at least two real
sampler rows during pgbench, terminates the PostgreSQL sampler backend, and verifies that psql's
real FATAL/connection-lost error (exit 2) causes exit 1 with `raw/FAILURE` (`stage=admission_measured`),
retained partial six-column TSV, stderr, lifecycle log, failure file, injection log and
`failure.json`; no rows are fabricated. The full lifecycle rerun recorded
`state=started`/`ready`/`stopping intentional_stop=true`/`stopped intentional_stop=true exit_code=143
err_bytes=0` for both phases, 1,120 admission sampler lines / 428 snapshots and 152 lookup lines /
85 snapshots, with zero-byte stderr. A follow-up QA finding at `ea247cc` noted that tailing
`container.log` on failure could hide the sampler failure headline; `run.sh` now prints only
`raw/FAILURE` and `raw/sampler-*.failure` diagnostics to stderr (no arbitrary log tail), preserves
all raw files and the nonzero exit status, and a real early-exit fault-injection test verifies the
terminal visibility of the failure reason and absence of unrelated log content. Guard suite passes
`22/22`.

## Evidence boundaries and open gates

- Raw observations, failed development runs, cleanup evidence (`cleanup.json`: container removed,
  no bind mounts, `--network none`, read-only root, temp workspace removed, no prune/stop), and
  reproducible commands are retained in
  [`experiments/quota-capacity/evidence/2026-12-27-sampler-lifecycle`](../../experiments/quota-capacity/evidence/2026-12-27-sampler-lifecycle)
  and [`RESULTS.md`](../../experiments/quota-capacity/RESULTS.md); the earlier runs remain
  untouched at `experiments/quota-capacity/evidence/2026-12-26-full`,
  `experiments/quota-capacity/evidence/2026-12-26-qa-fixes`,
  `experiments/quota-capacity/evidence/2026-12-26-qa-followup` and
  `experiments/quota-capacity/evidence/2026-12-27-sampler-stability` with provenance in
  [`evidence/README.md`](../../experiments/quota-capacity/evidence/README.md). Re-run with
  `./experiments/quota-capacity/run.sh` from the repository root.
- Failure-path retention is exercised by a real mid-run injection test:
  `QUOTA_CAPACITY_FAIL_AT=before_churn` exits 42, exports the full partial evidence archive with a
  `FAILURE` marker, extracts raw pgbench logs, sampler TSVs, WAL/storage snapshots and
  `outcomes.csv` into the host evidence directory, writes `failure.json`, and still removes the
  container and temporary workspace (`cleanup.json`); success runs still require `PASS`.
- Output directories are never reused or cleared: `QUOTA_CAPACITY_OUT` must be new or empty, is
  claimed atomically (exclusive `mkdir` to create a new path plus an exclusive
  `.quota-capacity-run-claim` lock directory for both new and existing empty directories, with
  `raw/` reserved immediately), and non-empty paths are rejected before any work. Guard regressions cover success→failure and failure→success reuse attempts, arbitrary
  user files, and real concurrent same-path runs (exactly one writer, explicit exit-2 refusal for
  the loser, winner evidence unchanged and no mixed `PASS`/`FAILURE`/summary/model files).
- This is **single-host, isolated C0 offline prototype evidence** for the selected text-scope
  identities, explicit links, reservation ledger, WAL, protected synthetic backup and local
  parallel restore. Independent QA reproduced the committed capacity evidence at `ea247cc` (full
  profile pass, `21/21` guards, `5/5` smoke, `3/3` concurrency regressions, both early-exit phases
  retaining partial evidence) and verified the three metering fixes at `6eb3b77`; the original
  intermittent flake was not uniquely root-caused. That reproduction does not complete C0 owner
  acceptance or establish production capacity; the owner must still accept the evidence, and
  workload/latency/WAL/arithmetic limits remain applicable.
- **C1 (intended host class)** remains unmeasured: different hardware, storage/filesystem,
  network latency, multi-replica contention, longer load, representative event mix, JetStream and
  ClickHouse active/merge storage, and month-rollover behavior are outside this container run.
- **C3 (cross-store recovery)** remains unverified: there is no JetStream, ClickHouse, non-empty
  broker, outbound suppression, independent failure domain, or production RPO/RTO evidence here;
  source and restore target share one container and host.
- Identity retention/erasure, managed-key custody/service, privacy review, least-privilege
  production roles, historical replay coverage and numeric production budgets remain
  owner/reviewer decisions. No numeric production ceiling is selected, and PR2/activation remains
  blocked under the Proposed ADR.
