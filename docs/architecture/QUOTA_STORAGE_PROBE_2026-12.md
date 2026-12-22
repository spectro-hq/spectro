# Issue #22 - Event storage sensitivity probe

Measured on 2026-12-22 against the schema at `440aedbd10a3a56c1b3b6fc9ffd58cadd27ac63d`. This is a local sizing experiment for the D4 proposal. It cannot authorize a free tier, a retention interval, or deletion under ADR-035.

The owner separately approved 100,000 events and 250 MiB per project per UTC calendar month only for isolated synthetic shadow evaluation, and 30 days only as a candidate retention-model input. Those approvals do not make this probe representative capacity evidence and do not authorize real customer data, production connections, online shadow, logical expiry, or deletion.

## Observation

Each run used one fresh offline ClickHouse 26.3.33.24 instance, one insert of 10,000 synthetic rows, ten project labels and a single event-time partition. Only the width of a high-cardinality hexadecimal string inside the JSON payload changed. Counts and sizes come from active parts in `system.parts`.

| Value characters |   Rows | Bytes on disk | Compressed data bytes | Uncompressed data bytes | Disk bytes/row |
| ---------------: | -----: | ------------: | --------------------: | ----------------------: | -------------: |
|               64 | 10,000 |     1,388,156 |             1,385,729 |               4,390,374 |          138.8 |
|            1,024 | 10,000 |     6,393,790 |             6,387,628 |              13,990,574 |          639.4 |
|            8,192 | 10,000 |    43,631,421 |            43,624,058 |              85,671,774 |        4,363.1 |

The largest sample occupied about 31 times as much disk as the smallest at the same event count. Pair an event limit with a byte budget and an independent disk guard. Wire bytes, decompressed rows and on-disk bytes are different units. None has a fixed conversion factor.

## Reproduction from the repository root

Run only against a disposable instance. For each of 64, 1024 and 8192 set `width` below. The hash function generates repeatable test strings. This bypasses ingest and schema validation deliberately to vary storage width independently of SDK limits. These rows are storage fixtures, not examples of accepted browser events.

```sh
for width in 64 1024 8192; do
  {
    cat infra/docker/clickhouse/init/001_events_v1.sql
    cat <<SQL
INSERT INTO spectro.events_v1 (event_id,event_version,event_type,event_name,timestamp_ms,envelope_sent_at_ms,admitted_at_ms,processed_at_ms,processing_version,project_id,environment,sdk_name,sdk_version,session_id,page_id,page_path,context_json,payload_json)
WITH 1796083200000+number*1000 AS t,concat('project_',toString(number%10)) AS p
SELECT reinterpretAsUUID(MD5(toString(number))),1,'custom','checkout',t,t,t,t,1,p,'prod','@spectro/browser','0.1.0-alpha.0',hex(MD5(toString(intDiv(number,10)))),hex(MD5(toString(number))),'/checkout',concat('{"project":{"id":"',p,'"},"environment":"prod","sdk":{"name":"@spectro/browser","version":"0.1.0-alpha.0"}}'),concat('{"properties":{"value":"',arrayStringConcat(arrayMap(i -> hex(MD5(concat(toString(number),':',toString(i)))), range($((width / 32))))),'"}}') FROM numbers(10000);
SELECT version(),$width,sum(rows),sum(bytes_on_disk),sum(data_compressed_bytes),sum(data_uncompressed_bytes) FROM system.parts WHERE active AND database='spectro' AND table='events_v1';
SQL
  } | docker run --rm -i --network none --entrypoint clickhouse \
    clickhouse/clickhouse-server:26.3.33.24-alpine local --path /tmp/ch --multiquery
done
```

## Remaining capacity gate

Before choosing limits, measure a representative validated event mix on the intended host class, including symbolicated errors, simultaneous tenants, small part churn, rollover bursts, redelivery and late arrivals. Record the mix, host resources, ingest latency and rejection rates by tenant, query latency, peak disk during merges and TTL lag, plus JetStream, PostgreSQL, artifacts and backup/restore scratch space. Rehearse restore with an expired cohort and verify that it cannot reappear in queries. Keep the gate closed until the owner accepts the measured headroom and deletion policy. This probe measured none of those operational effects.
