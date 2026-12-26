# Observed verification record

- Date: 2026-12-27
- Source revision: `8815b8312d89c9e9d012f7c0b4b736d1a0dd4d75` with sampler-stability,
  sampler-lifecycle hardening and model-failure-diagnostics working-tree changes to
  `experiments/quota-capacity/model.mjs`, `experiments/quota-capacity/model-validation.mjs`,
  `experiments/quota-capacity/run.sh` and `experiments/quota-capacity/verify-capacity.sh` (see
  `evidence/2026-12-27-sampler-lifecycle/host-meta.json`; prototype files were unchanged). Earlier
  runs are preserved at [`evidence/2026-12-26-full`](evidence/2026-12-26-full) (pre-QA-fix; source
  revision `2bd9d65...` dirty worktree), [`evidence/2026-12-26-qa-fixes`](evidence/2026-12-26-qa-fixes)
  (first QA-fix rerun), [`evidence/2026-12-26-qa-followup`](evidence/2026-12-26-qa-followup)
  (accuracy follow-up) and [`evidence/2026-12-27-sampler-stability`](evidence/2026-12-27-sampler-stability)
  (pre-lifecycle-hardening sampler stability rerun); see [`evidence/README.md`](evidence/README.md)
  for provenance.
- Command: `QUOTA_CAPACITY_PROFILE=full QUOTA_CAPACITY_SEED=20261226 ./experiments/quota-capacity/run.sh`
- Generator seed: `20261226`; profile: `full`
- Database: PostgreSQL 18.6 from local `postgres:18-alpine`
  (`sha256:6def1cb8d5ffa3443c527419cc13f395ab328c27bf90fcb1e80831aae4103bc3`,
  repo digest `postgres@sha256:d3e1620b530c944afa6e887d22eb899824da68e19c52024bf98f5220c88a65b2`)
- Docker server/client: 29.8.2; Node.js v24.24.0; pnpm 12.3.4
- Host: Darwin 27.4.0 arm64, 10 CPUs, 34,359,738,368 bytes memory
- Container: `--network none --read-only`, 2 CPUs (`cpu.max=200000 100000`), 4 GiB memory
  (`memory.max=4294967296`), `pids.max=256`, `/tmp` tmpfs 6 GiB, `noexec`, `nosuid`, capability
  drop ALL, `no-new-privileges`, user `postgres`, no host mounts, ports, volumes, or credentials
- Raw evidence copy for this sampler-lifecycle rerun:
  [`evidence/2026-12-27-sampler-lifecycle`](evidence/2026-12-27-sampler-lifecycle) (copied from
  the host evidence directory `/tmp/qc-sampler-lifecycle-full`; the container command exited **0**
  in about 39 seconds wall time on the host, 16:22–16:23 UTC). The earlier evidence at
  `evidence/2026-12-26-full`, `evidence/2026-12-26-qa-fixes`, `evidence/2026-12-26-qa-followup`
  and `evidence/2026-12-27-sampler-stability` is retained untouched.

## Workload and state verification

The deterministic generator emitted 1,299 submission requests and 128,100 request-event rows:

| Category      | Requests | Notes                                                                                     |
| ------------- | -------: | ----------------------------------------------------------------------------------------- |
| base          |    1,250 | 100-item envelopes; alpha 1,000 / beta 200 / gamma 50; 128 KiB canonical each             |
| overlap       |       20 | beta; 50 old events reused from a source batch + 50 new events, 100-item envelopes        |
| small         |       20 | gamma; 10-item 16 KiB envelopes                                                           |
| pending       |        2 | gamma; 100-item envelopes left in active `publishing` lease (7-day synthetic lease)       |
| uncertain1    |        1 | gamma; explicit `uncertain` outcome on first attempt                                      |
| uncertain2    |        1 | gamma; expired lease takeover to fence 2, then a refused second attempt stays `uncertain` |
| uncertain3    |        1 | gamma; ACK after lease expiry becomes `stale_ack` evidence and sticky `uncertain`         |
| release_retry |        4 | gamma; definitive refusal releases, retry charges a new cycle and anchor                  |

Canonical bytes by project: alpha 131,072,000; beta 27,877,320; gamma 8,060,928. Shared UUID
`019c0000-0000-7000-8000-000000000001` appears once in each tenant with distinct scoped digests;
beta's first overlap includes the shared event, so the shared identity has 3 base links plus 1
overlap link in total (4 active links), verified explicitly. The admission plan has 2,648
operations (20 warm-up, 2,628 measured; 662 per client across 4 clients), including 43
`duplicate_success` outcomes and 1,304 `owner` outcomes. The lookup plan has 1,300 requests (20
warm-up, 1,280 measured; 325 per client). The measurement policy uses the approved
100,000-event/250 MiB monthly inputs with synthetic wide-burst capacities/refills (1,000,000
events and 1 GiB per key/project) so unapproved candidate-A burst throttling does not dominate
admission timing.

Final verified logical state (all assertions passed before timing was reported):

```text
submissions 1299 | cycles 1303 (confirmed 1294, publishing 2, uncertain 3, released 4)
attempts 1304 (ack 1294, refused 5, uncertain 2, stale_ack 1, publishing 2)
identities 127100 (confirmed 126600, pending 200, uncertain 300, released 0)
links 128500 (active 128100, released 400) | event_store 0
usage (charged) events 128100, canonical bytes 167010248
project rows: usage 3, policies 3, write_keys 3, rate_buckets 12, scope_recovery 3 (open),
retention_state 1; retired_scopes 0
```

Per-project verified counts (all with `project_integrity_faults` and `scope_integrity_faults`
empty):

| Project              | Submissions | Cycles (confirmed/publishing/uncertain/released) | Identities (confirmed/pending/uncertain) | Links (active/released) | Charged events |
| -------------------- | ----------: | ------------------------------------------------ | ---------------------------------------- | ----------------------- | -------------: |
| `prj_capacity_alpha` |       1,000 | 1000 / 0 / 0 / 0                                 | 100000 / 0 / 0                           | 100000 / 0              |        100,000 |
| `prj_capacity_beta`  |         220 | 220 / 0 / 0 / 0                                  | 21000 / 0 / 0                            | 22000 / 0               |         22,000 |
| `prj_capacity_gamma` |          79 | 74 / 2 / 3 / 4                                   | 5600 / 200 / 300                         | 6100 / 400              |          6,100 |

