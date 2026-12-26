# Quota capacity measurement summary

- Source revision: `8815b8312d89c9e9d012f7c0b4b736d1a0dd4d75` (worktree dirty: `true`)
- Image: `postgres:18-alpine` `sha256:6def1cb8d5ffa3443c527419cc13f395ab328c27bf90fcb1e80831aae4103bc3`
- Generator seed: `20261226`; profile: `full`
- Container: `--network none --read-only`, 2 CPUs, 4 GiB memory, tmpfs 6g
- Host: Darwin arm64, 10 CPUs, 34359738368 bytes memory

## Admission workload latency (measured phase, warm-up excluded)

| Workload                  | Samples | Duration s | Throughput /s | p50      | p95       | p99       | max        |
| ------------------------- | ------- | ---------- | ------------- | -------- | --------- | --------- | ---------- |
| admission                 | 2628    | 8.49       | 309.541       | 7.544 ms | 32.052 ms | 48.686 ms | 247.615 ms |
| processor identity lookup | 1280    | 0.24       | 5333.333      | 0.414 ms | 0.875 ms  | 1.208 ms  | 45.571 ms  |

- Zero-microsecond samples (pgbench integer-microsecond clock-resolution floor): admission 1/2628, lookup 3/1280. They remain in the sample set as valid lower-bound observations; min/mean can be slightly understated and sub-millisecond percentiles are resolution-limited.

## Lock waits and connection saturation

| Phase              | Samples | Max active clients | Max connections | Utilization | Lock-wait samples | Max lock waiters |
| ------------------ | ------- | ------------------ | --------------- | ----------- | ----------------- | ---------------- |
| admission measured | 423     | 4                  | 100             | 0.04        | 382               | 3                |
| lookup measured    | 67      | 4                  | 100             | 0.04        | 0                 | 0                |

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
| after-load        | 91.961 MiB         | 62.492 MiB | 27.727 MiB | 129734                         |
| after-churn       | 92.648 MiB         | 63.18 MiB  | 27.727 MiB | 134267                         |
| after-vacuum      | 92.852 MiB         | 63.188 MiB | 27.734 MiB | 400                            |
| after-vacuum-full | 55.789 MiB         | 31.344 MiB | 23 MiB     | 0                              |
| after-backup      | 55.789 MiB         | 31.344 MiB | 23 MiB     | 0                              |

## WAL intervals (cluster-wide isolated database statistics)

| Interval                      | Duration s | LSN advance bytes | LSN MB  | LSN/s         | pg_stat_wal bytes | LSN-stat delta |
| ----------------------------- | ---------- | ----------------- | ------- | ------------- | ----------------- | -------------- |
| admission_warmup              | 0.12       | 1327008           | 1.266   | 10.546 MiB/s  | 1313247           | 13761          |
| admission_measured            | 8.49       | 155365936         | 148.169 | 17.452 MiB/s  | 153641631         | 1724305        |
| admission_total               | 8.61       | 156692944         | 149.434 | 17.356 MiB/s  | 154954878         | 1738066        |
| storage_after_load_inspection | 0.04       | 0                 | 0       | 0 MiB/s       | 775976            | -775976        |
| analyze_before_lookup         | 0.11       | 584784            | 0.558   | 5.07 MiB/s    | 77911             | 506873         |
| lookup_warmup                 | 0.01       | 0                 | 0       | 0 MiB/s       | 680               | -680           |
| lookup_measured               | 0.24       | 48512             | 0.046   | 0.193 MiB/s   | 43520             | 4992           |
| lookup_total                  | 0.25       | 48512             | 0.046   | 0.185 MiB/s   | 44200             | 4312           |
| verification_overhead         | 6.64       | 3688              | 0.004   | 0.001 MiB/s   | 50                | 3638           |
| churn                         | 0.31       | 1649440           | 1.573   | 5.074 MiB/s   | 1606672           | 42768          |
| vacuum_analyze                | 0.16       | 2070760           | 1.975   | 12.343 MiB/s  | 2004268           | 66492          |
| vacuum_full                   | 0.5        | 56315256          | 53.706  | 107.413 MiB/s | 56145958          | 169298         |
| backup_dump                   | 0.48       | 0                 | 0       | 0 MiB/s       | 365               | -365           |
| target_restore                | 1.7        | 50896328          | 48.539  | 28.552 MiB/s  | 50718639          | 177689         |

