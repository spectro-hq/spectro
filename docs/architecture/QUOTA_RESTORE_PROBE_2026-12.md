# Issue #22 - Offline identity recovery experiment

2026-12-22 · baseline `12ba512a2b67577c623d6aa44a359e486f7890a8` · [ADR-067 (Proposed)](../adr/ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md)

**Recommendation.** Keep restored ingestion, reads, processing and notifications isolated until identity coverage, quota holds, expiry anchors and every required digest-key version can be verified. Counts alone missed swapped timestamps. A successful database restore did not prove that the old verification key was available.

## Observations

A fresh PostgreSQL 18.6 instance exported a synthetic database with `pg_dump -Fc` and restored it into a different database in one transaction. Both databases used the same disposable server. The 4,443,062-byte archive size is specific to this simplified fixture. The ordered identity/link export matched before and after restore (SHA-256 `811a3ca4719c76498078edd317e12bac464a2e51bb1b4aed97534443349c92f2`). The comparison used a quiescent source. A live system would need a consistent snapshot and an independently retained, authenticated checkpoint.

The generator creates 100,000 distinct integer IDs for one implicit scope, 100,000 confirmed memberships and 10,000 additional uncertain memberships. Every tenth event has both. These are storage fixtures, not SDK events or proof that a byte allowance fits. Two public dummy strings stand in for key versions. The newer version signs the second cohort. The restored database contains version numbers and digests. The verification query supplies the dummy strings separately.

At a fixed modeled clock of 2,593,000,000 ms, 50,000 rows expire exactly at the 30-day candidate deadline, including one legacy zero using a cutover of 1,000,000 ms. The rest expire one millisecond later. Read-only projections introduce faults after restore without changing any saved rows.

| Projected case               | Observed difference from the complete restore                                      | Proposed response                                                                                    |
| ---------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Complete                     | 100,000 identities, 110,000 links, 10,000 holds, 50,000 expired, zero unverifiable | Fixture matched. Continue separate recovery checks.                                                  |
| Missing identity             | 99,999 identities, 49,999 expired                                                  | Stop. Recover the missing cohort before replay.                                                      |
| Missing link                 | 109,999 links and 9,999 holds                                                      | Reconcile from independent attempt evidence. Never infer release from absence.                       |
| Lost uncertainty             | All identities and links present, only 9,999 holds                                 | Keep accounting closed. A total row count cannot prove state.                                        |
| Missing or incorrect old key | 50,000 unverifiable in each case                                                   | Recover the correct old verification key under separate custody. Do not sign historical data afresh. |
| Renewed anchor               | One changed timestamp, 49,999 expired                                              | Block visibility and replay.                                                                         |
| Swapped anchors              | Two changed timestamps with **all aggregate counts unchanged**                     | Verify per-identity state against the trusted checkpoint.                                            |

## Recovery boundary

- Before enabling any restored scope, compare a deterministic manifest covering scoped IDs, content digests, key versions, first-admission epochs and times, cycle membership and attempt states. Protect the manifest separately from the archive. Include its own privacy, access and erasure policy. A digest of the restored data alone cannot establish that an earlier source was complete.
- Recover old verification keys independently and test version-specific known answers. A rotation can direct new writes to a new version. It cannot repair an unavailable old digest key. Without original content, arbitrary historical digests cannot be recomputed. This fixture regenerates known inputs, a capability real expired payloads lack.
- Require a current erasure and policy checkpoint outside the restored snapshot. If it is missing or older than the required recovery floor, keep the affected scope closed. An erasure decision that removes identifiers or keys can make future recognition impossible. Do not silently restore erased identifiers from old media or reopen a scope on incomplete evidence.
- These checks do not establish cross-store consistency, HMAC key escrow, real delivery fencing, legal erasure compliance, recovery time or recovery point targets. A separate drill must verify the PostgreSQL, ClickHouse and JetStream cut, old and new event controls, outbound suppression, coverage gaps and operator handoff. No production owner is assigned by this experiment.