Assertion logs: 13 precheck, 30 state + `PASS`, 1 churn, 6 churn-check, 6 vacuum-check, 6
vacuum-full-check, 1 role-denial, 12 restore + `PASS` (`75` visible `ok -` lines). The state suite
covers exact per-project counts and usage equality to non-released cycle reservations, cross-tenant
shared UUID independence and zero cross-tenant link/cycle references, own-scope lookup match,
cross-tenant and cross-environment lookup returning zero, overlap old-event first-admission
preservation with two active links and new-event overlap time with one active link, duplicate
success without extra cycles, release/retry released links and retry anchors, pending leases, and
sticky uncertain cycles. The executable role direct-read denial is preserved:
`capacity_runner` cannot `SELECT` `quota.event_index`.

Churn/maintenance and state preservation: 5,000 confirmed identities (alpha 3,000, beta 1,500,
gamma 500) received tombstones in a single synthetic churn update; tombstone counts and timestamps,
identity/link/cycle/attempt state totals, row counts, and project integrity faults were rechecked
unchanged after churn, `VACUUM (ANALYZE)`, and `VACUUM (FULL, ANALYZE)`. Pending/uncertain records
remained in the measured set: pending identities 200 (35,400 `pg_column_size` tuple bytes),
uncertain identities 300 (53,700 tuple bytes), cycles publishing 2 / uncertain 3, attempts
publishing 2 / uncertain 2 / stale_ack 1.

## Latency, concurrency, lock waits and saturation

Nearest-rank percentiles over measured-phase `pgbench` client transaction latency (microseconds
in raw evidence; ms shown here). Warm-up was 20 admission operations (0.11 s) and 20 lookup
operations (0.02 s), excluded from samples. Four clients, two threads, Unix socket, no network
latency.

| Workload                  | Samples | Duration | Throughput/s | p50      | p95       | p99       | max        |
| ------------------------- | ------: | -------: | -----------: | -------- | --------- | --------- | ---------- |
| admission transactions    |   2,628 |   8.66 s |      303.464 | 7.732 ms | 31.959 ms | 50.347 ms | 149.615 ms |
| processor identity lookup |   1,280 |   0.26 s |    4,923.077 | 0.408 ms | 0.902 ms  | 2.045 ms  | 48.759 ms  |

**Zero-microsecond samples:** `pgbench` logs integer-microsecond transaction latency, so very fast
transactions can round to `0 us` at the clock-resolution floor. This rerun recorded
`zero_us_count = 0 / 2,628` (0.00%, `zero_us_fraction = 0`) for admission and `3 / 1,280`
(0.23%, `zero_us_fraction = 0.0023`) for lookup; earlier evidence also recorded `min_us = 0`
samples. Zero samples are retained as valid
lower-bound observations rather than dropped: they can slightly understate `min_us`/`mean_us`, and
sub-millisecond percentiles are resolution-limited (a 0 us sample is not evidence of zero-cost
work). They are wall-clock local-socket measurements, not CPU time; throughput counts all
transactions regardless. The evidence includes `zero_us_count`/`zero_us_fraction` and
`latency.method.zero_us_note`.

Server-internal duration around `quota.admit`/`quota.finish_attempt` (from harness outcomes,
excluding cursor/outcome bookkeeping): admission p50 7.369 ms, p95 30.876 ms, p99 49.464 ms, max
149.415 ms. Admission latency by operation kind (p50/p95/p99): `admit` 20.381/39.365/52.412 ms;
`finish_ack` 4.691/10.289/37.000 ms; `duplicate_ack` 4.511/19.749/22.794 ms; `finish_refused`
22.272/149.615/149.615 ms (n=5); `takeover` 4.081 ms, `expired_ack` 40.437 ms, `finish_uncertain`
4.867 ms (single samples). By project (p50/p95/p99): alpha 11.138/33.522/50.894 ms; beta
7.389/22.132/48.646 ms; gamma 6.127/29.699/64.934 ms. Lookup p50/p95/p99 by project: alpha
0.428/0.930/4.054 ms; beta 0.357/0.754/1.035 ms; gamma 0.313/0.493/2.045 ms.

`pg_stat_activity` sampling now uses one persistent `psql -XqAt` session per measured phase with
a backend-readiness handshake and `\watch` (`0.02` s admission interval, `0.002` s lookup interval),
stopped by SIGTERM after pgbench with lifecycle/exit-status/stderr validation (see below).
Admission measured had 428 sampler snapshots (1,120 TSV lines), all 428 with active pgbench
clients, max 4 active pgbench sessions vs `max_connections` 100 (4% utilization, not saturated),
394 samples with lock waiters, max 3 lock waiters; observed wait events `Lock:transactionid` 387,
`Lock:tuple` 343, `LWLock:WALWrite` 1 (observation counts, not distinct waits). Lookup measured had
85 sampler snapshots (152 TSV lines), all 85 with active clients, max 4 active clients, zero lock
waiters and no wait-event observations; sampler error bytes 0. The earlier follow-up run had only
3 lookup samples, and the short lookup race is addressed below.

**Lookup latency caveat:** the first full exploratory run without an explicit `ANALYZE` after
admission measured lookup p50 80.096 ms, p95 88.951 ms, p99 96.290 ms, max 182.519 ms over 1,280
samples (17.63 s) because planner statistics were absent on freshly inserted rows. A separate timed
`analyze_before_lookup` interval (0.11 s, LSN 584,256 bytes in this sampler-lifecycle rerun, after
the separate after-load storage inspection boundary) precedes lookup measurement, and the resulting lookup
latency above is reported with that preparation step disclosed. Without that step the prototype
identity lookup was much slower; this is retained as a development observation from that earlier
run, not as a result of the current run.

## Storage sizes (table bytes and index bytes separate)

Final post-maintenance (`VACUUM (FULL, ANALYZE)`) state; `pg_total_relation_size` split into
`pg_table_size` (heap/TOAST/FSM/VM) and `pg_indexes_size`:

| Group (tables)                                                                                                                  | Table bytes | Index bytes | Total bytes |
| ------------------------------------------------------------------------------------------------------------------------------- | ----------: | ----------: | ----------: |
| identities (`event_index`)                                                                                                      |  24,223,744 |   8,642,560 |  32,866,304 |
| links (`event_links`)                                                                                                           |  13,008,896 |  11,108,352 |  24,117,248 |
| reservations (`cycles`, `submissions`)                                                                                          |     589,824 |     417,792 |   1,007,616 |
| attempts (`attempts`)                                                                                                           |     131,072 |     155,648 |     286,720 |
| policy state (`write_keys`, `policies`, `project_usage`, `rate_buckets`, `scope_recovery`, `retention_state`, `retired_scopes`) |      98,304 |     106,496 |     204,800 |
| event store placeholder (`event_store`, 0 rows)                                                                                 |       8,192 |       8,192 |      16,384 |
| quota schema total                                                                                                              |  38,060,032 |  20,439,040 |  58,499,072 |
| database size (catalog/system included; WAL directory separate)                                                                 |           - |           - |  99,743,423 |

