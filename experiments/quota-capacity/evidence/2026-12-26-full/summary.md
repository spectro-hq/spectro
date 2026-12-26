# Quota capacity measurement summary

- Source revision: `2bd9d65433e72bd8f0d2352be1f2b197b6981944` (worktree dirty: `true`)
- Image: `postgres:18-alpine` `sha256:6def1cb8d5ffa3443c527419cc13f395ab328c27bf90fcb1e80831aae4103bc3`
- Generator seed: `20261226`; profile: `full`
- Container: `--network none --read-only`, 2 CPUs, 4 GiB memory, tmpfs 6g
- Host: Darwin arm64, 10 CPUs, 34359738368 bytes memory

## Admission workload latency (measured phase, warm-up excluded)

| Workload                  | Samples | Duration s | Throughput /s | p50      | p95       | p99       | max        |
| ------------------------- | ------- | ---------- | ------------- | -------- | --------- | --------- | ---------- |
| admission                 | 2628    | 9.02       | 291.353       | 7.874 ms | 34.821 ms | 50.291 ms | 158.585 ms |
| processor identity lookup | 1280    | 0.32       | 4000          | 0.409 ms | 0.902 ms  | 1.636 ms  | 46.615 ms  |

## Lock waits and connection saturation

| Phase              | Samples | Max active clients | Max connections | Utilization | Lock-wait samples | Max lock waiters |
| ------------------ | ------- | ------------------ | --------------- | ----------- | ----------------- | ---------------- |
| admission measured | 144     | 4                  | 100             | 0.04        | 130               | 3                |
| lookup measured    | 4       | 4                  | 100             | 0.04        | 0                 | 0                |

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
| database size (incl. catalog, WAL dir separate) | -           | -           | 95.131 MiB  |

## Churn and maintenance size trace

| Snapshot          | Quota schema bytes | Identities | Links      | Dead tuples (all quota tables) |
| ----------------- | ------------------ | ---------- | ---------- | ------------------------------ |
| after-load        | 92.625 MiB         | 63.242 MiB | 27.68 MiB  | 129383                         |
| after-churn       | 93.305 MiB         | 63.922 MiB | 27.68 MiB  | 134304                         |
| after-vacuum      | 93.508 MiB         | 63.93 MiB  | 27.688 MiB | 400                            |
| after-vacuum-full | 55.789 MiB         | 31.344 MiB | 23 MiB     | 0                              |
| after-backup      | 55.789 MiB         | 31.344 MiB | 23 MiB     | 0                              |

## WAL intervals (cluster-wide isolated database statistics)

| Interval              | Duration s | LSN advance bytes | LSN MB  | LSN/s         | pg_stat_wal bytes | LSN-stat delta |
| --------------------- | ---------- | ----------------- | ------- | ------------- | ----------------- | -------------- |
| admission_warmup      | 0.11       | 1308520           | 1.248   | 11.345 MiB/s  | 1294725           | 13795          |
| admission_measured    | 9.02       | 155651264         | 148.441 | 16.457 MiB/s  | 153926724         | 1724540        |
| admission_total       | 9.13       | 156959784         | 149.689 | 16.595 MiB/s  | 155221449         | 1738335        |
| analyze_before_lookup | 0.12       | 78352             | 0.075   | 0.623 MiB/s   | 77663             | 689            |
| lookup_warmup         | 0.02       | 10632             | 0.01    | 0.507 MiB/s   | 10178             | 454            |
| lookup_measured       | 0.32       | 543600            | 0.518   | 1.62 MiB/s    | 520238            | 23362          |
| lookup_total          | 0.34       | 554232            | 0.529   | 1.652 MiB/s   | 530416            | 23816          |
| verification_overhead | 6.67       | 3552              | 0.003   | 0.001 MiB/s   | 3340              | 212            |
| churn                 | 0.3        | 1630320           | 1.555   | 5.183 MiB/s   | 1587743           | 42577          |
| vacuum_analyze        | 0.16       | 2008424           | 1.915   | 11.971 MiB/s  | 1948735           | 59689          |
| vacuum_full           | 0.51       | 56315872          | 53.707  | 105.308 MiB/s | 56146589          | 169283         |
| backup_dump           | 0.49       | 0                 | 0       | 0 MiB/s       | 365               | -365           |
| target_restore        | 1.71       | 50894816          | 48.537  | 28.384 MiB/s  | 50717055          | 177761         |