## Reproduction

Use a local copy of `postgres:18-alpine` (observed image ID `sha256:6def1cb8d5ffa3443c527419cc13f395ab328c27bf90fcb1e80831aae4103bc3`). Docker reported 10 CPUs and 16,818,995,200 bytes of memory. The container is limited to two CPUs and 1 GiB, with no network, host volumes, real keys or customer records. The script uses deterministic input and no production services. The Alpine locale warning was nonfatal. Only the complete row should match. Archive size may vary with tool versions.

```sh
docker run --rm --network none --cpus=2 --memory=1g --user postgres -i \
  --entrypoint sh postgres:18-alpine -eu <<'SH'
set -o pipefail
dir=$(mktemp -d)
initdb -D "$dir/db" -A trust --locale=C >/dev/null
pg_ctl -D "$dir/db" -o "-k /tmp -h localhost" -l "$dir/log" -w start >/dev/null
export PGHOST=/tmp
createdb fixture
createdb recovered
psql -X -v ON_ERROR_STOP=1 fixture <<'SQL'
SHOW server_version;
CREATE EXTENSION pgcrypto;
CREATE TABLE identities (
  id integer PRIMARY KEY, first_ms bigint, ver int, digest bytea
);
CREATE TABLE links (
  id int REFERENCES identities, cycle int, outcome text, PRIMARY KEY(id,cycle)
);
INSERT INTO identities
SELECT i, CASE WHEN i=1 THEN 0 WHEN i<=50000 THEN 1000000 ELSE 1000001 END,
       v, hmac('fixture:'||i, 'dummy-v'||v, 'sha256')
FROM generate_series(1,100000) i CROSS JOIN LATERAL
(SELECT CASE WHEN i<=50000 THEN 1 ELSE 2 END v) versions;
INSERT INTO links SELECT id, 1, 'confirmed' FROM identities;
INSERT INTO links SELECT id, 2, 'uncertain' FROM identities WHERE id%10=0;
SQL
snapshot() {
  psql -XqAt -v ON_ERROR_STOP=1 "$1" -c "COPY (
    SELECT i.id,i.first_ms,i.ver,i.digest,l.cycle,l.outcome
    FROM identities i FULL JOIN links l ON l.id=i.id
    ORDER BY i.id,l.cycle) TO STDOUT" | sha256sum
}
before=$(snapshot fixture)
pg_dump -Fc fixture -f "$dir/archive"
wc -c < "$dir/archive"
pg_restore --exit-on-error --single-transaction -d recovered "$dir/archive"
test "$before" = "$(snapshot recovered)"
echo "$before"
psql -X -v ON_ERROR_STOP=1 recovered <<'SQL'
WITH cases(name) AS (VALUES ('complete'),('missing_link'),('missing_identity'),
 ('missing_v1'),('wrong_v1'),('renewed'),('lost_uncertainty'),('swapped')),
visible AS (
 SELECT name,id,ver,digest,
   CASE WHEN name='renewed' AND id=2 THEN first_ms+1
        WHEN name='swapped' AND id IN (2,50001) THEN 2000001-first_ms
        ELSE first_ms END anchor,
   CASE WHEN ver=1 AND name='missing_v1' THEN NULL
        WHEN ver=1 AND name='wrong_v1' THEN 'wrong'
        ELSE 'dummy-v'||ver END k
 FROM cases CROSS JOIN identities WHERE NOT (name='missing_identity' AND id=2)
), checks AS (
 SELECT name, count(*) ids,
   count(*) FILTER (WHERE anchor IS DISTINCT FROM CASE WHEN id=1 THEN 0
     WHEN id<=50000 THEN 1000000 ELSE 1000001 END) changed,
   count(*) FILTER (WHERE digest IS DISTINCT FROM
     hmac('fixture:'||id,k,'sha256')) unverifiable,
   count(*) FILTER (WHERE coalesce(nullif(anchor,0),1000000)+2592000000
     <= 2593000000) expired
 FROM visible GROUP BY name
), coverage AS (
 SELECT name,count(*) memberships,
   count(*) FILTER (WHERE outcome='uncertain' AND
     NOT (name='lost_uncertainty' AND id=10)) held
 FROM cases CROSS JOIN links WHERE NOT (name='missing_link' AND id=10 AND cycle=2)
 GROUP BY name
)
SELECT *, ids=100000 AND changed=0 AND unverifiable=0 AND expired=50000 AND
  memberships=110000 AND held=10000 AS matches_fixture
FROM checks JOIN coverage USING(name) ORDER BY name;
SQL
pg_ctl -D "$dir/db" -m fast -w stop >/dev/null
SH
```