These total 55.789 MiB (36.297 MiB table + 19.492 MiB index) for 127,100 identities / 128,500
links. Raw snapshots also contain per-index sizes, `pg_stat_user_tables` live/dead tuple counts,
and full settings.

`after-load` is captured immediately after admission and before `analyze_before_lookup` and
lookup work, and must not be later than the `wal-after-load-storage.json` boundary (not merely
earlier than `before-lookup-warmup`, which is after ANALYZE); `validateStorageSnapshotOrder()` in
`model-validation.mjs` enforces this and a negative test tampers `after-load` into the ANALYZE
window to prove rejection. `after-lookup` is captured after `after-lookup-measured`. Both have
equal quota table/index sizes and `row_counts` for every table
(`storage_snapshot_order.shapes_equal = true`); their timestamps confirm the ordering
(`2026-12-26T16:22:50.993799Z` after admission at `16:22:50.983933Z` and before the
`wal-after-load-storage` boundary at `16:22:51.089381Z`, which precedes `before-lookup-warmup` at
`16:22:51.261776Z`; after-lookup at `16:22:51.694989Z` follows `after-lookup-measured` at
`16:22:51.684488Z`). `database_size_bytes` differs slightly (137,950,911 vs 138,016,447) because
it includes catalog/system/hint-page accounting outside the compared quota table/index shape.

Churn and maintenance trace (`quota` schema total bytes; dead tuples are the sum of
`n_dead_tup` estimates across all quota tables):

| Snapshot          | Quota schema bytes | Identities bytes | Links bytes | Dead tuples |
| ----------------- | -----------------: | ---------------: | ----------: | ----------: |
| after-load        |         96,919,552 |       65,994,752 |  29,073,408 |     129,722 |
| after-churn       |         97,665,024 |       66,740,224 |  29,073,408 |     134,353 |
| after-vacuum      |         97,878,016 |       66,748,416 |  29,081,600 |         400 |
| after-vacuum-full |         58,499,072 |       32,866,304 |  24,117,248 |           0 |
| after-backup      |         58,499,072 |       32,866,304 |  24,117,248 |           0 |

The load/bloat state is over 1.6× (about 1.67× after `VACUUM (ANALYZE)`) the compacted state; a
capacity budget cannot assume only the compacted size. `VACUUM (ANALYZE)` reclaimed dead-tuple
visibility but did not shrink relation files; `VACUUM (FULL, ANALYZE)` compacted relations and
indexes with substantial WAL and rewrite cost (53.707 MiB LSN WAL measured) and is recorded
separately, not as a routine step.

## WAL intervals

Primary measure is `pg_current_wal_lsn()` advance (immediate insertion position, includes WAL page
headers/padding); `pg_stat_wal.wal_bytes` delta is shown alongside. `pg_stat_force_next_flush()` and
a 50 ms settle were run before snapshots; short intervals still show counter lag relative to LSN.
Each cluster was fresh with one workload database; values include background checkpointer,
autovacuum, catalog, commit and hint-bit activity. Harness progress/outcome tables are UNLOGGED and
excluded from quota backup; lookup progress updates still produce small transaction commit WAL.
No archiving, replication, standby, or production traffic is present.

| Interval                      | Duration | LSN advance bytes | LSN MiB | LSN MiB/s | pg_stat_wal bytes | LSN-stat delta |
| ----------------------------- | -------: | ----------------: | ------: | --------: | ----------------: | -------------: |
| admission_warmup              |   0.11 s |         1,317,424 |   1.256 |    11.422 |         1,303,730 |         13,694 |
| admission_measured            |   8.66 s |       155,592,360 | 148.384 |    17.134 |       153,867,727 |      1,724,633 |
| admission_total               |   8.77 s |       156,909,784 | 149.641 |    17.063 |       155,171,457 |      1,738,327 |
| storage_after_load_inspection |   0.04 s |                 0 |   0.000 |     0.000 |           771,812 |       -771,812 |
| analyze_before_lookup         |   0.11 s |           584,256 |   0.557 |     5.065 |            77,807 |        506,449 |
| lookup_warmup                 |   0.02 s |                 0 |   0.000 |     0.000 |               680 |           -680 |
| lookup_measured               |   0.26 s |            36,976 |   0.035 |     0.136 |            43,520 |         -6,544 |
| lookup_total                  |   0.28 s |            36,976 |   0.035 |     0.126 |            44,200 |         -7,224 |
| verification_overhead         |   6.61 s |            15,224 |   0.015 |     0.002 |                50 |         15,174 |
| churn                         |   0.36 s |         1,681,088 |   1.603 |     4.453 |         1,637,943 |         43,145 |
| vacuum_analyze                |   0.16 s |         1,995,560 |   1.903 |    11.894 |         1,934,601 |         60,959 |
| vacuum_full                   |   0.49 s |        56,315,920 |  53.707 |   109.606 |        56,146,191 |        169,729 |
| backup_dump                   |   0.47 s |                 0 |   0.000 |     0.000 |               365 |           -365 |
| target_restore                |   1.59 s |        50,892,816 |  48.535 |    30.525 |        50,715,114 |        177,702 |

Source LSN advance from before-admission-warmup to after-backup: 217,554,896 bytes; attributed
interval sum 217,538,808 bytes; unattributed storage/snapshot gaps 16,088 bytes. The short
`storage_after_load_inspection` interval shows LSN advance 0 against a delayed `pg_stat_wal` delta
of 771,812 bytes (counter lag from the preceding admission interval), and `analyze_before_lookup`
also shows short-interval counter lag; the LSN advance remains the primary generated-WAL measure
and the asynchronous-stats caveat is retained. Read-only lookup transactions produced ~29 LSN bytes
per request on average (36,976 / 1,280) in this sampler-lifecycle rerun; remaining bytes include
harness unlogged-progress transaction commit records and any hint-bit changes. The lookup LSN
advance is reported as measured and excluded from the admission-load arithmetic.

## Protected synthetic backup and parallel restore

