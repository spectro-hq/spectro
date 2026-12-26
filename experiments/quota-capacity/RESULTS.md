# Observed verification record

- Date: 2026-12-26
- Source revision: `56963210b5a083e94d3d74a3ac83b4cc4f451bed` with the QA-fix and follow-up
  accuracy working-tree changes to `experiments/quota-capacity/model.mjs`,
  `experiments/quota-capacity/model-validation.mjs` and
  `experiments/quota-capacity/verify-capacity.sh` (see
  `evidence/2026-12-26-qa-followup/host-meta.json`; prototype files were unchanged). Earlier runs
  are preserved at [`evidence/2026-12-26-full`](evidence/2026-12-26-full) (pre-QA-fix; source
  revision `2bd9d65...` dirty worktree) and [`evidence/2026-12-26-qa-fixes`](evidence/2026-12-26-qa-fixes)
  (first QA-fix rerun); see [`evidence/README.md`](evidence/README.md) for provenance.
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
- Raw evidence copy for this follow-up rerun:
  [`evidence/2026-12-26-qa-followup`](evidence/2026-12-26-qa-followup) (copied from the host
  evidence directory `/tmp/qc-qa-followup`; the container command exited **0** in about 38 seconds
  wall time on the host). The earlier evidence at `evidence/2026-12-26-full` and
  `evidence/2026-12-26-qa-fixes` is retained untouched.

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
operations (0.01 s), excluded from samples. Four clients, two threads, Unix socket, no network
latency.

| Workload                  | Samples | Duration | Throughput/s | p50      | p95       | p99       | max        |
| ------------------------- | ------: | -------: | -----------: | -------- | --------- | --------- | ---------- |
| admission transactions    |   2,628 |   8.60 s |      305.581 | 7.467 ms | 34.937 ms | 50.314 ms | 189.757 ms |
| processor identity lookup |   1,280 |   0.22 s |    5,818.182 | 0.386 ms | 0.769 ms  | 1.110 ms  | 45.198 ms  |

**Zero-microsecond samples:** `pgbench` logs integer-microsecond transaction latency, so very fast
transactions can round to `0 us` at the clock-resolution floor. This rerun recorded
`zero_us_count = 0 / 2,628` for admission and `3 / 1,280` (0.23%, `zero_us_fraction = 0.0023`) for
lookup; earlier evidence also recorded `min_us = 0` samples. Zero samples are retained as valid
lower-bound observations rather than dropped: they can slightly understate `min_us`/`mean_us`, and
sub-millisecond percentiles are resolution-limited (a 0 us sample is not evidence of zero-cost
work). They are wall-clock local-socket measurements, not CPU time; throughput counts all
transactions regardless. The evidence includes `zero_us_count`/`zero_us_fraction` and
`latency.method.zero_us_note`.

Server-internal duration around `quota.admit`/`quota.finish_attempt` (from harness outcomes,
excluding cursor/outcome bookkeeping): admission p50 7.115 ms, p95 33.544 ms, p99 49.981 ms, max
189.567 ms. Admission latency by operation kind (p50/p95/p99): `admit` 19.649/40.917/54.486 ms;
`finish_ack` 4.826/10.449/39.776 ms; `duplicate_ack` 3.025/19.565/22.640 ms; `finish_refused`
37.920/189.757/189.757 ms (n=5); `takeover` 4.321 ms, `expired_ack` 5.367 ms, `finish_uncertain`
4.512 ms (single samples). By project (p50/p95/p99): alpha 10.023/36.456/50.268 ms; beta
7.173/28.698/52.560 ms; gamma 6.212/29.199/81.044 ms. Lookup p50/p95/p99 by project: alpha
0.395/0.765/1.110 ms; beta 0.363/0.790/1.131 ms; gamma 0.314/0.392/0.424 ms.

`pg_stat_activity` sampling (about 10–20 ms loop via separate psql connection): admission measured
133 samples, 132 with active pgbench clients, max 4 active pgbench sessions vs `max_connections` 100
(4% utilization, not saturated), 121 samples with lock waiters, max 3 lock waiters; observed wait
events `Lock:transactionid` 120, `Lock:tuple` 116 (observation counts, not distinct waits). Lookup
measured had only 3 sampler samples (0.22 s run), max 4 active clients, zero lock waiters; sampler
error bytes 0.

