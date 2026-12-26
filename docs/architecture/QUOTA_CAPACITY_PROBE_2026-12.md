# Issue #22 - Offline synthetic quota capacity probe

2026-12-26 · baseline `2bd9d65433e72bd8f0d2352be1f2b197b6981944` plus the working-tree
`experiments/quota-capacity` additions · [method](./QUOTA_CAPACITY_METHOD_2026-12.md) ·
[experiment README](../../experiments/quota-capacity/README.md) ·
[observed results](../../experiments/quota-capacity/RESULTS.md) ·
[raw evidence](../../experiments/quota-capacity/evidence/2026-12-26-full/summary.md) ·
[ADR-067 (Proposed)](../adr/ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md)

**Status: implementation self-verification and raw offline measurements only.** One full synthetic
run passed all state, churn, backup, restore and cleanup assertions. Independent review,
reproduction, owner budget acceptance, intended-host C1 testing and cross-store C3 recovery remain
open. No numeric production ceiling is selected, and no PR2, retention, online shadow,
enforcement, deployment, registration, or production capacity claim is made.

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
| Admission latency (2,628 measured)  | 9.02 s, 291.353/s; p50 7.874 ms, p95 34.821 ms, p99 50.291 ms, max 158.585 ms; 20 warm-up ops excluded                                                                                                                                                                             |
| Lookup latency (1,280 measured)     | 0.32 s, 4,000.000/s; p50 0.409 ms, p95 0.902 ms, p99 1.636 ms, max 46.615 ms; after explicit `ANALYZE` interval                                                                                                                                                                    |
| Lock waits / saturation (admission) | 144 samples: 130 with lock waiters, max 3 waiters; max 4 active clients vs 100 `max_connections` (4%, unsaturated)                                                                                                                                                                 |
| Compacted quota schema (127.1k IDs) | 58,499,072 bytes (55.789 MiB): 38,060,032 table + 20,439,040 index; identities 32,866,304; links 24,117,248                                                                                                                                                                        |
| Pre-maintenance (after load) schema | 97,124,352 bytes (92.625 MiB); after churn 97,837,056 bytes; after `VACUUM (ANALYZE)` 98,050,048 bytes (still ~1.68× compacted)                                                                                                                                                    |
| Admission WAL (full load, LSN)      | 156,959,784 bytes (149.689 MiB) LSN advance over 9.13 s; `pg_stat_wal` 155,221,449 bytes                                                                                                                                                                                           |
| Lookup WAL (1,280 lookups, LSN)     | 543,600 bytes (~425 bytes/request) including unlogged-progress commit records and fresh-row hint-bit effects                                                                                                                                                                       |
| `VACUUM (FULL)` WAL (LSN)           | 56,315,872 bytes (53.707 MiB) for the rewrite/compaction; recorded separately, not a routine step                                                                                                                                                                                  |
| Backup archive                      | 6,070,567 bytes (5.789 MiB), SHA-256 `4ca3c0754c754b6ddcedb8dc716d4462fbffa2e4f4bcaadb6adad6f1b6d43315`, mode 600; 87 TOC lines; no harness schema                                                                                                                                 |
| Parallel restore (`-j 2`, local)    | 1.71 s; manifest and state summaries equal; 3 open scopes, 200 pending and 300 uncertain identities, 5,000 tombstones preserved; restored quota schema 59,056,128 bytes (1.0095× source)                                                                                           |
| Restore peak combined storage       | 555,315,200 bytes (529.590 MiB) = source PGDATA 381,608 KiB (includes WAL/base) + target PGDATA 154,760 KiB + archive 5,932 KiB + scratch 0; quota-only sum (source schema + archive + restored schema) 123,625,767 bytes (117.899 MiB); target backend temp sort 17,473,536 bytes |
| Per-row measured (table+index)      | identity 258.586 B, link 187.683 B, cycle 408.657 B, submission 365.771 B, attempt 219.877 B; fixed policy state 204,800 B                                                                                                                                                         |