- Backup: `pg_dump -Fc -d capacity_source -n quota`, archive 6,070,674 bytes (5.789 MiB), SHA-256
  `4cfd900398f99b57d60545147bb3f150b004a6d33b429aea66af4e2835b5526c`, file mode `600`, owner
  `postgres:postgres`, directory mode `700`, 87 TOC lines, no `capacity` harness schema/table in
  the archive (TOC scanned and asserted). Backup dump WAL LSN 0 / `pg_stat_wal` 365 bytes; source
  temp files/bytes delta 0; source PGDATA 381,552 KiB, backup dir 5,932 KiB, scratch 0 at capture.
- Restore: `pg_restore --exit-on-error -j 2` into `capacity_restored` in a second fresh `initdb`
  cluster in the same container while the source stayed intact; duration 1.59 s; 27 storage samples
  during restore; peak combined storage 549,392,384 bytes (523.941 MiB) = source PGDATA 381,552 KiB
  - target PGDATA 149,032 KiB + archive 5,932 KiB + scratch 0. `source PGDATA` includes WAL
    segments and initdb base overhead; the quota-only sum (source quota schema 55.789 MiB + archive
    5.789 MiB + restored quota schema 56.320 MiB + scratch 0) is 123,625,874 bytes (117.899 MiB).
    Client-side restore scratch directory peak/final was 0 KiB; the target database reported
    8 temporary files / 17,473,536 temp bytes (16.66 MiB) during parallel restore (backend sort temp
    space under target PGDATA, included in the sampled target PGDATA) and target restore WAL LSN
    50,892,816 bytes (48.535 MiB).
- Restored quota schema 59,056,128 bytes (56.320 MiB; 1.0095× source compacted schema); restored
  database size 67,245,759 bytes; target WAL directory 67,108,864 bytes. Manifest SHA-256 equal
  source/restored: `249aa65385152ab1e56a2bdb603b0f6c69b07a79ec7d82c91e34e6655fc73473`; state summary
  JSON equal; row counts equal (identities 127,100; links 128,500; cycles 1,303; attempts 1,304;
  submissions 1,299; event_store 0; tombstones 5,000); recovery state preserved (3 open scopes,
  legacy cutover 1767225600000, floor 0, pending 200, uncertain 300, cycle states and scope
  checkpoint digests equal); restored integrity checks (`project_integrity_faults`,
  `scope_integrity_faults`, scope key-version requirements and checkpoint digest) passed. Note:
  this run does not apply a recovery policy/known-answer reopen sequence; those controls remain
  covered by the `quota-admission` correctness suite.

This is a local same-host restore in one disposable container: not independent failure-domain,
cross-store, production RPO/RTO, or disaster recovery evidence.

## One-month measured and twelve-month arithmetic scenarios

Measured one-month dataset (127,100 identities, 128,500 links, 1,303 cycles, 1,304 attempts,
1,299 submissions, 128,100 charged items / 167,010,248 canonical bytes) plus arithmetic
extrapolations from measured per-row bytes. Per-row measured totals (table+index): identity
258.586 B, link 187.683 B, cycle 408.657 B, submission 365.771 B, attempt 219.877 B; fixed
policy/bucket/scope state 204,800 B; fixed empty `event_store` placeholder 16,384 B (both fixed
costs are now explicit fields `policy_state_fixed` and `event_store_fixed` in `per_row_bytes` and
in the generated summary); measured link/identity ratio 1.011015.

| Scenario (arithmetic where labelled) | Identities |     Links | Ledger bytes | WAL LSN bytes | Backup archive bytes | Restore target bytes | Restore peak combined bytes |
| ------------------------------------ | ---------: | --------: | -----------: | ------------: | -------------------: | -------------------: | --------------------------: |
| measured workload month (actual)     |    127,100 |   128,500 |   58,499,072 |   156,909,784 |            6,070,674 |           59,056,128 |                 549,392,384 |
| measured workload ×12 arithmetic     |  1,525,200 | 1,542,000 |  699,555,771 | 1,882,917,408 |           72,595,597 |          706,217,274 |               1,904,180,609 |
| 100k-identity month arithmetic       |    100,000 |   101,101 |   46,073,008 |   123,453,803 |            4,781,173 |           46,511,737 |                 523,177,887 |
| 100k-identity ×12 arithmetic         |  1,200,000 | 1,213,218 |  550,445,018 | 1,481,445,640 |           57,121,799 |          555,686,617 |               1,589,065,403 |

Each scenario's `breakdown_bytes` now includes the fixed 16,384-byte empty `event_store` placeholder
alongside identities, links, reservations, attempts and policy state, and sums exactly to
`ledger_bytes` (arithmetic component rounding is folded into the summed ledger; this changes the
earlier pre-QA-fix arithmetic ledger slightly). Formulas: ledger = identities×B_identity +
links×B_link + cycles×B_cycle + submissions×B_submission + attempts×B_attempt + fixed policy state

- fixed event_store placeholder; WAL = identity count × (measured admission_total LSN advance /
  127,100) and excludes later churn/vacuum/backup/restore WAL; archive = ledger bytes × (measured
  archive / measured schema); restore peak = measured source fixed PGDATA overhead + ledger +
  measured target fixed PGDATA overhead + ledger × restored/source schema ratio + archive + measured
  scratch peak. The `twelve_month_x12` scenario keeps policy state and empty `event_store`
  placeholder fixed once; extra monthly `project_usage` period rows are not separately modeled. These are arithmetic
  extrapolations only, not forecasts or approved budgets. The 30-day model covers event payload
  visibility only; identity/link/tombstone rows have no automatic deletion horizon in this model and
  the twelve-month arithmetic assumes none is deleted. Missing inputs: representative ClickHouse
  payload storage/merge/TTL (event_store is an empty placeholder), WAL archiving/replication/standby
  copies, backup-version retention copies, managed-key custody/recovery material storage,
  catalog/fixed PGDATA overhead growth and bloat/compression drift, intended-host C1 hardware/network
  and multi-replica/pool behavior, cross-store C3 recovery and independent failure-domain RPO/RTO,
  and production burst/enforcement behavior.

## Resource cleanup evidence

`cleanup.json` (sampler-lifecycle rerun): container name `quota-capacity-76461-1798302152`,
`container_removed: true`, `host_bind_mounts: 0`, `network_mode: "none"`, `read_only_root: true`,
`tmpfs_limit: "6g"`, `work_dir_removed: true`, `evidence_retained: "/tmp/qc-sampler-lifecycle-full"`,
`docker_prune_or_stop_used: false`. The container ran with `--rm`; host temporary workload input
was removed; `docker ps -a --filter name=^/quota-capacity-...` returned no leftover; no prune,
stop, or other Docker resources were touched.

