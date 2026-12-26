# Quota capacity measurement summary

- Source revision: `8815b8312d89c9e9d012f7c0b4b736d1a0dd4d75` (worktree dirty: `true`)
- Image: `postgres:18-alpine` `sha256:6def1cb8d5ffa3443c527419cc13f395ab328c27bf90fcb1e80831aae4103bc3`
- Generator seed: `20261226`; profile: `full`
- Container: `--network none --read-only`, 2 CPUs, 4 GiB memory, tmpfs 6g
- Host: Darwin arm64, 10 CPUs, 34359738368 bytes memory

## Admission workload latency (measured phase, warm-up excluded)

| Workload                  | Samples | Duration s | Throughput /s | p50      | p95       | p99       | max        |
| ------------------------- | ------- | ---------- | ------------- | -------- | --------- | --------- | ---------- |
| admission                 | 2628    | 8.66       | 303.464       | 7.732 ms | 31.959 ms | 50.347 ms | 149.615 ms |
| processor identity lookup | 1280    | 0.26       | 4923.077      | 0.408 ms | 0.902 ms  | 2.045 ms  | 48.759 ms  |

- Zero-microsecond samples (pgbench integer-microsecond clock-resolution floor): admission 0/2628, lookup 3/1280. They remain in the sample set as valid lower-bound observations; min/mean can be slightly understated and sub-millisecond percentiles are resolution-limited.

## Lock waits and connection saturation

| Phase              | Samples | Max active clients | Max connections | Utilization | Lock-wait samples | Max lock waiters |
| ------------------ | ------- | ------------------ | --------------- | ----------- | ----------------- | ---------------- |
| admission measured | 428     | 4                  | 100             | 0.04        | 394               | 3                |
| lookup measured    | 85      | 4                  | 100             | 0.04        | 0                 | 0                |

## Quota table storage (final post-maintenance, table bytes + index bytes = total)

| Group                                           | Table bytes | Index bytes | Total bytes |
| ----------------------------------------------- | ----------- | ----------- | ----------- |
| identities                                      | 23.102 MiB  | 8.242 MiB   | 31.344 MiB  |
| links                                           | 12.406 MiB  | 10.594 MiB  | 23 MiB      |
| reservations                                    | 576 KiB     | 408 KiB     | 984 KiB     |
| attempts                                        | 128 KiB     | 152 KiB     | 280 KiB     |
| policy_state                                    | 96 KiB      | 104 KiB     | 200 KiB     |
| event_store                                     | 8 KiB       | 8 KiB       | 16 KiB      |
| quota schema total                              | 36.297 MiB  | 19.492 MiB  | 55.789 MiB  |
| database size (incl. catalog, WAL dir separate) | -           | -           | 95.123 MiB  |

## Churn and maintenance size trace

| Snapshot          | Quota schema bytes | Identities | Links      | Dead tuples (all quota tables) |
| ----------------- | ------------------ | ---------- | ---------- | ------------------------------ |
| after-load        | 92.43 MiB          | 62.938 MiB | 27.727 MiB | 129722                         |
| after-churn       | 93.141 MiB         | 63.648 MiB | 27.727 MiB | 134353                         |
| after-vacuum      | 93.344 MiB         | 63.656 MiB | 27.734 MiB | 400                            |
| after-vacuum-full | 55.789 MiB         | 31.344 MiB | 23 MiB     | 0                              |
| after-backup      | 55.789 MiB         | 31.344 MiB | 23 MiB     | 0                              |

## WAL intervals (cluster-wide isolated database statistics)

| Interval                      | Duration s | LSN advance bytes | LSN MB  | LSN/s         | pg_stat_wal bytes | LSN-stat delta |
| ----------------------------- | ---------- | ----------------- | ------- | ------------- | ----------------- | -------------- |
| admission_warmup              | 0.11       | 1317424           | 1.256   | 11.422 MiB/s  | 1303730           | 13694          |
| admission_measured            | 8.66       | 155592360         | 148.384 | 17.134 MiB/s  | 153867727         | 1724633        |
| admission_total               | 8.77       | 156909784         | 149.641 | 17.063 MiB/s  | 155171457         | 1738327        |
| storage_after_load_inspection | 0.04       | 0                 | 0       | 0 MiB/s       | 771812            | -771812        |
| analyze_before_lookup         | 0.11       | 584256            | 0.557   | 5.065 MiB/s   | 77807             | 506449         |
| lookup_warmup                 | 0.02       | 0                 | 0       | 0 MiB/s       | 680               | -680           |
| lookup_measured               | 0.26       | 36976             | 0.035   | 0.136 MiB/s   | 43520             | -6544          |
| lookup_total                  | 0.28       | 36976             | 0.035   | 0.126 MiB/s   | 44200             | -7224          |
| verification_overhead         | 6.61       | 15224             | 0.015   | 0.002 MiB/s   | 50                | 15174          |
| churn                         | 0.36       | 1681088           | 1.603   | 4.453 MiB/s   | 1637943           | 43145          |
| vacuum_analyze                | 0.16       | 1995560           | 1.903   | 11.894 MiB/s  | 1934601           | 60959          |
| vacuum_full                   | 0.49       | 56315920          | 53.707  | 109.606 MiB/s | 56146191          | 169729         |
| backup_dump                   | 0.47       | 0                 | 0       | 0 MiB/s       | 365               | -365           |
| target_restore                | 1.59       | 50892816          | 48.535  | 30.525 MiB/s  | 50715114          | 177702         |

