# Quota capacity measurement summary

- Source revision: `56963210b5a083e94d3d74a3ac83b4cc4f451bed` (worktree dirty: `true`)
- Image: `postgres:18-alpine` `sha256:6def1cb8d5ffa3443c527419cc13f395ab328c27bf90fcb1e80831aae4103bc3`
- Generator seed: `20261226`; profile: `full`
- Container: `--network none --read-only`, 2 CPUs, 4 GiB memory, tmpfs 6g
- Host: Darwin arm64, 10 CPUs, 34359738368 bytes memory

## Admission workload latency (measured phase, warm-up excluded)

| Workload                  | Samples | Duration s | Throughput /s | p50      | p95       | p99       | max        |
| ------------------------- | ------- | ---------- | ------------- | -------- | --------- | --------- | ---------- |
| admission                 | 2628    | 8.6        | 305.581       | 7.467 ms | 34.937 ms | 50.314 ms | 189.757 ms |
| processor identity lookup | 1280    | 0.22       | 5818.182      | 0.386 ms | 0.769 ms  | 1.11 ms   | 45.198 ms  |

- Zero-microsecond samples (pgbench integer-microsecond clock-resolution floor): admission 0/2628, lookup 3/1280. They remain in the sample set as valid lower-bound observations; min/mean can be slightly understated and sub-millisecond percentiles are resolution-limited.

## Lock waits and connection saturation

| Phase              | Samples | Max active clients | Max connections | Utilization | Lock-wait samples | Max lock waiters |
| ------------------ | ------- | ------------------ | --------------- | ----------- | ----------------- | ---------------- |
| admission measured | 133     | 4                  | 100             | 0.04        | 121               | 3                |
| lookup measured    | 3       | 4                  | 100             | 0.04        | 0                 | 0                |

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
| after-load        | 92.102 MiB         | 62.656 MiB | 27.703 MiB | 129633                         |
| after-churn       | 92.781 MiB         | 63.336 MiB | 27.703 MiB | 134265                         |
| after-vacuum      | 92.984 MiB         | 63.344 MiB | 27.711 MiB | 400                            |
| after-vacuum-full | 55.789 MiB         | 31.344 MiB | 23 MiB     | 0                              |
| after-backup      | 55.789 MiB         | 31.344 MiB | 23 MiB     | 0                              |

## WAL intervals (cluster-wide isolated database statistics)

| Interval                      | Duration s | LSN advance bytes | LSN MB  | LSN/s         | pg_stat_wal bytes | LSN-stat delta |
| ----------------------------- | ---------- | ----------------- | ------- | ------------- | ----------------- | -------------- |
| admission_warmup              | 0.11       | 1334248           | 1.272   | 11.568 MiB/s  | 1320485           | 13763          |
| admission_measured            | 8.6        | 155418096         | 148.218 | 17.235 MiB/s  | 153693962         | 1724134        |
| admission_total               | 8.71       | 156752344         | 149.491 | 17.163 MiB/s  | 155014447         | 1737897        |
| storage_after_load_inspection | 0.04       | 500144            | 0.477   | 11.924 MiB/s  | 671184            | -171040        |
| analyze_before_lookup         | 0.11       | 83648             | 0.08    | 0.725 MiB/s   | 77935             | 5713           |
| lookup_warmup                 | 0.01       | 0                 | 0       | 0 MiB/s       | 680               | -680           |
| lookup_measured               | 0.22       | 22848             | 0.022   | 0.099 MiB/s   | 43520             | -20672         |
| lookup_total                  | 0.23       | 22848             | 0.022   | 0.095 MiB/s   | 44200             | -21352         |
| verification_overhead         | 6.38       | 29352             | 0.028   | 0.004 MiB/s   | 50                | 29302          |
| churn                         | 0.3        | 1622800           | 1.548   | 5.159 MiB/s   | 1580239           | 42561          |
| vacuum_analyze                | 0.16       | 2034112           | 1.94    | 12.124 MiB/s  | 1968139           | 65973          |
| vacuum_full                   | 0.47       | 56315464          | 53.707  | 114.269 MiB/s | 56146068          | 169396         |
| backup_dump                   | 0.47       | 0                 | 0       | 0 MiB/s       | 365               | -365           |
| target_restore                | 1.7        | 50893704          | 48.536  | 28.551 MiB/s  | 50715972          | 177732         |

