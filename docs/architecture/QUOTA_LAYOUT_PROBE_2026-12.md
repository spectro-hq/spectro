# Issue #22 - Comparing event identity layouts

2026-12-22 · baseline `12ba512a2b67577c623d6aa44a359e486f7890a8` · [proposed ADR-067](../adr/ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md)

**Keep explicit event-to-cycle links in the reference design.** The measured compact alternative changes only the representation of the project/environment scope. It preserves both tables and their relationships. It saved about 22% in this fixture. It does not prove that a counter can replace the links. No latency winner emerged. Defer choosing the physical representation until restore and tenant isolation tests cover the mapping.

## Capacity

A fresh offline PostgreSQL 18.6 database contained one scope, 100,000 synthetic identities, one link per identity, then a second membership for every tenth cycle. Each cycle initially groups 20 IDs. Both runs gave the same pre-update total relation sizes, including primary keys.

| Layout                       | Identity bytes | 100,000 links | 110,000 links | Scope map | Total with overlap |
| ---------------------------- | -------------: | ------------: | ------------: | --------: | -----------------: |
| Project and environment text |     21,979,136 |    18,300,928 |    20,258,816 |         0 |         42,237,952 |
| Integer scope reference      |     16,818,176 |    14,647,296 |    16,072,704 |    49,152 |         32,940,032 |

The 110,000-link case deliberately stresses storage beyond one month's 100,000 event-item candidate. It is not an admitted monthly allowance. A repeated identical submission within a reservation cycle does not require a new membership. A distinct overlapping batch can. The [protocol controls](./QUOTA_RESTORE_PROBE_2026-12.md#separate-protocol-and-monthly-budget-control) show why 250 MiB may bind before the item count.

For a sensitivity calculation let I be the measured identity size, L the 110,000-link size and S the mapping size. Each cohort adds 100,000 distinct IDs. The table uses MiB and assumes linear growth at unchanged page density and a single scope. A second full-size copy models space for a separate recovery target. It is not a compressed backup estimate.

| Scenario                             | Formula       |   Text | Compact |
| ------------------------------------ | ------------- | -----: | ------: |
| One stress cohort                    | I + L + S     |  40.28 |   31.41 |
| Twelve cohorts, one cohort of links  | 12I + L + S   | 270.85 |  207.84 |
| Twelve cohorts, all links            | 12(I + L) + S | 483.38 |  376.45 |
| Previous case with one recovery copy | 2 × previous  | 966.75 |  752.91 |

The one-cohort link scenario is a lower-cost comparison only. Never discard uncertain or recovery-required evidence on a timer. Thirty modeled days of event visibility do not set a link or identity lifetime. Each 100-item batch here needs one set lookup covering 100 identities. For 100,000 items in full batches that means 1,000 such lookups before redelivery. Include replication, historical snapshots, WAL, dead tuples, maintenance space, attempt and quota ledgers, custody of each referenced key version and the verification manifest separately. This single-scope run cannot establish a project count per host.

## Four-client measurements

Each cell gives p50 / p95 / p99 in **microseconds** across 1,000 transactions per run. The second run added the lock controls after the benchmark. Both used seed 22, two worker threads and four clients. No benchmark transaction failed. Plans used a nested loop and the identity primary key, plus a one-row mapping scan for the compact layout. The write updates a state column to itself, including PostgreSQL row version work. Neither statement implements admission, HMAC verification or processor logic.

| 100-row operation | Run 1               | Run 2               |
| ----------------- | ------------------- | ------------------- |
| Text read         | 708 / 1511 / 35041  | 685 / 1448 / 2647   |
| Compact read      | 593 / 1284 / 13482  | 603 / 1390 / 25480  |
| Text update       | 4015 / 6196 / 12545 | 3795 / 6011 / 15888 |
| Compact update    | 4583 / 7011 / 16801 | 3898 / 5778 / 8687  |

The order was fixed, the data set small and the host shared. Tail timings varied substantially. In the separate negative controls a transaction held one row for one second. The competing statement hit the 100 ms lock timeout in each layout. This proves a lock conflict can abort a write. It does not measure natural wait frequency or demonstrate correct application retries. A later implementation must abort the entire reservation on failure and prove no partial quota deduction or publish.

**Restore constraint.** A compact identifier must be immutable, unique and never reassigned. Restore the mapping with the records, verify both directions against the scope manifest and quarantine missing, duplicate or remapped entries. Until those tests pass, prefer the text key for clarity. Neither layout solves erasure or removes old-key custody obligations.

## Reproduction

Run with the local PostgreSQL 18 Alpine image from the [recovery probe](./QUOTA_RESTORE_PROBE_2026-12.md) on the same Docker host (10 CPUs, 16,818,995,200 bytes total). The disposable container has two CPUs, 1 GiB and no network or external volumes. Inputs are deterministic storage fixtures with a fixed-width placeholder digest. Only the final two expected lock timeouts should emit SQL errors. The Alpine locale warning was nonfatal.