- Source LSN advance from before-admission-warmup to after-backup: 217554896 bytes; attributed intervals: 217538808 bytes; unattributed storage/snapshot gaps: 16088 bytes.
- Lookup latency was measured after the explicit analyze_before_lookup interval; without planner statistics an earlier exploratory run showed much slower scans (see RESULTS.md retained development failures).

## Backup and parallel restore

| Metric                                         | Value                                                                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Backup archive                                 | 6070674 bytes (5.789 MiB), mode 600                                                                           |
| Backup sha256                                  | `4cfd900398f99b57d60545147bb3f150b004a6d33b429aea66af4e2835b5526c`                                            |
| Backup TOC lines                               | 87                                                                                                            |
| Archive / quota schema ratio                   | 0.1038                                                                                                        |
| Restore duration (parallel jobs=2)             | 1.59 s                                                                                                        |
| Restore peak combined storage                  | 549392384 bytes (523.941 MiB)                                                                                 |
| Quota schema + archive + restored quota schema | 123625874 bytes (117.899 MiB)                                                                                 |
| Restore peak components (KiB)                  | {"source_pgdata":381552,"target_pgdata":149032,"backup_archive":5932,"restore_scratch":0,"tmpfs_used":560720} |
| Restore scratch space                          | {"final_scratch_kb":0,"peak_scratch_kb":0}                                                                    |
| Restored quota schema bytes                    | 59056128 (56.32 MiB)                                                                                          |
| Manifest equal                                 | true                                                                                                          |
| Restore verification                           | pending=200, uncertain=300, tombstones=5000, open scopes=3                                                    |

- Pending/uncertain records included in measured table/index sizes: identities pending=200 (35400 tuple bytes), uncertain=300 (53700 tuple bytes); cycles publishing=2, uncertain=3; attempts publishing=2, uncertain=2, stale_ack=1.

## One-month measured and twelve-month arithmetic scenarios

| Scenario                       | Identities | Links   | Ledger bytes            | WAL LSN bytes           | Backup bytes          | Restore target | Restore peak combined |
| ------------------------------ | ---------- | ------- | ----------------------- | ----------------------- | --------------------- | -------------- | --------------------- |
| measured_workload_month_actual | 127100     | 128500  | 58499072 (55.789 MiB)   | 156909784 (149.641 MiB) | 6070674 (5.789 MiB)   | 56.32 MiB      | 523.941 MiB           |
| twelve_month_x12               | 1525200    | 1542000 | 699555771 (667.148 MiB) | 1882917408 (1.754 GiB)  | 72595597 (69.233 MiB) | 673.501 MiB    | 1.773 GiB             |
| one_month_100k                 | 100000     | 101101  | 46073008 (43.939 MiB)   | 123453803 (117.735 MiB) | 4781173 (4.56 MiB)    | 44.357 MiB     | 498.941 MiB           |
| twelve_month_100k              | 1200000    | 1213218 | 550445018 (524.945 MiB) | 1481445640 (1.38 GiB)   | 57121799 (54.476 MiB) | 529.944 MiB    | 1.48 GiB              |

- Per-row measured bytes: identities 258.586, links 187.683, cycles 408.657, submissions 365.771, attempts 219.877; fixed policy state 204800 bytes; fixed empty event_store placeholder 16384 bytes.
- The 30-day model applies to event payload visibility only. Identity, link, reservation, attempt and tombstone rows have no approved automatic deletion horizon here; the twelve-month arithmetic assumes no deletion of them and is not an identity-retention policy.
- Missing inputs: Representative ClickHouse payload storage and merge/TTL behavior; event_store is a synthetic empty placeholder in this schema. WAL archiving, replication, synchronous standbys, and backup-version retention copies. Managed-key custody copies, recovery materials, and independent key-service storage. Catalog/system-schema overhead, bloat/page density over twelve real maintenance cycles, and compression-ratio drift. Intended-host C1 hardware/filesystem/network characteristics, multi-replica contention, and connection-pool behavior. Cross-store PostgreSQL/ClickHouse/JetStream checkpoint recovery (C3) and independent failure-domain RPO/RTO. Production burst profile and enforcement behavior; this measurement uses a synthetic wide-burst profile with approved monthly inputs.

## Boundary

This is isolated synthetic offline PostgreSQL prototype evidence only. It does not establish production capacity, C0 completion, intended-host C1 behavior, cross-store C3 recovery, RPO/RTO, or deployment approval. Raw evidence is retained alongside this summary.
