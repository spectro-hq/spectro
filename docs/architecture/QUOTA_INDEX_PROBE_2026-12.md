# Issue #22 - PostgreSQL event identity storage probe

On 2026-12-22, two fresh network-isolated PostgreSQL 18.6 containers returned the same sizes. The [ADR-067 proposal](../adr/ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md) needs an estimate of how much state survives ClickHouse expiry if the system must recognize an old event after its payload is gone. This probe uses only synthetic identifiers. It creates no persistent database or product migration.

## What was measured

Each row represents one distinct event in one project and environment. A fixed 32-byte placeholder models the stored digest width. Each primary key has its own B-tree. The separate link fixture groups 20 events per reservation cycle. Only the identity table grows in the second step so its long-term cost can be read separately.

| Fixture                             |      Rows | Table bytes | Index bytes | Total bytes |
| ----------------------------------- | --------: | ----------: | ----------: | ----------: |
| Identity including tombstone fields |   100,000 |  14,163,968 |   7,815,168 |  21,979,136 |
| Event-to-cycle links                |   100,000 |   8,478,720 |   9,822,208 |  18,300,928 |
| Identity including tombstone fields | 1,200,000 | 169,566,208 |  91,414,528 | 260,980,736 |

With 100,000 **distinct** events and one link each, the two tables together used 38.4 MiB. Twelve such event counts give 1.2 million identity rows and 248.9 MiB for identities alone. This is a count scenario, not a time simulation or a storage ceiling. The approved shadow inputs count event items and canonical envelope bytes. Retries, overlapping batches and the byte allowance all affect the number of distinct identities and links.

## How to use this evidence

- Budget identities by cumulative unique events over the chosen protection horizon. Budget links separately by reservation membership and reconciliation lifetime. Keeping a permanent identity for every event means continuing growth even when event payload storage reaches steady state. Thirty days of modeled event visibility cannot bound this cost.
- For a sizing scenario, multiply measured bytes per row by the corresponding projected row counts, then add separately measured costs for reservation and attempt records, additional indexes, write churn, WAL, replication, backup and restore space. Temporary tables here do not measure those costs. The SQL uses a timestamp placeholder and does not exercise TTL, digest computation, real secret material, privacy erasure or recovery.
- Before choosing a policy, repeat on the intended host with representative project key lengths, batch sizes, repeated IDs, uncertain publishes, skewed tenant load and the proposed physical schema. Record write and lookup latency, growth after updates and maintenance, restore time and the operator-approved disk budget. The [implementation plan](./PROJECT_QUOTAS_AND_RETENTION_PLAN_2026-12.md) keeps unresolved privacy, erasure, custody and coverage decisions separate from this measurement.

## Reproduction

Run the following with the repository's PostgreSQL image available locally. The tables are temporary and the container is discarded on exit. No application endpoints or external volumes are used.

```sh
docker run --rm -i --network none --user postgres --entrypoint sh postgres:18-alpine -ec '
d=$(mktemp -d)
initdb -D "$d" -A trust --locale=C >/dev/null
pg_ctl -D "$d" -o "-k /tmp -h localhost" -l "$d/log" -w start >/dev/null
psql -h /tmp -v ON_ERROR_STOP=1 postgres
pg_ctl -D "$d" -m fast -w stop >/dev/null
' <<'SQL'
SHOW server_version;
CREATE TEMP TABLE identity_probe (
  project_id text, environment text, event_id uuid, digest bytea NOT NULL,
  key_version smallint, epoch bigint, first_ms bigint, state smallint,
  tombstone_ms bigint, PRIMARY KEY(project_id, environment, event_id)
);
CREATE TEMP TABLE link_probe (
  project_id text, environment text, event_id uuid, epoch bigint, cycle_id bigint,
  PRIMARY KEY(project_id, environment, event_id, epoch, cycle_id)
);
CREATE TEMP VIEW sizes AS
SELECT relname, pg_table_size(oid), pg_indexes_size(oid), pg_total_relation_size(oid)
FROM pg_class WHERE relnamespace = pg_my_temp_schema()
AND relname IN ('identity_probe','link_probe') ORDER BY relname;
INSERT INTO identity_probe SELECT 'prj_example','production',md5(i::text)::uuid,
  decode(repeat('ab',32),'hex'),1,1,1796083200000+i,2,1798675200000+i
FROM generate_series(1,100000) i;
INSERT INTO link_probe SELECT 'prj_example','production',md5(i::text)::uuid,1,(i-1)/20
FROM generate_series(1,100000) i;
TABLE sizes;
INSERT INTO identity_probe SELECT 'prj_example','production',md5(i::text)::uuid,
  decode(repeat('ab',32),'hex'),1,1,1796083200000+i,2,1798675200000+i
FROM generate_series(100001,1200000) i;
TABLE sizes;
SQL
```
