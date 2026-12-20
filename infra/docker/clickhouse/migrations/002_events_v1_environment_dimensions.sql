-- Ordered, idempotent ClickHouse migration for ADR-061 environment dimensions.
--
-- IMPORTANT OPS INVARIANT:
-- Do NOT create a migrations table or any second table inside the `spectro` database.
-- `scripts/staging-checkpoint-remote.sh` requires `system.tables WHERE database = 'spectro'`
-- to contain ONLY `events_v1`.
--
-- Newly inserted rows automatically persist these MATERIALIZED columns from `context_json`.
-- For existing parts written before this migration, ClickHouse evaluates the MATERIALIZED
-- `JSONExtractString(...)` expression dynamically at read time (preserving filter correctness
-- immediately at higher CPU/JSON-parse cost). Run an explicit bounded partition-by-partition
-- `MATERIALIZE COLUMN` backfill to persist the low-cardinality columns physically into old parts
-- and eliminate read-time JSON parsing:
--
--   1. List partitions:
--      SELECT partition FROM system.parts
--      WHERE database = 'spectro' AND table = 'events_v1' AND active
--      GROUP BY partition ORDER BY partition;
--
--   2. Materialize one partition at a time (repeat per YYYYMM partition):
--      ALTER TABLE spectro.events_v1
--        MATERIALIZE COLUMN browser_name IN PARTITION '202612',
--        MATERIALIZE COLUMN os_name IN PARTITION '202612',
--        MATERIALIZE COLUMN device_type IN PARTITION '202612';
--
--   3. Verify parity against preserved `context_json`:
--      SELECT count() AS mismatches
--      FROM spectro.events_v1 FINAL
--      WHERE browser_name != JSONExtractString(context_json, 'browser', 'name')
--         OR os_name != JSONExtractString(context_json, 'os', 'name')
--         OR device_type != JSONExtractString(context_json, 'device', 'type');
--
-- Rollback: leave these additive columns unused; do not drop `context_json`.

ALTER TABLE spectro.events_v1
    ADD COLUMN IF NOT EXISTS browser_name LowCardinality(String) MATERIALIZED JSONExtractString(context_json, 'browser', 'name');

ALTER TABLE spectro.events_v1
    ADD COLUMN IF NOT EXISTS os_name LowCardinality(String) MATERIALIZED JSONExtractString(context_json, 'os', 'name');

ALTER TABLE spectro.events_v1
    ADD COLUMN IF NOT EXISTS device_type LowCardinality(String) MATERIALIZED JSONExtractString(context_json, 'device', 'type');
