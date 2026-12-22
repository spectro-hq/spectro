# Observed verification record

- Date: 2026-12-22
- Initial baseline: `b1d2a072187434147a5351fb068ba4c4b6cce5b1`
- Blocking-regression baseline: `8124e79852e5aaf6816553cb62de9adb0cb8efe6`
- Command: `./experiments/quota-admission/run.sh`
- Database: PostgreSQL 18.6 from local `postgres:18-alpine` (`sha256:6def1cb8d5ffa3443c527419cc13f395ab328c27bf90fcb1e80831aae4103bc3`)
- Docker server: 29.8.2

## Initial passing run

The complete command exited **0**. Protocol build (`tsc -b`), fixture generation, all SQL assertions, independent-connection concurrency, negative controls, actual dump/restore, recovery, and cleanup completed.

Final database summary:

```text
 identities | links | cycles | attempts | uncertain_cycles | identity_bytes | link_bytes
------------+-------+--------+----------+------------------+----------------+------------
        220 |   223 |     23 |       26 |                1 |         147456 |      90112

PASS - all isolated synthetic quota admission and recovery checks passed
```

The sizes describe this small correctness fixture only. They are not comparable to the 100,000-identity storage probes and are not a capacity estimate.

Observed archive/recovery output from this run:

```text
pg_dump archive bytes: 79144
ok - deterministic database manifest survives real pg_dump/pg_restore: 20fa82f1c8dabc39b5706e9955fd26f486ca22ecf855bba441fc65e33715341c
ok - recovery projection detects missing_link: 3f3407d3a1725f666fe3a44800eef03fa80268cf8f5756b58f2194a43215cc5c
ok - recovery projection detects missing_identity: 9fbfa2f3bdb37efda3ff710987623ee7a96a31e39640cf9835819baab8974fe5
ok - recovery projection detects lost_uncertainty: 2097b56a6143961d26bc5086a3770a8696efb319923fa1d718d0b6d5b9c3e0c6
ok - recovery projection detects renewed_anchor: 3b6a950453afb779c8bd189eef0d75ab5fa9aee99c6d0389b5388360c15e833a
ok - fault projections never mutate restored rows
ok - independent minimum revision rejects correctly signed old policy
ok - modified recovery policy fails authentication
```

Concurrent winners are intentionally not pinned. A later valid run can produce different archive bytes and hashes while preserving the same assertions and source/restored manifest equality.

Other observed successful controls included:

```text
ok - concurrent identical submission has one owner and one in-progress caller
ok - concurrent distinct submissions stop atomically at the monthly candidate
ok - executable role cannot read private identity tables directly
ok - zero-token maximum envelope has finite five-second refill wait
ok - maximum legal envelope succeeds after finite refill
ok - stale positive evidence survives without confirming shared state
ok - uncertain cross-month retry does not charge February
ok - expired tombstone plus new event processes only new event
ok - legacy zero is not backfilled with cutover
ok - current independent barrier retires scope from old backup
ok - mixed-version scope reopens only after key and manifest checks
ok - restored ACK-loss cycle remains uncertain
```

The Alpine image emitted `sh: locale: not found` and `no usable system locales were found`; `initdb --locale=C` and the suite continued successfully. No assertion was skipped.

## Blocking-regression follow-up

Independent review was interrupted by quota limits and has not approved the prototype or these fixes. The reported terminal-cycle and recovery fail-open cases were addressed, and the complete self-verification command again exited **0**.

The follow-up run preserved the original result counts and non-resurrection/tenant-isolation assertions:

```text
 identities | links | cycles | attempts | uncertain_cycles | identity_bytes | link_bytes
------------+-------+--------+----------+------------------+----------------+------------
        220 |   223 |     23 |       26 |                1 |         147456 |      90112

PASS - all isolated synthetic quota admission and recovery checks passed
```

Observed follow-up archive/recovery output:

```text
pg_dump archive bytes: 91291
ok - deterministic database manifest survives real pg_dump/pg_restore: 37b8d6f0039eb9effbd61358a2206f0160687110207af2060451daa1e18ba285
ok - recovery projection detects missing_link: 4a86f28d799f3ae6649f31ab74209ece611c1bca829aaee5666ba7e90c588b19
ok - recovery projection detects missing_identity: b3cd1cf4fbf7c10ea1917e4c81ef93070b9e60dadec74ae9c73fbc416ecdd3e1
ok - recovery projection detects lost_uncertainty: 40aea91996702f1585186dea254782151159b8f72003979de5c165e826b12499
ok - recovery projection detects renewed_anchor: f3a66777177c39f5194b017257a901d4a21ac0ed0c0bbde4e011050c1f30ff14
```

New executable assertions covered:

- confirmed ACK/refusal/uncertain replays, released ACK/reconciliation, invalid and NULL callback arguments, and stale contradictory callbacks with exact before/after usage, cycle, attempt, identity, and link snapshots;
- injected positive evidence on a released cycle, which still remained released and charged correctly;
- an expired current ACK becoming uncertain without confirmation, release, double charge, or first-admission changes;
- NULL/empty policy inputs, signatures, revisions, recovery floors, keys, and key-version arrays with unchanged recovery state;
- NULL manifest decisions, NULL/empty/invalid version arrays, unknown versions, nonexistent scopes, and incomplete cycle-link dependencies;
- an old submission digest version alongside a version-two identity, requiring both versions before reopening;
- all initial expiry, legacy-zero, restore, retirement, and tenant-isolation controls.

## Failed development runs retained

These failures occurred before the passing run; none was counted as evidence of correct behavior.

| Failure                               | Actual diagnostic                                                             | Correction                                                                                                                     |
| ------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Maximum-envelope generator field path | `TypeError: Cannot set properties of undefined (setting 'properties')`        | Used `event.payload.properties` for a direct event object.                                                                     |
| JSON fixture import                   | `invalid input syntax for type json ... Token "recoveryFloorMs" is invalid`   | Used CSV with a tab delimiter and an unused quote character so nested-policy backslashes survive `COPY`.                       |
| Retention seed type                   | `column "legacy_cutover_ms" is of type bigint but expression is of type text` | Cast the external integer text to `bigint`.                                                                                    |
| SQL assertion conversion              | `cannot cast type bigint to jsonb`                                            | Replaced direct numeric casts with `to_jsonb(...)`.                                                                            |
| Released-time assertion               | `expected null, got <NULL>`                                                   | Asserted SQL `first_ms IS NULL` rather than confusing SQL NULL with JSON `null`.                                               |
| Expected-old-policy control           | `ERROR: syntax error at or near ":"`                                          | Moved psql-variable SQL from `-c` into `ON_ERROR_STOP` SQL files so the test reaches `stale_policy` and authentication checks. |
| Callback regression variable name     | `column reference "cycle_id" is ambiguous`                                    | Renamed/qualified PL/pgSQL test variables; reran the actual callback assertions.                                               |
| Recovery version-array validation     | `column "value" does not exist`                                               | Added explicit `unnest(...) AS version(value)` aliases.                                                                        |

## Verification boundaries

No real credentials, customer records, existing database, NATS, ClickHouse, KMS, deployment, deletion, registration, or external network connection was used. The database and archive were destroyed with the disposable container. No runtime integration or production activation was verified.
