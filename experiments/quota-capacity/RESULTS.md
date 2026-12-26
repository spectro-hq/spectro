# Observed verification record

- Date: 2026-12-26
- Source revision: `2bd9d65433e72bd8f0d2352be1f2b197b6981944` with the working-tree additions in
  this directory and `tests/operations/quota-capacity-guards.test.mjs` (see `host-meta.json`;
  prototype files were unchanged)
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
- Raw evidence copy: [`evidence/2026-12-26-full`](evidence/2026-12-26-full) (copied from the
  original host evidence directory `/tmp/qc-final-b`; the container command exited **0** in about
  39 seconds wall time on the host)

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
| admission transactions    |   2,628 |   9.02 s |      291.353 | 7.874 ms | 34.821 ms | 50.291 ms | 158.585 ms |
| processor identity lookup |   1,280 |   0.32 s |    4,000.000 | 0.409 ms | 0.902 ms  | 1.636 ms  | 46.615 ms  |

Server-internal duration around `quota.admit`/`quota.finish_attempt` (from harness outcomes,
excluding cursor/outcome bookkeeping): admission p50 7.487 ms, p95 33.341 ms, p99 49.753 ms, max
158.389 ms. Admission latency by operation kind (p50/p95/p99): `admit` 21.572/41.874/53.541 ms;
`finish_ack` 4.740/10.677/37.295 ms; `duplicate_ack` 4.606/21.328/44.486 ms; `finish_refused`
27.066/158.585/158.585 ms (n=5); `takeover` 4.425 ms, `expired_ack` 6.376 ms, `finish_uncertain`
4.887 ms (single samples). By project (p50/p95/p99): alpha 11.053/35.973/51.449 ms; beta
7.462/26.688/45.516 ms; gamma 6.048/31.847/57.014 ms. Lookup p50/p95/p99 by project: alpha
0.422/0.922/6.612 ms; beta 0.388/0.808/1.021 ms; gamma 0.313/0.388/0.580 ms.

`pg_stat_activity` sampling (about 10–20 ms loop via separate psql connection): admission measured
144 samples, 143 with active pgbench clients, max 4 active pgbench sessions vs `max_connections` 100
(4% utilization, not saturated), 130 samples with lock waiters, max 3 lock waiters; observed wait
events `Lock:transactionid` 127, `Lock:tuple` 111, `LWLock:WALBufMapping` 1, `LWLock:WALInsert` 1
(observation counts, not distinct waits). Lookup measured had only 4 sampler samples (0.32 s run),
max 4 active clients, zero lock waiters; sampler error bytes 0.

**Lookup latency caveat:** the first full exploratory run without an explicit `ANALYZE` after
admission measured lookup p50 80.096 ms, p95 88.951 ms, p99 96.290 ms, max 182.519 ms over 1,280
samples (17.63 s) because planner statistics were absent on freshly inserted rows. A separate timed
`analyze_before_lookup` interval (0.12 s, LSN 78,352 bytes) now precedes lookup measurement, and the
resulting lookup latency above is reported with that preparation step disclosed. Without that step
the prototype identity lookup was much slower; this is retained as a development observation.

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
| database size (catalog/system included; WAL directory separate)                                                                 |           - |           - |  99,751,615 |

These total 55.789 MiB (36.297 MiB table + 19.492 MiB index) for 127,100 identities / 128,500
links. Raw snapshots also contain per-index sizes, `pg_stat_user_tables` live/dead tuple counts,
and full settings.

Churn and maintenance trace (`quota` schema total bytes; dead tuples are the sum of
`n_dead_tup` estimates across all quota tables):

| Snapshot          | Quota schema bytes | Identities bytes | Links bytes | Dead tuples |
| ----------------- | -----------------: | ---------------: | ----------: | ----------: |
| after-load        |         97,124,352 |       66,314,240 |  29,024,256 |     129,383 |
| after-churn       |         97,837,056 |       67,026,944 |  29,024,256 |     134,304 |
| after-vacuum      |         98,050,048 |       67,035,136 |  29,032,448 |         400 |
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