**Lookup latency caveat:** the first full exploratory run without an explicit `ANALYZE` after
admission measured lookup p50 80.096 ms, p95 88.951 ms, p99 96.290 ms, max 182.519 ms over 1,280
samples (17.63 s) because planner statistics were absent on freshly inserted rows. A separate timed
`analyze_before_lookup` interval (0.11 s, LSN 83,648 bytes in this follow-up rerun, after the
separate after-load storage inspection boundary) precedes lookup measurement, and the resulting lookup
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
(`2026-12-26T15:22:16.381038Z` after admission at `15:22:16.369831Z` and before the
`wal-after-load-storage` boundary at `15:22:16.471831Z`, which precedes `before-lookup-warmup` at
`15:22:16.645945Z`; after-lookup at `15:22:17.027273Z` follows `after-lookup-measured` at
`15:22:17.017218Z`). `database_size_bytes` differs slightly (137,606,847 vs 137,672,383) because
it includes catalog/system/hint-page accounting outside the compared quota table/index shape.

Churn and maintenance trace (`quota` schema total bytes; dead tuples are the sum of
`n_dead_tup` estimates across all quota tables):

| Snapshot          | Quota schema bytes | Identities bytes | Links bytes | Dead tuples |
| ----------------- | -----------------: | ---------------: | ----------: | ----------: |
| after-load        |         96,575,488 |       65,699,840 |  29,048,832 |     129,633 |
| after-churn       |         97,288,192 |       66,412,544 |  29,048,832 |     134,265 |
| after-vacuum      |         97,501,184 |       66,420,736 |  29,057,024 |         400 |
| after-vacuum-full |         58,499,072 |       32,866,304 |  24,117,248 |           0 |
| after-backup      |         58,499,072 |       32,866,304 |  24,117,248 |           0 |

The load/bloat state is over 1.6× the compacted state; a capacity budget cannot assume only the
compacted size. `VACUUM (ANALYZE)` reclaimed dead-tuple visibility but did not shrink relation
files; `VACUUM (FULL, ANALYZE)` compacted relations and indexes with substantial WAL and rewrite
cost (53.707 MiB LSN WAL measured) and is recorded separately, not as a routine step.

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
| admission_warmup              |   0.11 s |         1,334,248 |   1.272 |    11.568 |         1,320,485 |         13,763 |
| admission_measured            |   8.60 s |       155,418,096 | 148.218 |    17.235 |       153,693,962 |      1,724,134 |
| admission_total               |   8.71 s |       156,752,344 | 149.491 |    17.163 |       155,014,447 |      1,737,897 |
| storage_after_load_inspection |   0.04 s |           500,144 |   0.477 |    11.924 |           671,184 |       -171,040 |
| analyze_before_lookup         |   0.11 s |            83,648 |   0.080 |     0.725 |            77,935 |          5,713 |
| lookup_warmup                 |   0.01 s |                 0 |   0.000 |     0.000 |               680 |           -680 |
| lookup_measured               |   0.22 s |            22,848 |   0.022 |     0.099 |            43,520 |        -20,672 |
| lookup_total                  |   0.23 s |            22,848 |   0.022 |     0.095 |            44,200 |        -21,352 |
| verification_overhead         |   6.38 s |            29,352 |   0.028 |     0.004 |                50 |         29,302 |
| churn                         |   0.30 s |         1,622,800 |   1.548 |     5.159 |         1,580,239 |         42,561 |
| vacuum_analyze                |   0.16 s |         2,034,112 |   1.940 |    12.124 |         1,968,139 |         65,973 |
| vacuum_full                   |   0.47 s |        56,315,464 |  53.707 |   114.269 |        56,146,068 |        169,396 |
| backup_dump                   |   0.47 s |                 0 |   0.000 |     0.000 |               365 |           -365 |
| target_restore                |   1.70 s |        50,893,704 |  48.536 |    28.551 |        50,715,972 |        177,732 |

Source LSN advance from before-admission-warmup to after-backup: 217,372,120 bytes; attributed
interval sum 217,360,712 bytes; unattributed storage/snapshot gaps 11,408 bytes. The short
`storage_after_load_inspection` interval shows LSN advance 500,144 against a delayed
`pg_stat_wal` delta of 671,184 bytes (counter lag from the preceding admission interval), and
`analyze_before_lookup` also shows short-interval counter lag; the LSN advance remains the primary
generated-WAL measure and the asynchronous-stats caveat is retained. Read-only lookup transactions
produced ~18 LSN bytes per request on average (22,848 / 1,280) in this follow-up rerun—smaller than
earlier evidence because the after-load storage scan preceded lookup work and set read hints;
remaining bytes include harness unlogged-progress transaction commit records. The lookup LSN
advance is reported as measured and excluded from the admission-load arithmetic.

## Protected synthetic backup and parallel restore