## Failure-path evidence retention test

`verify-capacity.sh` now traps failures (including injected nonzero exits) and, before exiting
with the original nonzero status, stops any active sampler and both clusters, writes an explicit
`FAILURE` marker (`failure=true`, `status=failed`, `exit_code`, `stage`, `failed_at_utc`), archives
the full partial `evidence` directory, and removes only its own runtime directory. `run.sh` extracts
that archive into the host evidence directory even on failure, records `failure.json` with the exit
code, archive/extraction/marker fields and message, records `cleanup.json`, and propagates the
failure exit status. Success runs still require the container `PASS` marker before modeling.

- Test-only injection: `QUOTA_CAPACITY_FAIL_AT=before_churn` exits 42 in the container after
  admission/lookup samples, sampler TSVs, WAL snapshots, storage snapshots, `outcomes.csv` and state
  assertions have been written, but before churn/backup/restore/PASS.
- Observed host evidence from that injected run (`QUOTA_CAPACITY_PROFILE=smoke`): exit status `42`;
  `raw/FAILURE` with `exit_code=42` and `stage=before_churn`; no `raw/PASS`; `failure.json` with
  `status: "failed"`, `container_exit_code: 42`, `archive_available: true`,
  `archive_extracted: true`, `failure_marker_present: true`; `cleanup.json` with
  `container_removed: true`, `work_dir_removed: true`, `host_bind_mounts: 0`,
  `network_mode: "none"`; and retained raw files including four non-empty pgbench raw logs
  (`pgbench-admission-*`, `pgbench-lookup-*`), `outcomes.csv`, `sampler-admission-measured.tsv`,
  `sampler-lookup-measured.tsv` (non-empty, six-column rows including active `quota_capacity_pgbench`
  sessions), `timings.tsv`, WAL JSON snapshots through `wal-before-churn.json`,
  `storage-after-load.json`, `storage-after-lookup.json`, `assertions-state.log` (with state
  `PASS`), `container.log`, and the extracted full evidence archive.
- Guard test `quota capacity mid-run failure exports raw samples, snapshots and failure marker to
host` exercises this real container run and validates all of those files plus container absence
  and cleanup. It passes alongside the output-directory isolation/concurrency tests and the
  QA-fix, follow-up, sampler/diagnostic and sampler-lifecycle regressions (`22/22`). On container
  failure, `run.sh` prints the structured `raw/FAILURE` marker and any `raw/sampler-*.failure` files
  to stderr rather than tailing `container.log`; the existing `container.log` and raw diagnostics
  remain retained unchanged (see the failure terminal diagnostics follow-up below).

## Output directory isolation regression

`run.sh` now accepts `QUOTA_CAPACITY_OUT` only when it is a new path or an existing empty
directory, and claims it atomically: a new path is created with exclusive `mkdir`, and both new
and existing empty directories get an exclusive `.quota-capacity-run-claim` lock directory
created with `mkdir` and released on exit. A non-empty or non-directory path exits 2 before workload generation, build or
Docker contact, and the runner never removes or rewrites entries in a user-supplied directory.
`raw/` is reserved immediately after the claim before any metadata or logs are written, rather
than being created late during extraction. Default runs create a unique
`mktemp -d .local/quota-capacity/<timestamp>-XXXXXX` directory. This prevents two concurrent runs
from sharing the same output path and prevents archive extraction from merging into a previous
`raw/` tree or stale `PASS`/`FAILURE`/`summary.md`/`model.json`/`evidence.json`/`failure.json`
files from mixing two runs.

Observed regression results (guard suite, 22/22 passing; directory-isolation/concurrency cases):

- Arbitrary non-empty directory containing `keep.txt`, `.hidden-keep` and `nested/nested.txt`:
  run exits 2 with `Refusing to reuse non-empty QUOTA_CAPACITY_OUT: ...`; the complete recursive
  file/directory hash snapshot is unchanged.
- Success → failure reuse attempt: smoke success writes `summary.md`, `model.json`,
  `evidence.json`, `raw/PASS` and `cleanup.json`; a second run with the same output directory and
  `QUOTA_CAPACITY_FAIL_AT=before_churn` exits 2; the recursive hash snapshot is unchanged, no
  `raw/FAILURE` or `failure.json` is created and the original `raw/PASS` remains.
- Failure → success reuse attempt: injected failure (exit 42) writes `raw/FAILURE`, `failure.json`
  and partial raw evidence; a second successful-profile run with the same output directory exits 2;
  the recursive hash snapshot is unchanged, no `summary.md`/`model.json`/`evidence.json` appears
  and the original failure evidence remains intact.
- Simultaneous same-path concurrency: two smoke-success runs launched concurrently against one
  new output path produce exactly one exit 0 and one exit 2 with
  `Refusing to reuse non-empty QUOTA_CAPACITY_OUT`; the winner has a single valid success evidence
  set (`summary.md`, `model.json`, `evidence.json`, `raw/PASS`, `cleanup.json`), no failure
  artifacts, and the claim directory is gone.
- Loser during active writer on an existing empty directory: a second run with failure injection
  launched after the winner has claimed the directory and written `host-meta.json`/`commands.txt`/
  `raw/` exits 2 (not 42) with
  the explicit refusal; stable winner files remain byte-identical, winner exits 0, the injected
  failure is absent from `container.log`, and no `failure.json`/`raw/FAILURE` is created.

## QA follow-up fixes (post-3ee144d review)

Independent QA at `3ee144d` reported three issues, all reproduced and fixed on
`t3/quota-capacity-qa-fixes` (head `56963210b5a083e94d3d74a3ac83b4cc4f451bed` plus uncommitted
QA-fix changes):

1. **Combined WAL interval rates:** `admission_total` and `lookup_total` overwrote `duration_s`
   after `walInterval()` had computed its rates; `wal_lsn_bytes_per_s` was not recomputed. Both
   combined intervals now pass through `recomputeIntervalRates()`, and `model.mjs` asserts every
   interval's `wal_lsn_bytes_per_s`/`wal_bytes_per_s` equals `round(bytes / duration_s, 1)` before
   writing evidence.
2. **Storage snapshot ordering:** `after-load` and `after-lookup` were both captured after lookup.
   `verify-capacity.sh` now captures `storage-after-load` immediately after admission (before
   `analyze_before_lookup` and lookup) with its own `storage_after_load_inspection` WAL interval
   and `wal-after-load-storage.json` boundary; `storage-after-lookup` stays in
   `verification_overhead` after `after-lookup-measured`. The model asserts timestamp ordering
   (`after-load` before `before-lookup-warmup`; `after-lookup` after `after-lookup-measured`) and
   equal quota table/index sizes and row counts, recording `storage_snapshot_order` in evidence.
