# ClickHouse Event Plane Schema & Migrations

`spectro.events_v1` is the sole table in the `spectro` ClickHouse database (ADR-035).

> **Operational invariant:** Do not create extra tables (such as a migration ledger) inside the
> `spectro` database. `scripts/staging-checkpoint-remote.sh` explicitly asserts that
> `system.tables WHERE database = 'spectro'` contains only `events_v1`.

## Ordered schema files

1. `init/001_events_v1.sql` — bootstrap DDL used for fresh ClickHouse instances. Includes the
   additive `MATERIALIZED LowCardinality(String)` columns (`browser_name`, `os_name`, `device_type`)
   added under [ADR-061](../../../docs/adr/ADR-061_TIME_SERIES_QUERIES_SEARCH_AND_ECHARTS.md).
2. `migrations/002_events_v1_environment_dimensions.sql` — idempotent `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`
   migration for existing deployments. Apply ordered migrations locally with `pnpm migrate:clickhouse`
   (uses `SPECTRO_CLICKHOUSE_ADMIN_USER` / `SPECTRO_CLICKHOUSE_ADMIN_PASSWORD`, falling back to
   `SPECTRO_CLICKHOUSE_USER` / `SPECTRO_CLICKHOUSE_PASSWORD`); `scripts/deploy-staging.sh` streams
   each sorted SQL file into the existing `spectro-staging-clickhouse-1` container before rolling
   app services without recreating data containers.

## Backfilling historical partitions (`002_events_v1_environment_dimensions.sql`)

ClickHouse evaluates and persists `MATERIALIZED` columns automatically on newly inserted rows. For
existing data parts written before `ALTER TABLE`, ClickHouse computes the `JSONExtractString(...)`
expression dynamically at read time — preserving immediate filter correctness at higher
CPU/JSON-parse cost. Run the bounded partition-by-partition `MATERIALIZE COLUMN` backfill below to
persist those low-cardinality columns physically into historical parts and eliminate read-time JSON
parsing.

Run the migration, then materialize partitions one at a time in bounded batches:

```sql
-- 1. List active partitions
SELECT partition, sum(rows) AS rows
FROM system.parts
WHERE database = 'spectro' AND table = 'events_v1' AND active
GROUP BY partition
ORDER BY partition;

-- 2. Materialize one partition (repeat per YYYYMM partition)
ALTER TABLE spectro.events_v1
  MATERIALIZE COLUMN browser_name IN PARTITION '202612',
  MATERIALIZE COLUMN os_name IN PARTITION '202612',
  MATERIALIZE COLUMN device_type IN PARTITION '202612';

-- 3. Check mutation progress and failures
SELECT mutation_id, command, is_done, parts_to_do, latest_fail_reason
FROM system.mutations
WHERE database = 'spectro' AND table = 'events_v1' AND (is_done = 0 OR latest_fail_reason != '');

-- 4. Verify parity against preserved context_json
SELECT count() AS mismatches
FROM spectro.events_v1 FINAL
WHERE browser_name != JSONExtractString(context_json, 'browser', 'name')
   OR os_name != JSONExtractString(context_json, 'os', 'name')
   OR device_type != JSONExtractString(context_json, 'device', 'type');
```

## Rollback

Disable or stop advertising the environment dimension filters in the Product API. Leave the
additive columns in place and never drop or mutate `context_json`.