## Separate protocol and monthly budget control

A separate offline check at the same baseline used the built protocol validator and its serialized UTF-8 byte count. Each row below models a fresh project-month with distinct 100-item custom-event envelopes. The model assumes no retries, no burst throttling and no other admissions. It computes the first monthly constraint arithmetically. There is no quota implementation in this experiment.

| Envelope bytes | Complete envelopes | Event items | Total MiB | First constraint |
| -------------: | -----------------: | ----------: | --------: | ---------------- |
|        131,072 |              1,000 |     100,000 |       125 | Event count      |
|        262,144 |              1,000 |     100,000 |       250 | Both             |
|      1,048,576 |                250 |      25,000 |       250 | Bytes            |

With the largest envelopes, modeling 100,000 distinct identities would overstate this specific month's distinct count by four times. Rebatching can increase link counts independently. Even a month at the byte ceiling says little about compressed disk usage because these payloads are repetitive padding.

Run from the repository root with dependencies installed. A 100-item envelope exactly at 1 MiB passed schema validation. The extra-byte control passes the schema but exceeds the independent byte bound; 101 items fail schema validation. This checks the input boundaries only. No request reaches ingestion, an SDK transport or a broker.

```sh
pnpm --filter @spectro/protocol build
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {validateEnvelope, serializedByteLength as bytes, MAX_EVENT_BYTES,
  MAX_ENVELOPE_BYTES as MiB} from './packages/protocol/dist/src/index.js';
assert.equal(MiB, 1048576);
const sentAt = 1796083200000;
function batch(index, target) {
  const items = Array.from({length:100}, (_,i) => ({type:'event',payload:{
    id:'01994f34-b106-79a3-9865-'+(index*100+i).toString(16).padStart(12,'0'),
    type:'custom',name:'checkout',version:1,timestamp:sentAt,
    context:{sdk:{name:'probe',version:'1'},project:{id:'prj_example'},environment:'test'},
    payload:{properties:Object.fromEntries(Array.from({length:6},(_,j)=>['p'+j,'']))}
  }}));
  const envelope = {version:1,sentAt,items};
  const extra = target - bytes(envelope);
  for (const [i,item] of items.entries()) {
    for (let j=0;j<6;j++) item.payload.payload.properties['p'+j] =
      'x'.repeat(Math.floor(extra/600) + Number(i*6+j < extra%600));
    assert(bytes(item.payload) <= MAX_EVENT_BYTES);
  }
  assert.equal(bytes(envelope),target);
  assert(validateEnvelope(envelope).success);
  return envelope;
}
for (const size of [MiB/8, MiB/4, MiB]) {
  const n = Math.min(100000/100, Math.floor(250*MiB/size));
  for (let i=0;i<n;i++) batch(i,size);
  console.log(size,n,n*100,n*size/MiB);
}
const plusOne = batch(0,MiB+1);
assert(bytes(plusOne)>MiB);
assert(!validateEnvelope({...plusOne,items:[...plusOne.items,plusOne.items[0]]}).success);
JS
```