- Source LSN advance from before-admission-warmup to after-backup: 217568080 bytes; attributed intervals: 217550536 bytes; unattributed storage/snapshot gaps: 17544 bytes.
- Lookup latency was measured after the explicit analyze_before_lookup interval; without planner statistics an earlier exploratory run showed much slower scans (see RESULTS.md retained development failures).

## Backup and parallel restore

| Metric                                         | Value                                                                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Backup archive                                 | 6070567 bytes (5.789 MiB), mode 600                                                                           |
| Backup sha256                                  | `4ca3c0754c754b6ddcedb8dc716d4462fbffa2e4f4bcaadb6adad6f1b6d43315`                                            |
| Backup TOC lines                               | 87                                                                                                            |
| Archive / quota schema ratio                   | 0.1038                                                                                                        |
| Restore duration (parallel jobs=2)             | 1.71 s                                                                                                        |
| Restore peak combined storage                  | 555315200 bytes (529.59 MiB)                                                                                  |
| Quota schema + archive + restored quota schema | 123625767 bytes (117.899 MiB)                                                                                 |
| Restore peak components (KiB)                  | {"source_pgdata":381608,"target_pgdata":154760,"backup_archive":5932,"restore_scratch":0,"tmpfs_used":567696} |
| Restore scratch space                          | {"final_scratch_kb":0,"peak_scratch_kb":0}                                                                    |
| Restored quota schema bytes                    | 59056128 (56.32 MiB)                                                                                          |
| Manifest equal                                 | true                                                                                                          |
| Restore verification                           | pending=200, uncertain=300, tombstones=5000, open scopes=3                                                    |

- Pending/uncertain records included in measured table/index sizes: identities pending=200 (35400 tuple bytes), uncertain=300 (53700 tuple bytes); cycles publishing=2, uncertain=3; attempts publishing=2, uncertain=2, stale_ack=1.

## One-month measured and twelve-month arithmetic scenarios

| Scenario                       | Identities | Links   | Ledger bytes            | WAL LSN bytes           | Backup bytes          | Restore target | Restore peak combined |
| ------------------------------ | ---------- | ------- | ----------------------- | ----------------------- | --------------------- | -------------- | --------------------- |
| measured_workload_month_actual | 127100     | 128500  | 58499072 (55.789 MiB)   | 156959784 (149.689 MiB) | 6070567 (5.789 MiB)   | 56.32 MiB      | 529.59 MiB            |
| twelve_month_x12               | 1525200    | 1542000 | 699539388 (667.133 MiB) | 1883517408 (1.754 GiB)  | 72592617 (69.23 MiB)  | 673.486 MiB    | 1.773 GiB             |
| one_month_100k                 | 100000     | 101101  | 46056624 (43.923 MiB)   | 123493142 (117.772 MiB) | 4779389 (4.558 MiB)   | 44.341 MiB     | 498.963 MiB           |
| twelve_month_100k              | 1200000    | 1213218 | 550428633 (524.93 MiB)  | 1481917709 (1.38 GiB)   | 57119092 (54.473 MiB) | 529.928 MiB    | 1.48 GiB              |

- Per-row measured bytes: identities 258.586, links 187.683, cycles 408.657, submissions 365.771, attempts 219.877; fixed policy state 204800 bytes.
- The 30-day model applies to event payload visibility only. Identity, link, reservation, attempt and tombstone rows have no approved automatic deletion horizon here; the twelve-month arithmetic assumes no deletion of them and is not an identity-retention policy.
- Missing inputs: Representative ClickHouse payload storage and merge/TTL behavior; event_store is a synthetic empty placeholder in this schema. WAL archiving, replication, synchronous standbys, and backup-version retention copies. Managed-key custody copies, recovery materials, and independent key-service storage. Catalog/system-schema overhead, bloat/page density over twelve real maintenance cycles, and compression-ratio drift. Intended-host C1 hardware/filesystem/network characteristics, multi-replica contention, and connection-pool behavior. Cross-store PostgreSQL/ClickHouse/JetStream checkpoint recovery (C3) and independent failure-domain RPO/RTO. Production burst profile and enforcement behavior; this measurement uses a synthetic wide-burst profile with approved monthly inputs.

## Boundary

This is isolated synthetic offline PostgreSQL prototype evidence only. It does not establish production capacity, C0 completion, intended-host C1 behavior, cross-store C3 recovery, RPO/RTO, or deployment approval. Raw evidence is retained alongside this summary.