3. **Measured breakdown completeness:** `one_month_actual.breakdown_bytes` omitted the 16,384-byte
   `event_store` placeholder while `ledger_bytes` included it. All scenario breakdowns now include
   `event_store`, arithmetic `ledger_bytes` is the sum of rounded breakdown components (removing a
   prior 1-byte rounding mismatch), and the model asserts every scenario breakdown sums exactly to
   `ledger_bytes`.

The rerun also records zero-microsecond latency sample counts (`0/2,628` admission,
`2/1,280` lookup in this run) and `latency.method.zero_us_note`, explaining the integer-microsecond
`pgbench` resolution floor and why zero samples remain as valid lower-bound observations rather
than being dropped. Guard regressions were added for all four points. The pre-QA-fix evidence
directory [`evidence/2026-12-26-full`](evidence/2026-12-26-full) is retained untouched; this rerun
is in [`evidence/2026-12-26-qa-fixes`](evidence/2026-12-26-qa-fixes) (see
[`evidence/README.md`](evidence/README.md) for provenance).

## QA re-verification accuracy follow-up

A second independent QA pass re-verified the three QA fixes and requested two accuracy improvements
(plus removal of a duplicate summary blank line), now implemented:

- `after-load` ordering validation was tightened: `validateStorageSnapshotOrder()` in
  `model-validation.mjs` now bounds `storage-after-load` by `wal-after-load-storage` (the boundary
  before `ANALYZE`) rather than only `before-lookup-warmup` (after `ANALYZE`), and also checks the
  boundary precedes `before-lookup-warmup`. A negative regression tampers the `after-load` timestamp
  into the ANALYZE window from the committed raw snapshot values and asserts rejection; another
  case tampers before admission.
- `per_row_bytes` now explicitly includes `event_store_fixed: 16,384`, and the generated summary
  line lists both `fixed policy state 204800 bytes` and `fixed empty event_store placeholder 16384
bytes`; guard assertions check both `model.json` and `summary.md`.
- The duplicate blank line in the generated summary between the latency table and the
  zero-microsecond note was removed.

That follow-up rerun (exit 0, about 38 seconds host wall time) is committed at
[`evidence/2026-12-26-qa-followup`](evidence/2026-12-26-qa-followup); the earlier
`evidence/2026-12-26-full` and `evidence/2026-12-26-qa-fixes` directories remain untouched. The
observation values above are from the later sampler-lifecycle rerun recorded in
[`evidence/2026-12-27-sampler-lifecycle`](evidence/2026-12-27-sampler-lifecycle), while historical
failed-run rows keep their original provenance and numbers.

## Sampler stability and model failure diagnostics (post-6eb3b77 QA)

Final QA at `6eb3b77` saw one guard-suite failure (17/18): the concurrent-run winner exited status 1
with empty stdout/stderr, and a rerun passed. The unconfirmed suspicion was that a very short smoke
lookup produced an empty sampler TSV, the model rejected it, and `run.sh` sent model output only to
`model.stderr.log`.

Investigation outcome: the hypothesis is **consistent with code and timing but the exact scheduling
race was not deterministically reproduced**. Five sequential old-code smoke runs all passed with
lookup measured phases of 0.060–0.070 s and only 1–2 sampler TSV lines. The old sampler ran a
background shell loop spawning a new `psql` per iteration with `sleep 0.05`; in the old short-lookup
window the sampler could lose the race against lookup completion. An instrumented `\watch 0.01`
smoke run measured only 6.7–8.8 ms of active lookup with a single row, confirming that sampler
collection was marginal for smoke lookups. Code inspection confirms that an empty TSV triggers
`empty sampler lookup-measured`, and old `run.sh` redirected model stderr/stdout to files and then
exited 1 without displaying them, producing exactly the observed empty terminal output. Because the
original 17/18 failure was not captured in a failing rerun, this is recorded as the supported failure
path, not claimed as a uniquely confirmed root cause.

Implemented fixes (offline synthetic only; no fabricated samples and no masked failures):

- **Persistent sampler with readiness handshake:** `verify-capacity.sh` copies `sampler.sql` and
  appends `\watch <interval>`, then runs one persistent `psql -XqAt` session per measured phase
  (`0.02` s admission, `0.002` s lookup) with `PGAPPNAME=quota_capacity_sampler`. `sampler_wait_ready`
  polls `pg_stat_activity` until that backend is visible on `postgres` before pgbench starts.
  `sampler.sql` stays query-only. This removes per-iteration psql startup/scheduling from the
  sampling path and records genuine snapshots only. `sampler_stop` now validates lifecycle, exit
  status and stderr (see the lifecycle hardening follow-up below).
- **Model rejects unusable samples with diagnostics:** `validateSamplerRows()` in
  `model-validation.mjs` (used by `model.mjs`) still rejects missing, empty or malformed sampler
  TSV files and now reports the TSV path, error-file path, error-byte count, row number, expected
  column count or invalid count. Current full-run evidence: `sampler-admission-measured.tsv` 1,120
  lines / 428 sample snapshots (all with active pgbench clients), `sampler-lookup-measured.tsv` 152
  lines / 85 sample snapshots (all with active clients), sampler error files 0 bytes.
- **Visible model failures:** `run.sh` captures `model_rc`, writes `failure.json` with
  `"status": "failed"`, `"stage": "model"`, `"model_exit_code"`, log filenames and message, prints
  `model.stderr.log` (and non-empty `model.stdout.log`) to stderr with the retained evidence path,
  and exits with the model exit code. A deterministic guard test installs a fake `node` wrapper
  that intercepts `model.mjs`, prints `simulated model failure: empty sampler lookup-measured` and
  exits 9, then asserts exit status 9, visible stderr diagnostics, `failure.json` fields, retained
  `raw/PASS`, `model.stderr.log`, and absence of `summary.md`/`model.json`/`evidence.json`.
- **Distinct validation bounds:** `validateStorageSnapshotOrder()` reports separate lower-bound and
  upper-bound messages. Tamper tests assert the exact messages: `after-load` before admission is
  rejected as `must not precede after-admission-measured snapshot (lower bound)`; tampering it into
  the ANALYZE window is rejected as `must not follow wal-after-load-storage boundary (upper bound)`;
  boundary-after-before-lookup and `after-lookup` lower-bound cases have distinct messages too.