- Source LSN advance from before-admission-warmup to after-backup: 217375928 bytes; attributed intervals: 217365384 bytes; unattributed storage/snapshot gaps: 10544 bytes.
- Lookup latency was measured after the explicit analyze_before_lookup interval; without planner statistics an earlier exploratory run showed much slower scans (see RESULTS.md retained development failures).

## Backup and parallel restore

| Metric                                         | Value                                                                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Backup archive                                 | 6070393 bytes (5.789 MiB), mode 600                                                                           |
| Backup sha256                                  | `667438fb96e8910ae9ebcbc710b6169eea2a5e56915bf220a83f2ad3b302b7a4`                                            |
| Backup TOC lines                               | 87                                                                                                            |
| Archive / quota schema ratio                   | 0.1038                                                                                                        |
| Restore duration (parallel jobs=2)             | 1.7 s                                                                                                         |
| Restore peak combined storage                  | 550498304 bytes (524.996 MiB)                                                                                 |
| Quota schema + archive + restored quota schema | 123625593 bytes (117.899 MiB)                                                                                 |
| Restore peak components (KiB)                  | {"source_pgdata":381512,"target_pgdata":150152,"backup_archive":5932,"restore_scratch":0,"tmpfs_used":562804} |
| Restore scratch space                          | {"final_scratch_kb":0,"peak_scratch_kb":0}                                                                    |
| Restored quota schema bytes                    | 59056128 (56.32 MiB)                                                                                          |
| Manifest equal                                 | true                                                                                                          |
| Restore verification                           | pending=200, uncertain=300, tombstones=5000, open scopes=3                                                    |

- Pending/uncertain records included in measured table/index sizes: identities pending=200 (35400 tuple bytes), uncertain=300 (53700 tuple bytes); cycles publishing=2, uncertain=3; attempts publishing=2, uncertain=2, stale_ack=1.

## One-month measured and twelve-month arithmetic scenarios

| Scenario                       | Identities | Links   | Ledger bytes            | WAL LSN bytes           | Backup bytes          | Restore target | Restore peak combined |
| ------------------------------ | ---------- | ------- | ----------------------- | ----------------------- | --------------------- | -------------- | --------------------- |
| measured_workload_month_actual | 127100     | 128500  | 58499072 (55.789 MiB)   | 156692944 (149.434 MiB) | 6070393 (5.789 MiB)   | 56.32 MiB      | 524.996 MiB           |
| twelve_month_x12               | 1525200    | 1542000 | 699555771 (667.148 MiB) | 1880315328 (1.751 GiB)  | 72592236 (69.229 MiB) | 673.501 MiB    | 1.773 GiB             |
| one_month_100k                 | 100000     | 101101  | 46073008 (43.939 MiB)   | 123283197 (117.572 MiB) | 4780952 (4.559 MiB)   | 44.357 MiB     | 498.91 MiB            |
| twelve_month_100k              | 1200000    | 1213218 | 550445018 (524.945 MiB) | 1479398370 (1.378 GiB)  | 57119155 (54.473 MiB) | 529.944 MiB    | 1.48 GiB              |

- Per-row measured bytes: identities 258.586, links 187.683, cycles 408.657, submissions 365.771, attempts 219.877; fixed policy state 204800 bytes; fixed empty event_store placeholder 16384 bytes.
- The 30-day model applies to event payload visibility only. Identity, link, reservation, attempt and tombstone rows have no approved automatic deletion horizon here; the twelve-month arithmetic assumes no deletion of them and is not an identity-retention policy.
- Missing inputs: Representative ClickHouse payload storage and merge/TTL behavior; event_store is a synthetic empty placeholder in this schema. WAL archiving, replication, synchronous standbys, and backup-version retention copies. Managed-key custody copies, recovery materials, and independent key-service storage. Catalog/system-schema overhead, bloat/page density over twelve real maintenance cycles, and compression-ratio drift. Intended-host C1 hardware/filesystem/network characteristics, multi-replica contention, and connection-pool behavior. Cross-store PostgreSQL/ClickHouse/JetStream checkpoint recovery (C3) and independent failure-domain RPO/RTO. Production burst profile and enforcement behavior; this measurement uses a synthetic wide-burst profile with approved monthly inputs.

## Boundary

This is isolated synthetic offline PostgreSQL prototype evidence only. It does not establish production capacity, C0 completion, intended-host C1 behavior, cross-store C3 recovery, RPO/RTO, or deployment approval. Raw evidence is retained alongside this summary.