| Interval              | Duration | LSN advance bytes | LSN MiB | LSN MiB/s | pg_stat_wal bytes | LSN-stat delta |
| --------------------- | -------: | ----------------: | ------: | --------: | ----------------: | -------------: |
| admission_warmup      |   0.11 s |         1,308,520 |   1.248 |    11.345 |         1,294,725 |         13,795 |
| admission_measured    |   9.02 s |       155,651,264 | 148.441 |    16.457 |       153,926,724 |      1,724,540 |
| admission_total       |   9.13 s |       156,959,784 | 149.689 |    16.595 |       155,221,449 |      1,738,335 |
| analyze_before_lookup |   0.12 s |            78,352 |   0.075 |     0.623 |            77,663 |            689 |
| lookup_warmup         |   0.02 s |            10,632 |   0.010 |     0.507 |            10,178 |            454 |
| lookup_measured       |   0.32 s |           543,600 |   0.518 |     1.620 |           520,238 |         23,362 |
| lookup_total          |   0.34 s |           554,232 |   0.529 |     1.652 |           530,416 |         23,816 |
| verification_overhead |   6.67 s |             3,552 |   0.003 |     0.001 |             3,340 |            212 |
| churn                 |   0.30 s |         1,630,320 |   1.555 |     5.183 |         1,587,743 |         42,577 |
| vacuum_analyze        |   0.16 s |         2,008,424 |   1.915 |    11.971 |         1,948,735 |         59,689 |
| vacuum_full           |   0.51 s |        56,315,872 |  53.707 |   105.308 |        56,146,589 |        169,283 |
| backup_dump           |   0.49 s |                 0 |   0.000 |     0.000 |               365 |           -365 |
| target_restore        |   1.71 s |        50,894,816 |  48.537 |    28.384 |        50,717,055 |        177,761 |

Source LSN advance from before-admission-warmup to after-backup: 217,568,080 bytes; attributed
interval sum 217,550,536 bytes; unattributed storage/snapshot gaps 17,544 bytes. Read-only lookup
transactions still produced ~425 LSN bytes per request on average (543,600 / 1,280), which includes
harness unlogged-progress transaction commit records and first-read hint-bit/page-dirty effects on
freshly written rows; read-only workloads are not zero-WAL in this fresh-data measurement. The
lookup LSN advance is reported as measured and excluded from the admission-load arithmetic.

## Protected synthetic backup and parallel restore

- Backup: `pg_dump -Fc -d capacity_source -n quota`, archive 6,070,567 bytes (5.789 MiB), SHA-256
  `4ca3c0754c754b6ddcedb8dc716d4462fbffa2e4f4bcaadb6adad6f1b6d43315`, file mode `600`, owner
  `postgres:postgres`, directory mode `700`, 87 TOC lines, no `capacity` harness schema/table in
  the archive (TOC scanned and asserted). Backup dump WAL LSN 0 / `pg_stat_wal` 365 bytes; source
  temp files/bytes delta 0; source PGDATA 381,608 KiB, backup dir 5,932 KiB, scratch 0 at capture.
- Restore: `pg_restore --exit-on-error -j 2` into `capacity_restored` in a second fresh `initdb`
  cluster in the same container while the source stayed intact; duration 1.71 s; 29 storage samples
  during restore; peak combined storage 555,315,200 bytes (529.590 MiB) = source PGDATA 381,608 KiB
  - target PGDATA 154,760 KiB + archive 5,932 KiB + scratch 0. `source PGDATA` includes WAL
    segments and initdb base overhead; the quota-only sum (source quota schema 55.789 MiB + archive
    5.789 MiB + restored quota schema 56.320 MiB + scratch 0) is 123,625,767 bytes (117.899 MiB).
    Client-side restore scratch directory peak/final was 0 KiB; the target database reported
    8 temporary files / 17,473,536 temp bytes (16.66 MiB) during parallel restore (backend sort temp
    space under target PGDATA, included in the sampled target PGDATA) and target restore WAL LSN
    50,894,816 bytes (48.537 MiB).