- **Regression coverage:** guard suite passes `22/22`, including non-empty six-column sampler
  lookup rows in the mid-run failure export, unit validation of empty/malformed sampler rows, the
  deterministic model-failure runner test, the deterministic sampler early-exit test below, and
  the existing directory-isolation/concurrency cases. Repeated smoke runs inside the guard suite
  complete with real lookup sampler observations.

### Sampler lifecycle hardening follow-up (post-QA review)

Independent review found a P2 gap in the prior version: `sampler_stop` sent SIGTERM and waited
while ignoring the kill/wait status, so a persistent `psql` that emitted partial rows and then
exited with an error could be accepted as a complete measurement and succeed with understated
lock-wait peaks. The fix distinguishes intentional termination from premature exit:

- `verify-capacity.sh` tracks `sampler_state` (`idle`/`starting`/`ready`/`stopping`/`stopped`/
  `failed`), `sampler_active_name`, PID and process liveness (including `/proc/<pid>/stat` zombie
  detection), and writes `sampler-<name>.lifecycle.log` for `started`, `ready`, `stopping`,
  `stopped` and `failed` events.
- `sampler_stop` requires a matching ready sampler, rejects a process that already exited or a
  failed `kill -TERM`, and captures `wait` status. Intentional stop is accepted only with exit code
  `143` (the observed SIGTERM termination status) and a zero-byte stderr log; any other status,
  non-empty stderr, invalid lifecycle transition or early exit invokes `sampler_fail`, which writes
  `sampler-<name>.failure` and lifecycle diagnostics, logs the error log, and exits 1 so the failure
  trap preserves full raw evidence with `FAILURE` and no `PASS`. `sampler_start` also passes
  `-v ON_ERROR_STOP=1`; the stderr check still rejects diagnostics independently of status.
- The full rerun's lifecycle logs record `state=started`, `state=ready`,
  `state=stopping intentional_stop=true signal=SIGTERM`, and
  `state=stopped intentional_stop=true exit_code=143 err_bytes=0` for both measured phases; both
  stderr files are 0 bytes.
- Deterministic real-container regression: test-only `QUOTA_CAPACITY_SAMPLER_FAIL_AT=admission-measured`
  schedules a helper that waits for at least two genuine sampler rows during pgbench, then calls
  `pg_terminate_backend` on the sampler backend. The real `psql` writes a FATAL/server-closed/
  connection-lost error to stderr and exits 2; `sampler_stop` rejects it as an early exit, the
  container exits 1 with `raw/FAILURE` (`stage=admission_measured`), and the host retains the
  partial six-column sampler TSV, stderr, lifecycle log, failure file, injection log, pgbench raw
  logs and `failure.json`. No samples are fabricated; the helper only kills the real sampler after
  observing real rows. Guard suite passes `22/22`.

Limitation: sampler observations are best-effort wall-clock snapshots from a persistent `psql`
connection, not guaranteed exact-cadence telemetry under extreme host starvation. The model never
pads or synthesizes rows; an empty, missing or malformed sampler file fails visibly with retained
diagnostics, and an early sampler exit during measurement now fails the run with retained raw
evidence.

## Failure terminal diagnostics follow-up

Independent QA at `ea247cc` found a low-priority diagnostic gap: the container-failure path printed
`tail -n 80 container.log`, which could omit the sampler failure headline because the failure trap
writes a long tail of unrelated initdb/assertion/log files first; the structured cause was present
in `raw/sampler-*.failure` but not visible at the terminal. `run.sh` now calls
`print_failure_diagnostics()` and prints only controlled failure diagnostics to stderr:
`--- raw/FAILURE` (when present) and each `--- raw/sampler-*.failure` file. It no longer dumps the
`container.log` tail, so unrelated log content is not displayed; `container.log`, `raw/FAILURE`,
raw sampler TSV/stderr/lifecycle/failure files, `failure.json`, the failure archive extraction and
the original nonzero exit status are all preserved unchanged. No synthetic samples are generated.

A real fault-injection guard test (`quota capacity failure terminal shows sampler failure headline
without unrelated log tail`) runs the smoke profile with
`QUOTA_CAPACITY_SAMPLER_FAIL_AT=admission-measured`, terminates the real PostgreSQL sampler backend
after genuine partial rows, and verifies that stderr shows the generic `container measurement
failed` line, the full `raw/FAILURE` marker (`stage=admission_measured`), and the full
`raw/sampler-admission-measured.failure` content (including `reason=exited before intentional stop;
sampling is incomplete`, `exit_code=2` and error-byte count). It also asserts that unrelated raw
container-log content (initdb banner, apply-capacity/assertions/initdb-source trailers) is absent
from the terminal, while raw `container.log` still contains that original content, all raw
diagnostic files remain on disk, no `PASS` or success artifacts are created, and the exit status is

1. Guard suite passes `22/22`. This follow-up only changes failure-path terminal display, so the
   existing full-run measurement evidence (from the sampler-lifecycle rerun) remains valid and
   unchanged.

## Independent QA reproduction and metering verification

Independent QA reproduced the committed offline capacity evidence at `ea247cc`: the full profile
passed, guard tests passed `21/21`, smoke runs passed `5/5`, concurrency regressions passed `3/3`,
and both sampler early-exit phases retained partial evidence. Independent QA at `6eb3b77`
independently verified the three metering fixes: combined WAL interval rate recomputation,
after-load/after-lookup storage snapshot ordering, and `event_store` breakdown completeness. The
original intermittent flake was not uniquely root-caused. This reproduction is single-host,
isolated synthetic prototype evidence, non-production; it was independent QA, not a coordinator
self-verification run. It does not satisfy C0 owner acceptance, intended-host C1, cross-domain/
cross-store C3 recovery, managed-key custody/service, or owner-approved budgets/RPO/RTO. The current
local guard suite has `22/22` tests after the terminal diagnostics follow-up; the independent QA
count at `ea247cc` was `21/21`.

## Failed development runs retained

These failures occurred during tool development or measurement-quality review; none is counted as
the post-QA-fix full-run evidence. Rows retain the diagnostics and numbers from the runs in which
they actually occurred (including pre-QA-fix runs); they are not rewritten to match the post-QA-fix
rerun. Each listed correction was verified by a subsequent passing run, including the post-QA-fix
full run recorded above.