- Backup: `pg_dump -Fc -d capacity_source -n quota`, archive 6,070,619 bytes (5.789 MiB), SHA-256
  `7d233372d6b952bb65df1727cd3a6f7084137e2911aa27f3b4a790b279870d62`, file mode `600`, owner
  `postgres:postgres`, directory mode `700`, 87 TOC lines, no `capacity` harness schema/table in
  the archive (TOC scanned and asserted). Backup dump WAL LSN 0 / `pg_stat_wal` 365 bytes; source
  temp files/bytes delta 0; source PGDATA 381,520 KiB, backup dir 5,932 KiB, scratch 0 at capture.
- Restore: `pg_restore --exit-on-error -j 2` into `capacity_restored` in a second fresh `initdb`
  cluster in the same container while the source stayed intact; duration 1.70 s; 28 storage samples
  during restore; peak combined storage 549,359,616 bytes (523.910 MiB) = source PGDATA 381,520 KiB
  - target PGDATA 149,032 KiB + archive 5,932 KiB + scratch 0. `source PGDATA` includes WAL
    segments and initdb base overhead; the quota-only sum (source quota schema 55.789 MiB + archive
    5.789 MiB + restored quota schema 56.320 MiB + scratch 0) is 123,625,819 bytes (117.899 MiB).
    Client-side restore scratch directory peak/final was 0 KiB; the target database reported
    8 temporary files / 17,473,536 temp bytes (16.66 MiB) during parallel restore (backend sort temp
    space under target PGDATA, included in the sampled target PGDATA) and target restore WAL LSN
    50,893,704 bytes (48.536 MiB).
- Restored quota schema 59,056,128 bytes (56.320 MiB; 1.0095× source compacted schema); restored
  database size 67,245,759 bytes; target WAL directory 67,108,864 bytes. Manifest SHA-256 equal
  source/restored: `d298edad2ff61e62bce0f56484fcc0cd7700097a7f031b7640de76ae8844f6cf`; state summary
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
| measured workload month (actual)     |    127,100 |   128,500 |   58,499,072 |   156,752,344 |            6,070,619 |           59,056,128 |                 549,359,616 |
| measured workload ×12 arithmetic     |  1,525,200 | 1,542,000 |  699,555,771 | 1,881,028,128 |           72,594,939 |          706,217,274 |               1,904,147,184 |
| 100k-identity month arithmetic       |    100,000 |   101,101 |   46,073,008 |   123,329,932 |            4,781,130 |           46,511,737 |                 523,145,075 |
| 100k-identity ×12 arithmetic         |  1,200,000 | 1,213,218 |  550,445,018 | 1,479,959,188 |           57,121,282 |          555,686,617 |               1,589,032,117 |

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

`cleanup.json` (follow-up rerun): container name `quota-capacity-53874-1798298518`,
`container_removed: true`, `host_bind_mounts: 0`, `network_mode: "none"`, `read_only_root: true`,
`tmpfs_limit: "6g"`, `work_dir_removed: true`, `evidence_retained: "/tmp/qc-qa-followup"`,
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
  `sampler-lookup-measured.tsv`, `timings.tsv`, WAL JSON snapshots through `wal-before-churn.json`,
  `storage-after-load.json`, `storage-after-lookup.json`, `assertions-state.log` (with state
  `PASS`), `container.log`, and the extracted full evidence archive.
- Guard test `quota capacity mid-run failure exports raw samples, snapshots and failure marker to
host` exercises this real container run and validates all of those files plus container absence
  and cleanup. It passes alongside the output-directory isolation/concurrency tests and the
  QA-fix and follow-up regressions (`18/18`).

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

Observed regression results (guard suite, 18/18 passing; directory-isolation/concurrency cases):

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

The full rerun (exit 0, about 38 seconds host wall time) is committed at
[`evidence/2026-12-26-qa-followup`](evidence/2026-12-26-qa-followup); the earlier
`evidence/2026-12-26-full` and `evidence/2026-12-26-qa-fixes` directories remain untouched, and
the observation values above are from this follow-up run while historical failed-run rows keep
their original provenance and numbers.

## Failed development runs retained

These failures occurred during tool development or measurement-quality review; none is counted as
the post-QA-fix full-run evidence. Rows retain the diagnostics and numbers from the runs in which
they actually occurred (including pre-QA-fix runs); they are not rewritten to match the post-QA-fix
rerun. Each listed correction was verified by a subsequent passing run, including the post-QA-fix
full run recorded above.