Pending and uncertain records are included in all table/index totals and broken out separately:
200 pending identities (35,400 `pg_column_size` tuple bytes), 300 uncertain identities (53,700
tuple bytes), 2 publishing + 3 uncertain cycles, and 2 publishing + 2 uncertain + 1 stale_ack
attempts. Without `ANALYZE`, the exploratory lookup run measured p50 80.096 ms / p95 88.951 ms /
p99 96.290 ms (1,280 samples, 17.63 s); the timed `analyze_before_lookup` stage is disclosed with
the reported lookup latency.

### One-month and twelve-month arithmetic scenarios

These are arithmetic extrapolations from measured per-row bytes, not forecasts or approved budgets.
The `100k` scenarios normalize to 100,000 identities per cohort using the measured 1.011015
link/identity ratio and ledger ratios; twelve-month scenarios assume twelve identical cohorts with
no identity/link deletion, a fixed policy-state copy once, measured archive compression ratio,
and fixed initdb/catalog/WAL PGDATA overhead once plus measured schema/archive scaling.

| Scenario (arithmetic where labelled) | Identities |     Links | Ledger bytes | WAL LSN bytes | Backup archive bytes | Restore target bytes | Restore peak combined bytes |
| ------------------------------------ | ---------: | --------: | -----------: | ------------: | -------------------: | -------------------: | --------------------------: |
| measured workload month (actual)     |    127,100 |   128,500 |   58,499,072 |   156,959,784 |            6,070,567 |           59,056,128 |                 555,315,200 |
| measured workload ×12 arithmetic     |  1,525,200 | 1,542,000 |  699,539,388 | 1,883,517,408 |           72,592,617 |          706,200,735 |               1,904,202,051 |
| 100k-identity month arithmetic       |    100,000 |   101,101 |   46,056,624 |   123,493,142 |            4,779,389 |           46,495,197 |                 523,200,522 |
| 100k-identity ×12 arithmetic         |  1,200,000 | 1,213,218 |  550,428,633 | 1,481,917,709 |           57,119,092 |          555,670,077 |               1,589,087,115 |

Missing inputs are labelled in the model output: representative ClickHouse payload storage and
merge/TTL behavior, WAL archiving/replication/standby and backup-version copies, managed-key
custody/recovery material storage, catalog/fixed overhead growth and bloat/compression drift,
intended-host C1 hardware/network and multi-replica/pool behavior, cross-store C3 recovery and
independent failure-domain RPO/RTO, and production burst/enforcement behavior. The 30-day model
applies to event payload visibility only; identity, link, reservation, attempt and tombstone rows
have no approved automatic deletion horizon here, so extrapolating 30-day payload retention into
identity deletion would be invalid.

## Evidence boundaries and open gates

- Raw observations, failed development runs, cleanup evidence (`cleanup.json`: container removed,
  no bind mounts, `--network none`, read-only root, temp workspace removed, no prune/stop), and
  reproducible commands are retained in
  [`experiments/quota-capacity/evidence/2026-12-26-full`](../../experiments/quota-capacity/evidence/2026-12-26-full)
  and [`RESULTS.md`](../../experiments/quota-capacity/RESULTS.md). Re-run with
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
- This run is **C0 offline prototype evidence** for the selected text-scope identities, explicit
  links, reservation ledger, WAL, protected synthetic backup and local parallel restore. It is
  not independent reproduction: an independent reviewer must still challenge the workload
  coverage, latency distributions, WAL accounting and arithmetic calculations before C0 can be
  accepted.
- **C1 (intended host class)** remains unmeasured: different hardware, storage/filesystem,
  network latency, multi-replica contention, longer load, representative event mix, JetStream and
  ClickHouse active/merge storage, and month-rollover behavior are outside this container run.
- **C3 (cross-store recovery)** remains unverified: there is no JetStream, ClickHouse, non-empty
  broker, outbound suppression, independent failure domain, or production RPO/RTO evidence here;
  source and restore target share one container and host.
- Identity retention/erasure, managed-key custody, privacy review, least-privilege production
  roles, historical replay coverage and numeric production budgets remain owner/reviewer
  decisions. No numeric production ceiling is selected, and PR2/activation remains blocked under
  the Proposed ADR.