| Failure                                                  | Actual diagnostic / observation                                                                                                                                                                                                                                                            | Correction                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Smoke target envelope too small                          | `AssertionError: deterministic padding underflow for prj_capacity_alpha` (smoke 100-item target 32 KiB below event base content)                                                                                                                                                           | Smoke uses the same 128 KiB / 16 KiB envelope targets as full; only counts shrink                                                                                                                                                                                                  |
| Container socket directory missing                       | `FATAL: could not create lock file "/tmp/.../source/socket/.s.PGSQL.5432.lock": No such file or directory`                                                                                                                                                                                 | Create source and target socket directories before `pg_ctl start`                                                                                                                                                                                                                  |
| 30-day pending lease overflows integer parameter         | `value "2592000000" is out of range for type integer` loading `capacity.requests.lease_ms`                                                                                                                                                                                                 | Pending fixture uses a 7-day lease (604,800,000 ms), still longer than all synthetic operation times                                                                                                                                                                               |
| Expectations JSON path double-nested                     | `assertion admission operation kind counts match plan failed: expected <NULL>, got {...}`; later shell variable `OPS_PER_CLIENT` empty and `test 0 -gt 0` exited 1                                                                                                                         | Use `value -> 'kind_counts'` / `value ->> 'ops_per_client'` because each expectations row already holds the category object                                                                                                                                                        |
| Caller-role select on private quota tables               | `ERROR: permission denied for table cycles` when `capacity.run_next_op` ran as `capacity_runner` to find a finish target                                                                                                                                                                   | Added narrow `SECURITY DEFINER` `capacity.resolve_finish_target(...)`; direct private-table read denial remains asserted                                                                                                                                                           |
| Uncertain takeover/refusal lease boundary                | `project state matches plan: prj_capacity_gamma failed: expected refused 3, stale_refused 0; got refused 2, stale_refused 1`                                                                                                                                                               | Set uncertain2 lease 5,000 ms, takeover at t+6,000, refusal at t+7,000 (inside new lease); deterministic `uncertain` outcome with `refused` attempt retained                                                                                                                       |
| Shared UUID link count expectation                       | `shared UUID has independent identities ... expected linked 3, got 4`                                                                                                                                                                                                                      | Beta's overlap source contains the shared UUID, adding one overlap link; expectation now records 4 linked rows explicitly                                                                                                                                                          |
| `capacity.assert_equal` argument type                    | `function capacity.assert_equal(unknown, bigint, jsonb) does not exist` for release/retry event count                                                                                                                                                                                      | Wrap the scalar expected count in `to_jsonb`                                                                                                                                                                                                                                       |
| Restore reopen check without a policy revision           | `assertion restored scopes reopen cleanly against their own checkpoint digest ... failed` because the capacity fixture does not call `apply_recovery_policy`, leaving policy revision/minimum NULL                                                                                         | Restore verification checks open state, key-version requirements, checkpoint digest, integrity faults and exact manifest equality; recovery policy/known-answer reopen stays with the quota-admission correctness suite                                                            |
| Model parser/name defects                                | `ReferenceError: parseTsv is not defined`; `unexpected pgbench log line` (space-separated); `Cannot set properties of undefined (setting 'max_connections')` (hyphen/underscore key mismatch)                                                                                              | Use `readTsv`, whitespace-split pgbench logs, and `admission_measured`/`lookup_measured` keys; `--check` and re-run passed                                                                                                                                                         |
| Sampler grouping/separator defect                        | First full run reported `max active clients 0` despite 4 pgbench clients: `clock_timestamp()` grouped every row separately and psql `-A` emitted `\|` separators                                                                                                                           | Sampler uses one `statement_timestamp()` per statement and `concat_ws(E'\t', ...)`; final sampler shows max 4 active clients and lock waiters                                                                                                                                      |
| Lookup planner statistics absent in exploratory full run | Earlier full run measured lookup p50 80.096 ms / p95 88.951 ms / p99 96.290 ms (17.63 s) with no `ANALYZE`; storage snapshot scans also attributed hint-bit WAL to the lookup interval                                                                                                     | Added explicit timed `analyze_before_lookup` interval before lookup; moved exact-row-count storage captures under separate inspection/verification intervals; then-final lookup p50 0.409 ms / p95 0.902 ms / p99 1.636 ms (pre-QA-fix rerun; post-fix values are reported above)  |
| Short-lookup sampler race / silent model failure         | QA at `6eb3b77` saw one concurrent-winner exit 1 with empty stdout/stderr; old-code smoke lookup measured phase 6.7–8.8 ms active, old sampler spawned `psql` per iteration and an empty TSV raises `empty sampler lookup-measured`; exact flake not reproduced in 5 sequential smoke runs | Persistent `psql \watch` sampler with readiness handshake and 2 ms lookup cadence; model diagnostics include paths; `run.sh` surfaces model stderr and writes `failure.json` (`stage: model`); deterministic fake-model failure test and non-empty sampler assertions pass (22/22) |
| Sampler early exit after partial output missed           | Independent review at P2: `sampler_stop` ignored kill/wait, so persistent `psql` exiting with an error after partial output could be accepted; deterministic injection reproduces real backend termination after >=2 real rows with stderr FATAL, psql exit 2 and incomplete sampling      | Lifecycle state + zombie/liveness checks; `wait` status must be intentional SIGTERM 143 and stderr empty; early exit writes `sampler-<name>.failure`, exits 1 and retains partial TSV/stderr/lifecycle/failure/`raw/FAILURE`; guard test passes (22/22)                            |

## Limits

All limits in the experiment [README.md](README.md#boundaries-and-non-claims) apply: synthetic
PostgreSQL prototype only, one host/container, four clients, one concurrency level, wide synthetic
burst profile, empty `event_store`, no ClickHouse/JetStream/KMS/custody/production behavior, no
intended-host C1, no cross-store C3 or independent failure-domain RPO/RTO, no identity deletion
policy. Independent QA reproduced the committed capacity evidence at `ea247cc` (full pass,
`21/21` guards, `5/5` smoke, `3/3` concurrency regressions, both early-exit phases retaining partial
evidence; single-host isolated, non-production) and verified the three metering fixes at `6eb3b77`;
the original intermittent flake was not uniquely root-caused. That reproduction does not satisfy
C0 owner acceptance, intended-host C1, cross-domain/cross-store C3 recovery, managed-key custody/
service, or owner-approved budgets/RPO/RTO. Sampler observations are best-effort wall-clock
snapshots from a persistent `psql` session; early sampler exit is rejected via lifecycle,
exit-status and stderr checks with raw evidence retained, and model failures are surfaced with
diagnostics rather than hidden or filled with synthetic rows. The owner must separately accept
evidence and budgets before any persistent implementation or activation; no numeric production
ceiling is selected by this run.