| Failure                                                  | Actual diagnostic / observation                                                                                                                                                                    | Correction                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Smoke target envelope too small                          | `AssertionError: deterministic padding underflow for prj_capacity_alpha` (smoke 100-item target 32 KiB below event base content)                                                                   | Smoke uses the same 128 KiB / 16 KiB envelope targets as full; only counts shrink                                                                                                                                                                                                 |
| Container socket directory missing                       | `FATAL: could not create lock file "/tmp/.../source/socket/.s.PGSQL.5432.lock": No such file or directory`                                                                                         | Create source and target socket directories before `pg_ctl start`                                                                                                                                                                                                                 |
| 30-day pending lease overflows integer parameter         | `value "2592000000" is out of range for type integer` loading `capacity.requests.lease_ms`                                                                                                         | Pending fixture uses a 7-day lease (604,800,000 ms), still longer than all synthetic operation times                                                                                                                                                                              |
| Expectations JSON path double-nested                     | `assertion admission operation kind counts match plan failed: expected <NULL>, got {...}`; later shell variable `OPS_PER_CLIENT` empty and `test 0 -gt 0` exited 1                                 | Use `value -> 'kind_counts'` / `value ->> 'ops_per_client'` because each expectations row already holds the category object                                                                                                                                                       |
| Caller-role select on private quota tables               | `ERROR: permission denied for table cycles` when `capacity.run_next_op` ran as `capacity_runner` to find a finish target                                                                           | Added narrow `SECURITY DEFINER` `capacity.resolve_finish_target(...)`; direct private-table read denial remains asserted                                                                                                                                                          |
| Uncertain takeover/refusal lease boundary                | `project state matches plan: prj_capacity_gamma failed: expected refused 3, stale_refused 0; got refused 2, stale_refused 1`                                                                       | Set uncertain2 lease 5,000 ms, takeover at t+6,000, refusal at t+7,000 (inside new lease); deterministic `uncertain` outcome with `refused` attempt retained                                                                                                                      |
| Shared UUID link count expectation                       | `shared UUID has independent identities ... expected linked 3, got 4`                                                                                                                              | Beta's overlap source contains the shared UUID, adding one overlap link; expectation now records 4 linked rows explicitly                                                                                                                                                         |
| `capacity.assert_equal` argument type                    | `function capacity.assert_equal(unknown, bigint, jsonb) does not exist` for release/retry event count                                                                                              | Wrap the scalar expected count in `to_jsonb`                                                                                                                                                                                                                                      |
| Restore reopen check without a policy revision           | `assertion restored scopes reopen cleanly against their own checkpoint digest ... failed` because the capacity fixture does not call `apply_recovery_policy`, leaving policy revision/minimum NULL | Restore verification checks open state, key-version requirements, checkpoint digest, integrity faults and exact manifest equality; recovery policy/known-answer reopen stays with the quota-admission correctness suite                                                           |
| Model parser/name defects                                | `ReferenceError: parseTsv is not defined`; `unexpected pgbench log line` (space-separated); `Cannot set properties of undefined (setting 'max_connections')` (hyphen/underscore key mismatch)      | Use `readTsv`, whitespace-split pgbench logs, and `admission_measured`/`lookup_measured` keys; `--check` and re-run passed                                                                                                                                                        |
| Sampler grouping/separator defect                        | First full run reported `max active clients 0` despite 4 pgbench clients: `clock_timestamp()` grouped every row separately and psql `-A` emitted `\|` separators                                   | Sampler uses one `statement_timestamp()` per statement and `concat_ws(E'\t', ...)`; final sampler shows max 4 active clients and lock waiters                                                                                                                                     |
| Lookup planner statistics absent in exploratory full run | Earlier full run measured lookup p50 80.096 ms / p95 88.951 ms / p99 96.290 ms (17.63 s) with no `ANALYZE`; storage snapshot scans also attributed hint-bit WAL to the lookup interval             | Added explicit timed `analyze_before_lookup` interval before lookup; moved exact-row-count storage captures under separate inspection/verification intervals; then-final lookup p50 0.409 ms / p95 0.902 ms / p99 1.636 ms (pre-QA-fix rerun; post-fix values are reported above) |

## Limits

All limits in the experiment [README.md](README.md#boundaries-and-non-claims) apply: synthetic
PostgreSQL prototype only, one host/container, four clients, one concurrency level, wide synthetic
burst profile, empty `event_store`, no ClickHouse/JetStream/KMS/custody/production behavior, no
intended-host C1, no cross-store C3 or independent failure-domain RPO/RTO, no identity deletion
policy, and no independent review or reproduction yet. The owner must separately accept evidence
and budgets before any persistent implementation or activation; no numeric production ceiling is
selected by this run.