- Restored quota schema 59,056,128 bytes (56.320 MiB; 1.0095× source compacted schema); restored
  database size 67,245,759 bytes; target WAL directory 67,108,864 bytes. Manifest SHA-256 equal
  source/restored: `ff792243ffdbf16cf9a55faa6af226ca7ea17733f752568a8f076c3472df7e0c`; state summary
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
policy/bucket/scope state 204,800 B; measured link/identity ratio 1.011015.

| Scenario (arithmetic where labelled) | Identities |     Links | Ledger bytes | WAL LSN bytes | Backup archive bytes | Restore target bytes | Restore peak combined bytes |
| ------------------------------------ | ---------: | --------: | -----------: | ------------: | -------------------: | -------------------: | --------------------------: |
| measured workload month (actual)     |    127,100 |   128,500 |   58,499,072 |   156,959,784 |            6,070,567 |           59,056,128 |                 555,315,200 |
| measured workload ×12 arithmetic     |  1,525,200 | 1,542,000 |  699,539,388 | 1,883,517,408 |           72,592,617 |          706,200,735 |               1,904,202,051 |
| 100k-identity month arithmetic       |    100,000 |   101,101 |   46,056,624 |   123,493,142 |            4,779,389 |           46,495,197 |                 523,200,522 |
| 100k-identity ×12 arithmetic         |  1,200,000 | 1,213,218 |  550,428,633 | 1,481,917,709 |           57,119,092 |          555,670,077 |               1,589,087,115 |

Formulas: ledger = identities×B_identity + links×B_link + cycles×B_cycle + submissions×B_submission

- attempts×B_attempt + fixed policy state; WAL = identity count × (measured admission_total LSN
  advance / 127,100) and excludes later churn/vacuum/backup/restore WAL; archive = ledger bytes ×
  (measured archive / measured schema); restore peak = measured source fixed PGDATA overhead +
  ledger + measured target fixed PGDATA overhead + ledger × restored/source schema ratio + archive +
  measured scratch peak. The `twelve_month_x12` scenario keeps policy state fixed once; extra
  monthly `project_usage` period rows are not separately modeled. These are arithmetic
  extrapolations only, not forecasts or approved budgets. The 30-day model covers event payload
  visibility only; identity/link/tombstone rows have no automatic deletion horizon in this model and
  the twelve-month arithmetic assumes none is deleted. Missing inputs: representative ClickHouse
  payload storage/merge/TTL (event_store is an empty placeholder), WAL archiving/replication/standby
  copies, backup-version retention copies, managed-key custody/recovery material storage,
  catalog/fixed PGDATA overhead growth and bloat/compression drift, intended-host C1 hardware/network
  and multi-replica/pool behavior, cross-store C3 recovery and independent failure-domain RPO/RTO,
  and production burst/enforcement behavior.

## Resource cleanup evidence

`cleanup.json`: container name `quota-capacity-23705-1798295684`, `container_removed: true`,
`host_bind_mounts: 0`, `network_mode: "none"`, `read_only_root: true`, `tmpfs_limit: "6g"`,
`work_dir_removed: true`, `evidence_retained: "/tmp/qc-final-b"`,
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
  and cleanup. It passes alongside the output-directory isolation and concurrency tests and the
  other guard tests (`13/13`).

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

Observed regression results (guard suite, 13/13 passing):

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

## Failed development runs retained

These failures occurred during tool development or measurement-quality review; none was counted
as final capacity evidence. The fixes are in the current files and the final full run exited 0
with all assertions passing.