```sh
docker run --rm -i --network none --cpus=2 --memory=1g --user postgres \
  --entrypoint sh postgres:18-alpine -eu <<'SH'
set -o pipefail
cd "$(mktemp -d)"
initdb -D db -A trust --locale=C >/dev/null
pg_ctl -D db -o "-k /tmp -h localhost" -l log -w start >/dev/null
export PGHOST=/tmp PGDATABASE=postgres
psql -XAt -v ON_ERROR_STOP=1 <<'SQL'
SHOW server_version;
CREATE TABLE scopes(s int PRIMARY KEY,p text,e text,UNIQUE(p,e));
INSERT INTO scopes VALUES (1,'prj_example','production');
CREATE TABLE natural_ids(p text,e text,id uuid,d bytea,v smallint,epoch bigint,
  ms bigint,state smallint,cut bigint,PRIMARY KEY(p,e,id));
CREATE TABLE compact_ids(s int REFERENCES scopes,id uuid,d bytea,v smallint,
  epoch bigint,ms bigint,state smallint,cut bigint,PRIMARY KEY(s,id));
CREATE TABLE natural_links(p text,e text,id uuid,epoch bigint,c bigint,
  PRIMARY KEY(p,e,id,epoch,c),FOREIGN KEY(p,e,id) REFERENCES natural_ids);
CREATE TABLE compact_links(s int,id uuid,epoch bigint,c bigint,
  PRIMARY KEY(s,id,epoch,c),FOREIGN KEY(s,id) REFERENCES compact_ids);
INSERT INTO natural_ids SELECT 'prj_example','production',md5(i::text)::uuid,
  decode(repeat('ab',32),'hex'),1,1,1796083200000+i,2,1798675200000+i
  FROM generate_series(1,100000) i;
INSERT INTO compact_ids SELECT 1,id,d,v,epoch,ms,state,cut FROM natural_ids;
CREATE VIEW sizes AS SELECT relname,pg_total_relation_size(oid)
  FROM pg_class WHERE relname IN
  ('natural_ids','natural_links','compact_ids','compact_links','scopes')
  ORDER BY relname;
INSERT INTO natural_links SELECT p,e,id,epoch,(ms-1796083200001)/20 FROM natural_ids;
INSERT INTO compact_links SELECT 1,id,epoch,c FROM natural_links;
TABLE sizes;
INSERT INTO natural_links SELECT p,e,id,epoch,5000+c FROM natural_links WHERE c%10=0;
INSERT INTO compact_links SELECT 1,id,epoch,c FROM natural_links WHERE c>=5000;
TABLE sizes;
ANALYZE;
SQL
for mode in read write; do
 for layout in natural compact; do
  predicate="p='prj_example' AND e='production'"
  if [ "$layout" = compact ]; then
    predicate="s=(SELECT s FROM scopes WHERE p='prj_example' AND e='production')"
  fi
  batch="id IN (SELECT md5((:b*100+i)::text)::uuid FROM generate_series(1,100) i)"
  query="SELECT id,d,v,ms FROM ${layout}_ids WHERE $predicate AND $batch;"
  if [ "$mode" = write ]; then
    query="UPDATE ${layout}_ids SET state=state WHERE $predicate AND $batch;"
  fi
  printf '%s\n' '\set b random(0,999)' "$query" > bench
  psql -XAt -v ON_ERROR_STOP=1 -c "EXPLAIN $(echo "$query" | sed 's/:b/0/g')" | head -25
  pgbench -n -c 4 -j 2 -t 250 --random-seed=22 -l --log-prefix="$mode$layout" -f bench > stats
  grep 'failed transactions' stats
  awk '{print $3}' "$mode$layout".* | sort -n | awk -v n="$mode$layout" \
    'NR==500 || NR==950 || NR==990 {print n,NR,$1} END {if(NR!=1000) exit 1}'
 done
done
for layout in natural compact; do
  psql -XAt -v ON_ERROR_STOP=1 <<SQL &
BEGIN;
SELECT id FROM ${layout}_ids WHERE id=md5('1')::uuid FOR UPDATE;
\\! touch ready_$layout
SELECT pg_sleep(1);
COMMIT;
SQL
  pid=$!
  for i in $(seq 1 100); do test -e "ready_$layout" && break; sleep .02; done
  test -e "ready_$layout"
  if psql -XAt -v ON_ERROR_STOP=1 -c "SET lock_timeout='100ms'; UPDATE ${layout}_ids SET state=state WHERE id=md5('1')::uuid" 2>err; then exit 1; fi
  grep 'lock timeout' err
  wait "$pid"
done
pg_ctl -D db -m fast -w stop >/dev/null
SH
```