- Source LSN advance from before-admission-warmup to after-backup: 217372120 bytes; attributed intervals: 217360712 bytes; unattributed storage/snapshot gaps: 11408 bytes.
- Lookup latency was measured after the explicit analyze_before_lookup interval; without planner statistics an earlier exploratory run showed much slower scans (see RESULTS.md retained development failures).

## Backup and parallel restore

| Metric                                         | Value                                                                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Backup archive                                 | 6070619 bytes (5.789 MiB), mode 600                                                                           |
| Backup sha256                                  | `7d233372d6b952bb65df1727cd3a6f7084137e2911aa27f3b4a790b279870d62`                                            |
| Backup TOC lines                               | 87                                                                                                            |
| Archive / quota schema ratio                   | 0.1038                                                                                                        |
| Restore duration (parallel jobs=2)             | 1.7 s                                                                                                         |
| Restore peak combined storage                  | 549359616 bytes (523.91 MiB)                                                                                  |
| Quota schema + archive + restored quota schema | 123625819 bytes (117.899 MiB)                                                                                 |
| Restore peak components (KiB)                  | {"source_pgdata":381520,"target_pgdata":149032,"backup_archive":5932,"restore_scratch":0,"tmpfs_used":560604} |
| Restore scratch space                          | {"final_scratch_kb":0,"peak_scratch_kb":0}                                                                    |
| Restored quota schema bytes                    | 59056128 (56.32 MiB)                                                                                          |
| Manifest equal                                 | true                                                                                                          |
| Restore verification                           | pending=200, uncertain=300, tombstones=5000, open scopes=3                                                    |

- Pending/uncertain records included in measured table/index sizes: identities pending=200 (35400 tuple bytes), uncertain=300 (53700 tuple bytes); cycles publishing=2, uncertain=3; attempts publishing=2, uncertain=2, stale_ack=1.

## One-month measured and twelve-month arithmetic scenarios

| Scenario                       | Identities | Links   | Ledger bytes            | WAL LSN bytes           | Backup bytes          | Restore target | Restore peak combined |
| ------------------------------ | ---------- | ------- | ----------------------- | ----------------------- | --------------------- | -------------- | --------------------- |
| measured_workload_month_actual | 127100     | 128500  | 58499072 (55.789 MiB)   | 156752344 (149.491 MiB) | 6070619 (5.789 MiB)   | 56.32 MiB      | 523.91 MiB            |
| twelve_month_x12               | 1525200    | 1542000 | 699555771 (667.148 MiB) | 1881028128 (1.752 GiB)  | 72594939 (69.232 MiB) | 673.501 MiB    | 1.773 GiB             |
| one_month_100k                 | 100000     | 101101  | 46073008 (43.939 MiB)   | 123329932 (117.617 MiB) | 4781130 (4.56 MiB)    | 44.357 MiB     | 498.91 MiB            |
| twelve_month_100k              | 1200000    | 1213218 | 550445018 (524.945 MiB) | 1479959188 (1.378 GiB)  | 57121282 (54.475 MiB) | 529.944 MiB    | 1.48 GiB              |

- Per-row measured bytes: identities 258.586, links 187.683, cycles 408.657, submissions 365.771, attempts 219.877; fixed policy state 204800 bytes; fixed empty event_store placeholder 16384 bytes.
- The 30-day model applies to event payload visibility only. Identity, link, reservation, attempt and tombstone rows have no approved automatic deletion horizon here; the twelve-month arithmetic assumes no deletion of them and is not an identity-retention policy.
- Missing inputs: Representative ClickHouse payload storage and merge/TTL behavior; event_store is a synthetic empty placeholder in this schema. WAL archiving, replication, synchronous standbys, and backup-version retention copies. Managed-key custody copies, recovery materials, and independent key-service storage. Catalog/system-schema overhead, bloat/page density over twelve real maintenance cycles, and compression-ratio drift. Intended-host C1 hardware/filesystem/network characteristics, multi-replica contention, and connection-pool behavior. Cross-store PostgreSQL/ClickHouse/JetStream checkpoint recovery (C3) and independent failure-domain RPO/RTO. Production burst profile and enforcement behavior; this measurement uses a synthetic wide-burst profile with approved monthly inputs.

## Boundary

This is isolated synthetic offline PostgreSQL prototype evidence only. It does not establish production capacity, C0 completion, intended-host C1 behavior, cross-store C3 recovery, RPO/RTO, or deployment approval. Raw evidence is retained alongside this summary.