| Failure                                                  | Actual diagnostic / observation                                                                                                                                                                    | Correction                                                                                                                                                                                                              |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Smoke target envelope too small                          | `AssertionError: deterministic padding underflow for prj_capacity_alpha` (smoke 100-item target 32 KiB below event base content)                                                                   | Smoke uses the same 128 KiB / 16 KiB envelope targets as full; only counts shrink                                                                                                                                       |
| Container socket directory missing                       | `FATAL: could not create lock file "/tmp/.../source/socket/.s.PGSQL.5432.lock": No such file or directory`                                                                                         | Create source and target socket directories before `pg_ctl start`                                                                                                                                                       |
| 30-day pending lease overflows integer parameter         | `value "2592000000" is out of range for type integer` loading `capacity.requests.lease_ms`                                                                                                         | Pending fixture uses a 7-day lease (604,800,000 ms), still longer than all synthetic operation times                                                                                                                    |
| Expectations JSON path double-nested                     | `assertion admission operation kind counts match plan failed: expected <NULL>, got {...}`; later shell variable `OPS_PER_CLIENT` empty and `test 0 -gt 0` exited 1                                 | Use `value -> 'kind_counts'` / `value ->> 'ops_per_client'` because each expectations row already holds the category object                                                                                             |
| Caller-role select on private quota tables               | `ERROR: permission denied for table cycles` when `capacity.run_next_op` ran as `capacity_runner` to find a finish target                                                                           | Added narrow `SECURITY DEFINER` `capacity.resolve_finish_target(...)`; direct private-table read denial remains asserted                                                                                                |
| Uncertain takeover/refusal lease boundary                | `project state matches plan: prj_capacity_gamma failed: expected refused 3, stale_refused 0; got refused 2, stale_refused 1`                                                                       | Set uncertain2 lease 5,000 ms, takeover at t+6,000, refusal at t+7,000 (inside new lease); deterministic `uncertain` outcome with `refused` attempt retained                                                            |
| Shared UUID link count expectation                       | `shared UUID has independent identities ... expected linked 3, got 4`                                                                                                                              | Beta's overlap source contains the shared UUID, adding one overlap link; expectation now records 4 linked rows explicitly                                                                                               |
| `capacity.assert_equal` argument type                    | `function capacity.assert_equal(unknown, bigint, jsonb) does not exist` for release/retry event count                                                                                              | Wrap the scalar expected count in `to_jsonb`                                                                                                                                                                            |
| Restore reopen check without a policy revision           | `assertion restored scopes reopen cleanly against their own checkpoint digest ... failed` because the capacity fixture does not call `apply_recovery_policy`, leaving policy revision/minimum NULL | Restore verification checks open state, key-version requirements, checkpoint digest, integrity faults and exact manifest equality; recovery policy/known-answer reopen stays with the quota-admission correctness suite |
| Model parser/name defects                                | `ReferenceError: parseTsv is not defined`; `unexpected pgbench log line` (space-separated); `Cannot set properties of undefined (setting 'max_connections')` (hyphen/underscore key mismatch)      | Use `readTsv`, whitespace-split pgbench logs, and `admission_measured`/`lookup_measured` keys; `--check` and re-run passed                                                                                              |
| Sampler grouping/separator defect                        | First full run reported `max active clients 0` despite 4 pgbench clients: `clock_timestamp()` grouped every row separately and psql `-A` emitted `\|` separators                                   | Sampler uses one `statement_timestamp()` per statement and `concat_ws(E'\t', ...)`; final sampler shows max 4 active clients and lock waiters                                                                           |
| Lookup planner statistics absent in exploratory full run | Earlier full run measured lookup p50 80.096 ms / p95 88.951 ms / p99 96.290 ms (17.63 s) with no `ANALYZE`; storage snapshot scans also attributed hint-bit WAL to the lookup interval             | Added explicit timed `analyze_before_lookup` interval before lookup; moved exact-row-count storage captures under `verification_overhead`; final lookup p50 0.409 ms / p95 0.902 ms / p99 1.636 ms                      |

## Limits

All limits in the experiment [README.md](README.md#boundaries-and-non-claims) apply: synthetic
PostgreSQL prototype only, one host/container, four clients, one concurrency level, wide synthetic
burst profile, empty `event_store`, no ClickHouse/JetStream/KMS/custody/production behavior, no
intended-host C1, no cross-store C3 or independent failure-domain RPO/RTO, no identity deletion
policy, and no independent review or reproduction yet. The owner must separately accept evidence
and budgets before any persistent implementation or activation; no numeric production ceiling is
selected by this run.
