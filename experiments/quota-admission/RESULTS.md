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

## Scope-mapping and cross-tenant recovery controls

- Date: 2026-12-26
- Baseline: `7d4e4b814ae85c6c3cb57bed5a64ef0b8ab6400e`
- Command: `./experiments/quota-admission/run.sh`
- Database: PostgreSQL 18.6 from local `postgres:18-alpine` (`sha256:6def1cb8d5ffa3443c527419cc13f395ab328c27bf90fcb1e80831aae4103bc3`)
- Docker server: 29.8.2; Node.js v24.24.0; pnpm 12.3.4
- Host: 10 CPUs, 34,359,738,368 bytes memory; container limited to 2 CPUs and 1 GiB with `--network none`, read-only root, and no credentials or host mounts.
- Full negative-control table, inputs, pre-hardening observations, diagnostics, and limitations: [QUOTA_SCOPE_RECOVERY_PROBE_2026-12.md](../../docs/architecture/QUOTA_SCOPE_RECOVERY_PROBE_2026-12.md).

The hardened suite exited **0** with `PASS - all isolated synthetic quota admission and recovery checks passed` and 313 visible `ok -` assertion lines. The original fixture database summary remained unchanged:

```text
 identities | links | cycles | attempts | uncertain_cycles | identity_bytes | link_bytes
------------+-------+--------+----------+------------------+----------------+------------
        220 |   223 |     23 |       26 |                1 |         147456 |      90112
```

The separate disposable `mapping` database verified 8 identities, 8 links, 4 confirmed cycles, 8 processed store rows, and 4 event items of project usage per project across two projects and two environments. It then injected 23 corruption/control cases (missing identity/link/cycle/scope/submission, duplicate identity/link/scope including a mixed one-open/one-closed duplicate scope row, cross-tenant link cycle/identity, scope remaps for identity/link/cycle/submission, cross-tenant epoch/latest-cycle/cycle-submission, digest substitution, store time/row corruption, usage tamper/remap) inside rolled-back transactions. Every affected scope quarantined and denied admission, processing, and visibility with unchanged mapping rows; unaffected scopes remained eligible; clean scopes opened only with a matching expected checkpoint digest.

Final observed archive/recovery output (archive size and hashes vary with concurrent race winners; see the probe record for why this is not a fixed cross-run hash):

```text
pg_dump archive bytes: 107161
ok - deterministic database manifest survives real pg_dump/pg_restore: d434d73d8e161e41ee3e90d5c36e9f06c192002156dc527536606e6e5963d8e8
ok - recovery projection detects missing_link: e51786e4959b8ca1596613ad1638127526366194472db90a75bc534056167921
ok - recovery projection detects missing_identity: f9278101eb76009cf1f37df3d71366f48bdecec6b854649447bfde3328d2ca49
ok - recovery projection detects lost_uncertainty: dad099f2ddd0ec0168dae40aeb9269cdec809d1c8402b972ca07a13bc1b61a18
ok - recovery projection detects renewed_anchor: 63645bf00f3d1676dda9d402b89c53f2889df7504356d5cc0cfa91b2b315cc84
ok - fault projections never mutate restored rows
ok - independent minimum revision rejects correctly signed old policy
ok - modified recovery policy fails authentication
```

Pre-hardening exploration retained as failure evidence (one-off SQL probe over the same clean four-scope fixture): missing identity, missing submission, duplicate identity, duplicate scope, identity/link/cycle/submission remaps, cross-tenant epoch/latest-cycle/cycle-submission, digest remap, store time/row corruption, and usage tamper all left the corrupted scope `open`. Cross-tenant link-cycle left the source scope open while only the target quarantined; cross-tenant link-identity left the link-owning scope open; and a cross-tenant `submission.latest_cycle` let `admit_fixture('mapping_alpha_prod', 'key_map_alpha_prod', ...)` return `duplicate_success` against beta's confirmed cycle.

The first hardened run failed in `duplicate_scope`: after quarantine, `admit` raised `more than one row returned by a subquery used as an expression` because it read a single `is_open` row. Admission, processing, and visibility now require exactly one scope row with `bool_and(is_open)`; the suite was rerun and exited 0.

Independent review at `29238cf` found `visible_count` pre-filtered `WHERE is_open` before `HAVING count(*) = 1`, so a duplicate scope row with one open and one closed row still exposed two events while admission and processing failed closed. The `duplicate_scope_mixed_state` control reproduced `assertion mixed-state duplicate scope exposes no events failed: expected 0, got 2` against the unfixed code. `visible_count` now groups all scope rows and requires `count(*) = 1 AND bool_and(is_open)`; admission, processing, and visibility all deny the mixed state, unaffected scopes still open, and the suite was rerun and exited 0.

This run covers only the synthetic PostgreSQL text-scope model. It is not independent reproduction, C0 completion, capacity/latency evidence, or production acceptance. Cross-store PostgreSQL/ClickHouse/JetStream checkpoint recovery was not reproduced and remains unverified.

## Caller-role visibility permission fix

- Date: 2026-12-26
- Baseline: `263718d45f80aa48d9e30d4a98cb36ea47f1b45e`
- Command: `./experiments/quota-admission/run.sh`
- Database: PostgreSQL 18.6 from local `postgres:18-alpine` (`sha256:6def1cb8d5ffa3443c527419cc13f395ab328c27bf90fcb1e80831aae4103bc3`)
- Docker server: 29.8.2; Node.js v24.24.0; pnpm 12.3.4
- Host: OrbStack on macOS Darwin 27.4.0 arm64; fresh container limited to 2 CPUs and 1 GiB with `--network none`, read-only root, no host mounts, and no credentials.

Independent QA found that `quota_caller` had `EXECUTE` on `quota.visible_count(text, text, bigint)`, but `visible_count` was `LANGUAGE sql` without `SECURITY DEFINER` or a pinned `search_path`, so calling it as the executable role failed on the first private table. A fresh disposable-container probe reproduced the finding before any change:

```text
 visible_count | f | (empty proconfig) | postgres | {=X/postgres,postgres=X/postgres,quota_caller=X/postgres}
closed scope as postgres: 0
open clean scope as postgres: 2
clean open scope as quota_caller: ERROR: permission denied for table event_store
closed scope as quota_caller: ERROR: permission denied for table event_store
CONTEXT: SQL function "visible_count" statement 1
```

Direct reads of `quota.event_store`, `quota.event_index`, `quota.scope_recovery`, `quota.retention_state`, and `quota.retired_scopes` as `quota_caller` also failed with permission denied.

The minimal-privilege fix keeps `quota_caller` table-less: `quota.visible_count` is now `SECURITY DEFINER` with `SET search_path = pg_catalog`, and its `PUBLIC` execute privilege is revoked while the explicit `quota_caller` grant remains. Every relation in the function body is schema-qualified and only built-in `pg_catalog` functions and operators are used.

`test_caller.sql` adds 40 real-role assertions executed in the disposable `mapping` database as `quota_caller` inside a rolled-back transaction:

- function metadata is `SECURITY DEFINER` with `search_path=pg_catalog`, is not executable by `PUBLIC`, and `quota_caller` has no `SELECT`/`INSERT`/`UPDATE`/`DELETE`/`TRUNCATE` privilege on any base table in schema `quota`;
- all four closed scopes return `0`, and direct `SELECT` of all 15 private tables in schema `quota` is denied with `insufficient_privilege`;
- opening only `prj_mapping_alpha/production` makes that scope return `2` while the other three remain `0`;
- opening all four clean scopes returns `2` per scope (the shared UUID does not leak across scopes), an unknown scope returns `0`, and a caller-controlled session `search_path` cannot redirect the function;
- exact-duplicate open scope rows and mixed open/closed duplicate scope rows both return `0` while unaffected clean scopes remain readable.

After the fix the same isolated probe reports:

```text
 visible_count | t | {search_path=pg_catalog} | postgres | {postgres=X/postgres,quota_caller=X/postgres}
clean open scope as quota_caller: 2
closed scope as quota_caller: 0
direct table reads as quota_caller: permission denied for table event_store
```

The full suite exited **0** with `PASS - all isolated synthetic quota admission and recovery checks passed` and 353 SQL `ok -` assertion lines (364 visible `ok -` lines including 11 harness status lines), including the 40 new caller-role assertions. The original fixture database summary remained unchanged:

```text
 identities | links | cycles | attempts | uncertain_cycles | identity_bytes | link_bytes
------------+-------+--------+----------+------------------+----------------+------------
        220 |   223 |     23 |       26 |                1 |         147456 |      90112
```

Observed archive/recovery output (archive size and hashes vary with concurrent race winners):

```text
pg_dump archive bytes: 107328
ok - deterministic database manifest survives real pg_dump/pg_restore: 763cd89df3b5539af5baeab0889f6d3cae6ba0d995787ce7db3607fc91bcbfc3
ok - recovery projection detects missing_link: 7bc4efbf2aaffcf67442ccf36e00a01789b927930ae464e1d6aa5d724315f67b
ok - recovery projection detects missing_identity: dc6e03021e0fa33fa058e740ef43857d279a31e1580165d277f2dea025e3d297
ok - recovery projection detects lost_uncertainty: f339e7f73f46a6502a307c22743e1ac2a29b1e121ac3951c29b2449f624d71c3
ok - recovery projection detects renewed_anchor: dd1ab5792fd75c7000943a9163ecc686ddafef3a0be86c9048d08b0e9ab7b727
ok - fault projections never mutate restored rows
ok - independent minimum revision rejects correctly signed old policy
ok - modified recovery policy fails authentication
```

Limits: this is implementation self-verification in the synthetic PostgreSQL prototype, without independent review or reproduction. At this baseline `visible_count` was the only hardened definer function; the later `f7d3223` scope QA follow-up revoked `PUBLIC` execute on all seven `SECURITY DEFINER` functions (see below). Dedicated least-privilege owner roles and production role boundaries were not designed or tested. No production code, service, migration, deployment, online shadow, or external data was touched.

## Restore permissions, raw-open fixture, and cross-cluster role absence

- Date: 2026-12-26
- Baseline: `4d2ab498174ffdc244e8e28bdb6369cb81e1d73b`
- Command: `./experiments/quota-admission/run.sh`
- Database: PostgreSQL 18.6 from local `postgres:18-alpine` (`sha256:6def1cb8d5ffa3443c527419cc13f395ab328c27bf90fcb1e80831aae4103bc3`)
- Docker server: 29.8.2; Node.js v24.24.0; pnpm 12.3.4
- Host: OrbStack on macOS Darwin 27.4.0 arm64; fresh container limited to 2 CPUs and 1 GiB with `--network none`, read-only root, no host mounts, and no credentials.
- Full negative-control table, raw inputs, observed partial states, ACL observations, and limitations: [QUOTA_RESTORE_PERMISSION_PROBE_2026-12.md](../../docs/architecture/QUOTA_RESTORE_PERMISSION_PROBE_2026-12.md).

Independent QA at this baseline validated role behavior, then reported that `verify.sh` did not cover mapping dump/restore caller and unauthorized-role permissions, did not cover a fresh cluster without the cluster-global `quota_caller` role, and that raw `pg_restore` of the open fixture preserves `is_open = true` while the harness closed scopes with a later manual `UPDATE`. This pass adds reproducible negative controls for all three without changing production code.

A pre-change exploratory probe in a fresh disposable container (same image and flags) observed (raw values and query summaries):

```text
fixture-open-scopes: 20
fixture-visible-history-before-dump: 1
mapping-open-scopes: 0
mapping-identities: 8
raw-restored-open-scopes: 20 / 20
raw-restored-visible-history-as-caller: 1
after-manual-close-open-scopes: 0
after-manual-close-visible-history-as-caller: 0
mapping-restored-open-scopes: 0
mapping-restored-identities: 8
unauthorized-visible: ERROR: permission denied for schema quota
caller-visible-closed-restored: 0
caller-direct-read-restored: ERROR: permission denied for table event_store
mapping-restore-missing-role-exit: 1
pg_restore: error: could not execute query: ERROR: role "quota_caller" does not exist
Command was: GRANT USAGE ON SCHEMA quota TO quota_caller;
mapping-partial-restore-exit: 1
pg_restore: warning: errors ignored on restore: 8
mapping-partial-left-schema: 1
mapping-partial-left-tables: 13
mapping-partial-left-functions: 32
mapping-partial-open-scopes: 0
mapping-partial-visible-count-by-postgres: 0
mapping partial schema public_usage: f; all function proacl NULL (visible_count public_exec = t)
fixture-partial-open-scopes: 20
fixture-partial-visible-history-by-postgres: 1
pre-provisioned restore: open scopes = 0, caller visible = 0, ACLs preserved
```

New reproducible controls added:

- `verify.sh` dumps the closed mapping database (excluding external fixture tables), restores it with `pg_restore --exit-on-error --single-transaction`, compares the deterministic mapping manifest and complete schema/function/table/default ACL snapshot, asserts no external fixture tables leaked, reruns `test_caller.sql` on the restored database, and runs `test_restore_permissions.sql`.
- `test_restore_permissions.sql` verifies a no-grant `quota_unauthorized` role is denied schema usage, table privileges, and all probed quota calls; records the exact `PUBLIC` execute function lists; and reproduces the schema-usage-only `PUBLIC` execute exposure in a rolled-back transaction. Probe roles and public helper functions are rolled back/dropped, and the harness re-checks that mapping rows and quota ACLs are unchanged.
- `verify.sh` asserts raw restored fixture state before any closure: 20/20 scopes open and 1 event visible to `quota_caller`; then performs an explicitly labeled manual `UPDATE quota.scope_recovery SET is_open = false`, asserts 0 open scopes, and only then reloads `fixtures.sql` and runs the policy/restore checks. The manual step is not described as automatic default-safe restore behavior.
- `verify.sh` starts a second fresh `initdb` cluster in the same disposable container (separate PGDATA/socket, no `quota_caller` role) and tests atomic missing-role restore failure, partial restore without flags (for both mapping and open fixture archives), and the pre-provisioning positive control.
- The `pg_restore --list` exclusion checks now match the actual TOC line format, and post-restore `to_regclass` assertions confirm external fixture tables are absent before reload.

The final suite exited **0** with `PASS - all isolated synthetic quota admission and recovery checks passed`, 408 SQL `ok -` assertion lines and 25 harness `ok -` lines (433 visible `ok -` occurrences). The original fixture database summary remained unchanged:

```text
 identities | links | cycles | attempts | uncertain_cycles | identity_bytes | link_bytes
------------+-------+--------+----------+------------------+----------------+------------
        220 |   223 |     23 |       26 |                1 |         147456 |      90112
```

Observed restore/ACL/cross-cluster output at the `4d2ab49` baseline (pre-`f7d3223`, archive bytes and concurrent fixture hashes can vary; the mapping manifest and ACL snapshot hashes were identical across the two runs at that baseline):

```text
pg_dump mapping archive bytes: 99630
ok - mapping archive excludes external fixture tables
ok - mapping manifest survives real pg_dump/pg_restore with all scopes closed: d595189a454bf2fb040e29fcc537b2d694dfb82e8dfedabec3fa256fc3938501
ok - mapping schema, function, table and default ACLs survive dump/restore: e72cfb0d18b1e6616657ea5c68524e225d1f788d3a016de3f76ae170d417aec6
acl observation: {"schema_caller_usage": true, "schema_public_usage": false, "public_execute_functions": ["add_key", "add_policy", "admit_fixture", "apply_recovery_policy", "assert_denied", "assert_equal", "assert_project_fault", "assert_scope_denied", "assert_scope_fault", "assert_scope_open_clean", "assert_scope_quarantined", "check_known_answer", "complete_fixture", "fixture_event_id", "manifest_rows", "mapping_faults", "mapping_snapshot", "mark_tombstone", "open_restored_scope", "period_for", "processor_apply", "processor_fixture", "project_faults", "project_integrity_faults", "refill_bucket", "retire_scope", "scope_checkpoint_digest", "scope_integrity_faults"], "revoked_public_execute_functions": ["admit", "finish_attempt", "reconcile_ack", "visible_count"]}
ok - restored mapping caller controls preserve mapping rows
ok - restored mapping permission probes leave mapping rows and quota ACLs unchanged
ok - synthetic permission probe roles were rolled back
ok - deterministic database manifest survives real pg_dump/pg_restore: 1860a849aec575541be9604f23d7a6fe546ca25991ebec221be83a4b9e39d8b6
ok - fixture archive excludes external fixture tables
ok - recovery projection detects missing_link: c55443c17dfd393209277b8befe9261bac367e048126a6b515e9ae5f9d11dee9
ok - recovery projection detects missing_identity: c876be2c9c01824b797fe285f98ceaaca2dd38cd9aaaa6245135500040dbc155
ok - recovery projection detects lost_uncertainty: 48727be18dab5a8f8b52f4ac334197bc387b5d636b604bcc863b1b8e11a9ebd9
ok - recovery projection detects renewed_anchor: 45c9631bca11257510427be787b9612b12b1a39c16be8dfc8ef07cff1aa88a0c
ok - fault projections never mutate restored rows
ok - raw pg_restore preserves 20 open scopes without automatic closure
ok - raw restored open scope exposes 1 event to quota_caller before explicit closure
ok - explicit manual harness closure closes restored scopes (not automatic default-safe)
ok - independent minimum revision rejects correctly signed old policy
ok - modified recovery policy fails authentication
ok - cross-cluster mapping restore without quota_caller fails closed and rolls back atomically
observed partial mapping restore: exit=1 schema=1 tables=13 functions=32 open=0 schema_public_usage=false visible_count_public_execute=true
ok - partial mapping restore without role is not atomic; ACL entries fall back to default PUBLIC execute
observed partial fixture restore: exit=1 open=20 visible_to_superuser=1 visible_count_public_execute=true
ok - partial fixture restore without role keeps open scopes and exposes an event before any closure
ok - pre-provisioning quota_caller permits atomic mapping restore on a fresh cluster with preserved ACLs
```

Permission probe observations at the `4d2ab49` baseline (pre-`f7d3223`, all inside rolled-back transactions or rolled-back role creation):

```text
ok - quota schema is not usable by PUBLIC
ok - PUBLIC execute is revoked on admit, finish_attempt, reconcile_ack and visible_count
ok - unauthorized role has no schema usage
ok - unauthorized role has no function grant beyond PUBLIC defaults
ok - unauthorized role cannot execute the four PUBLIC-revoked functions
ok - unauthorized role has no quota table privileges
ok - unauthorized role denied visible_count
ok - unauthorized role denied processor_apply
ok - unauthorized role denied admit_fixture
ok - unauthorized role denied open_restored_scope
ok - unauthorized role denied direct event_store read
ok - schema-usage-only role denied visible_count because PUBLIC execute was revoked
ok - schema-usage-only role denied admit because PUBLIC execute was revoked
ok - observed exposure: schema-usage-only role reaches PUBLIC-executable SECURITY DEFINER processor_apply body
ok - schema-usage-only role denied invoker open_restored_scope by table ACL
```

Limits: this is implementation self-verification in the synthetic PostgreSQL prototype, without independent review or reproduction. Raw `pg_restore` preserves open scopes; the manual harness closure is not an automatic fail-closed restore mechanism. The fresh-cluster control is a second `initdb` cluster inside the same disposable container (separate catalogs/socket), not an independent container, host, or failure domain. At this earlier baseline the `PUBLIC` execute exposure on the then-non-revoked functions was recorded only; the later `f7d3223` scope QA fix revoked `PUBLIC` execute on all `SECURITY DEFINER` functions and added the mutation regression (see below). `quota_caller` is cluster-global and must be provisioned before an atomic restore into a fresh cluster. No production code, service, migration, deployment, online shadow, or external data was touched; cross-store PostgreSQL/ClickHouse/JetStream checkpoint recovery remains unverified.

## Duplicate-UUID rejection and timezone-independent monthly retry_after

- Date: 2026-12-26
- Baseline: `caf573b8024352e8a7359f93a96440e56ad0a991`
- Command: `./experiments/quota-admission/run.sh`
- Database: PostgreSQL 18.6 from local `postgres:18-alpine` (`sha256:6def1cb8d5ffa3443c527419cc13f395ab328c27bf90fcb1e80831aae4103bc3`)
- Docker server: 29.8.2; Node.js v24.24.0; pnpm 12.3.4
- Host: OrbStack on macOS Darwin 27.4.0 arm64; fresh container limited to 2 CPUs and 1 GiB with `--network none`, read-only root, no host mounts, and no credentials.

Independent QA at this baseline reported two defects:

1. A protocol-valid single envelope repeating one event UUID with identical content raised `unique_violation` (`23505`) on `event_links_pkey`, rolling back instead of returning a deterministic prototype rejection.
2. Monthly `retry_after` used `timestamptz + interval '1 month'`, which depends on the session `TimeZone`. At `2026-03-15 00:00:00+00`, an `America/New_York` session returned `1206000` while UTC returned the correct `1468800`.

### Pre-fix reproduction

`validateEnvelope` on a synthetic two-item envelope with one repeated UUID and identical content (protocol schema unchanged):

```json
{
  "eventValid": true,
  "envelopeValid": true,
  "issues": [],
  "itemCount": 2,
  "sameId": true,
  "sameContent": true,
  "eventBytes": 311,
  "envelopeBytes": 724,
  "maxEventBytes": 65536
}
```

A fresh disposable-container probe over the pre-fix `admission.sql` reported:

```text
duplicate probe raised: sqlstate=23505 message=duplicate key value violates unique constraint "event_links_pkey"
{"cycles": 0, "attempts": 0, "event_index": 0, "event_links": 0, "submissions": 0, "rate_buckets": 0, "project_usage": 0}
```

The caught subtransaction rolled back with zero state; an uncaught call raises `23505` and rolls back the transaction instead of returning a stable rejection. Monthly timezone probe results:

```text
session_tz       | now_utc                | retry_after
UTC              | 2026-03-15 00:00:00+00 | 1468800
America/New_York | 2026-03-15 00:00:00+00 | 1206000
Europe/Berlin    | 2026-03-15 00:00:00+00 | 1465200
America/New_York | 2026-03-31 12:00:00+00 | 1       (UTC expected 43200)
America/New_York | 2026-11-15 00:00:00+00 | 1386000 (UTC expected 1382400)
America/New_York | 2026-07-01 00:00:00+00 | 2592000 (UTC expected 2678400)
```

### Fix and regression controls

- `admission.sql` rejects repeated event IDs within one batch (`GROUP BY event_id HAVING count(*) > 1`) immediately after fixture-shape validation and before any key/policy/scope lock, reservation, usage, bucket, or identity write, returning stable status `duplicate_event_id` through the existing exception-to-JSON mapping. Repeated identical and differing-content UUIDs both reject; the Event Protocol schema is unchanged.
- `admission.sql` computes the next month boundary as `((v_period AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC'` before subtracting `p_now`, removing session `TimeZone`/DST dependence. `period_for` was already UTC-month based and is now covered by timezone assertions.
- `generate-fixtures.mjs` adds protocol-validated `duplicate_identical` (same UUID, identical content) and `duplicate_conflict` (same UUID, differing content), both passing `validateEvent`/`validateEnvelope`; fixture count is 33 non-mapping envelopes plus 4 mapping fixtures.
- `test_admission_regressions.sql` (run by `verify.sh` after `test_basic.sql`) adds 30 SQL assertions: repeated-UUID fixture shape; `duplicate_identical` first call and retry, `duplicate_conflict`, and `quota_caller` call all returning `duplicate_event_id`; before/after snapshots of `prj_shared` usage, rate buckets, submissions, cycles, attempts, identities, links, and store remaining equal with only the two prior shared-project rows; `retry_after` matching exact UTC deltas across UTC, `America/New_York`, `Europe/Berlin`, and `Asia/Tokyo` including DST transitions, 28/30/31-day months, and millisecond month boundaries; rejected timezone controls leaving `prj_limits` usage, buckets, submissions, cycles, attempts, identities, links, and store unchanged and empty; and a rolled-back negative control proving the snapshot and zero-row assertions detect in-transaction residual rows.

### Review follow-up at `adf6d4a`

Independent re-review of `adf6d4a` requested changes because the monthly timezone requests ran inside `BEGIN ... ROLLBACK` while the zero-write snapshot and count assertions ran after `ROLLBACK`; residual uncommitted writes from a rejection path would have been masked. The snapshots and zero-row counts now execute inside the transaction before `ROLLBACK` (after resetting the local session timezone to UTC for comparable timestamp rendering), and the `quota_caller` duplicate rejection is snapshot-checked inside its transaction before `ROLLBACK`.

The rolled-back negative control injects `quota.project_usage` and `quota.rate_buckets` rows inside an open transaction, asserts the `quota_limits_state` snapshot differs from the pre-request snapshot and that residual counts report `project_usage: 1, rate_buckets: 1`, then rolls back and asserts the pre-request snapshot is restored. This proves the same-transaction assertion observes uncommitted writes instead of relying on outer rollback for cleanliness.

Final run after this follow-up exited **0** with `PASS - all isolated synthetic quota admission and recovery checks passed`, 438 SQL `ok -` lines and 25 harness `ok -` lines (463 visible `ok -` occurrences; 30 new over baseline 408 + 25 = 433). The earlier `adf6d4a` run observed 434 SQL + 25 harness = 459 visible; the four added assertions are the caller pre-rollback snapshot check and three negative-control/cleanup checks.

### Post-fix run

Fixture database summary remained unchanged after the review fix:

```text
 identities | links | cycles | attempts | uncertain_cycles | identity_bytes | link_bytes
------------+-------+--------+----------+------------------+----------------+------------
        220 |   223 |     23 |       26 |                1 |         147456 |      90112
```

Observed mapping/fixture restore output from the final run (mapping manifest and ACL snapshot remain identical to earlier documented values; fixture archive bytes and hashes vary with concurrent race winners):

```text
pg_dump mapping archive bytes: 100253
ok - mapping manifest survives real pg_dump/pg_restore with all scopes closed: d595189a454bf2fb040e29fcc537b2d694dfb82e8dfedabec3fa256fc3938501
ok - mapping schema, function, table and default ACLs survive dump/restore: e72cfb0d18b1e6616657ea5c68524e225d1f788d3a016de3f76ae170d417aec6
pg_dump archive bytes: 107952
ok - deterministic database manifest survives real pg_dump/pg_restore: 204a4a0d460d1e3fe7e957879c66484ce465975a17852b08621fb362d4d00be0
ok - recovery projection detects missing_link: ec60054eb841cf10a706737453b2ce6fe15942fbf1f46d5f52563e1409ac4efc
ok - recovery projection detects missing_identity: 34825b5c97d1a5f39260b566a33910bcc5d0cf124c54189a1ed16d379c00a1dc
ok - recovery projection detects lost_uncertainty: f51323784ffdaa0259bc072713c8c5a3f6c8cb2425d6cb477df4c64e30efef00
ok - recovery projection detects renewed_anchor: 4ef1ca4a2e9f4cb0f8a5be7dc6757535d265e32c67af5d730cedf2cdc15a86d8
ok - raw pg_restore preserves 20 open scopes without automatic closure
```

Limits: implementation self-verification in the synthetic PostgreSQL prototype only, without independent review or reproduction. The Event Protocol schema still permits repeated item UUIDs and was not changed; rejection is a prototype admission contract only and production ingestion/processor behavior remains undecided. Direct `processor_apply` calls with repeated IDs were not tested. Timezone coverage is limited to `retry_after` month-end arithmetic and `period_for` in synthetic sessions. No production code, service, migration, deployment, online shadow, enforcement, or external data was touched; cross-store PostgreSQL/ClickHouse/JetStream checkpoint recovery remains unverified.

## Scope QA fixes at f7d3223: definer permissions, key/policy scope, and attempt integrity

- Date: 2026-12-27
- Baseline: `f7d3223fb9f835707c484833ba73914920dd2eb6`
- Command: `./experiments/quota-admission/run.sh`
- Database: PostgreSQL 18.6 from local `postgres:18-alpine` (`sha256:6def1cb8d5ffa3443c527419cc13f395ab328c27bf90fcb1e80831aae4103bc3`)
- Isolation: fresh `--network none --read-only` container, read-only root, tmpfs `/tmp`, 2 CPUs, 1 GiB, no host mounts, no credentials; synthetic fixtures only. No production code, schema migration, service, deployment, online shadow, enforcement, deletion, or registration was touched.

Independent QA at `f7d3223` reported three scope-prototype gaps. They were independently reproduced in a fresh disposable synthetic container before any code change using a temporary SQL probe over the same four-scope mapping fixture:

1. **Definer permission gap:** a synthetic role with only `USAGE ON SCHEMA quota` could call `PUBLIC`-executable `SECURITY DEFINER` `quota.processor_apply` on an open clean scope and mutate `event_store`. Raw pre-fix probe output:

```text
open_result: open
before_payload_md5: 25ecb832fcc7a6616017a2c8a47139ed
before_processed_at_ms: 1768006800000
processor_result: {"skipped": 0, "processed": 1}
after_payload_md5: ef39bd5c5f87d574fffd9e3d141687df
after_processed_at_ms: 1769817605000
```

2. **Write-key/policy scope gap:** moving `key_map_alpha_prod` from `prj_mapping_alpha/production` to `prj_mapping_beta/production` left both scopes with empty structural faults, unchanged checkpoint digests, unchanged manifest, and both `open_restored_scope` calls returning `open` even with pre-corruption expected manifests. Deleting the alpha policy likewise left faults/digest/manifest unchanged and the scope reopening. Raw pre-fix probe output:

```text
write-key remap: alpha faults={}, beta faults={}, alpha digest unchanged=t, beta digest unchanged=t, manifest unchanged=t
write-key remap: open alpha with expected manifest=open, open beta with expected manifest=open
missing policy: alpha scope faults={}, alpha project faults={}, digest changed=f, manifest changed=f
missing policy: open alpha with expected manifest=open
```

3. **Attempt completeness gap:** deleting the alpha production attempt row left `scope_integrity_faults` empty; only the supplied expected checkpoint digest caught it (`open without expected manifest=open`, `open with expected manifest=quarantined`). The manifest changed because attempts were already hashed, but structural recovery without an expected digest reopened the scope. A QA follow-up on the first fix found that after dropping `attempts_pkey`, a `{1,1,3}` fence set with `cycles.fence = 3` still had `count(*) = 3` and all fences in range 1..3, so the count/range-only history check missed the missing fence 2 and duplicate fence 1 and reopened without an expected digest. Raw pre-fix probe output:

```text
missing attempt: alpha faults={}
missing attempt: digest changed=t, manifest changed=t
missing attempt: open without expected manifest=open
missing attempt: open with expected manifest=quarantined
```

Minimal fixes in the isolated prototype:

- **All `SECURITY DEFINER` privileges revoked from `PUBLIC`:** `recovery.sql` now revokes `PUBLIC` execute on `quota.processor_apply` and `fixtures.sql` revokes it on `quota.admit_fixture` and `quota.processor_fixture`, complementing the existing revokes on `admit`, `finish_attempt`, `reconcile_ack`, and `visible_count`. Explicit `quota_caller` grants remain; `test_restore_permissions.sql` asserts all seven definer functions have `PUBLIC` execute revoked and `quota_caller` retains execute. A schema-usage-only role is denied a valid-argument `processor_apply` call before body execution and the open-scope `event_store` row is unchanged. Invoker helpers remain bounded by table ACLs (`complete_fixture`, `open_restored_scope` probes denied).
- **Write-key/policy/attempt structural coverage:** `scope_integrity_faults` adds `write_key_scope_missing`, `scope_write_key_missing`, `write_key_policy_missing`, `scope_policy_missing`, `cycle_attempt_missing`, `cycle_attempt_duplicate`, `cycle_attempt_gap`, and `cycle_attempt_history_mismatch`; `project_integrity_faults` adds `missing_project_policy`. Attempt history requires exactly one row per fence from 1 through `cycles.fence`: `cycle_attempt_duplicate` detects duplicate fence rows (via `count(*) <> count(DISTINCT fence)`), `cycle_attempt_gap` detects non-contiguous/out-of-range distinct fences, and `cycle_attempt_missing` still detects a missing latest fence or fence < 1. `quota.attempts` has no project/environment column, so an orphan attempt whose `cycle_id` is missing (via FK bypass) cannot be attributed to a scope by these checks or by the scope digest; only global `manifest_rows`/global manifest comparison covers all attempt rows. `scope_checkpoint_digest` now hashes scope `write_keys` rows and project `policies`; `manifest_rows` now includes `scope`, `policy`, and `write_key` rows alongside existing attempt rows. `open_restored_scope` already fails closed on any scope/project integrity fault before opening, so these observable faults quarantine with or without an optional expected digest.
- **Regression controls:** `test_mapping_recovery.sql` adds rolled-back cases `missing_write_key`, `cross_project_write_key_remap`, `missing_policy`, `missing_attempt`, `duplicate_attempt_fence_set` (`{1,1,3}` after dropping `attempts_pkey`, cycle fence 3), and `noncontiguous_attempt_fence_set` (`{1,3}`, latest fence exists but fence 2 is missing), checking diagnostics, digest change, manifest change, quarantine, denial with unchanged mapping snapshots, and unaffected scopes. The duplicate regression explicitly asserts `cycle_attempt_missing` alone is false (latest fence 3 exists) while duplicate/gap/history faults catch the corruption. `mapping_snapshot` includes write_keys/policies. `test_restore_permissions.sql` adds the valid-argument mutation denial and unchanged-store assertions.

Final isolated run after the duplicate/gap follow-up exited **0** with `PASS - all isolated synthetic quota admission and recovery checks passed`, 506 SQL `ok -` lines and 25 harness `ok -` lines (531 visible occurrences). Fixture database summary remained unchanged:

```text
 identities | links | cycles | attempts | uncertain_cycles | identity_bytes | link_bytes
------------+-------+--------+----------+------------------+----------------+------------
        220 |   223 |     23 |       26 |                1 |         147456 |      90112
```

Observed post-fix raw output (archive sizes and fixture-race hashes vary across runs; mapping manifest/ACL snapshot were stable across the repeated final runs):

```text
pg_dump mapping archive bytes: 105790 (varies slightly with archive metadata across runs)
pg_dump archive bytes: 113005 (fixture archive bytes/manifest vary with concurrent race winners)
fixture manifest example: ee274bfe7fee0512ef51b4cb94ae61a8469b56fc899753464a781309c8e590e6
ok - mapping manifest survives real pg_dump/pg_restore with all scopes closed: efeaa8984a70ada18a4cf2f88a325dd077dc3077d8c1d70091f4bc7131908008
ok - mapping schema, function, table and default ACLs survive dump/restore: 7530412137e013cb899b1d7c95197315b8286032da62aac71f01f7ee0b7febd6
acl observation: {"schema_caller_usage": true, "schema_public_usage": false, "public_execute_functions": ["add_key", "add_policy", "apply_recovery_policy", "assert_denied", "assert_equal", "assert_project_fault", "assert_scope_denied", "assert_scope_fault", "assert_scope_open_clean", "assert_scope_quarantined", "check_known_answer", "complete_fixture", "fixture_event_id", "manifest_rows", "mapping_faults", "mapping_snapshot", "mark_tombstone", "open_restored_scope", "period_for", "project_faults", "project_integrity_faults", "refill_bucket", "retire_scope", "scope_checkpoint_digest", "scope_integrity_faults"], "revoked_public_execute_functions": ["admit", "admit_fixture", "finish_attempt", "processor_apply", "processor_fixture", "reconcile_ack", "visible_count"]}
ok - PUBLIC execute is revoked on all SECURITY DEFINER functions
ok - PUBLIC execute is revoked on admit, admit_fixture, finish_attempt, processor_apply, processor_fixture, reconcile_ack and visible_count
ok - quota_caller retains explicit execute on all SECURITY DEFINER functions
ok - schema-usage-only role denied processor_apply before body execution
ok - schema-usage-only role denied valid-argument processor_apply mutation
ok - schema-usage-only role denied admit_fixture because PUBLIC execute was revoked
ok - schema-usage-only role denied processor_fixture because PUBLIC execute was revoked
ok - schema-usage-only role denied invoker complete_fixture by table ACL
ok - schema-usage-only role denied invoker open_restored_scope by table ACL
ok - denied processor_apply attempt leaves open-scope event_store unchanged
ok - missing write key reports empty key scope
ok - cross-project write key remap leaves alpha production without a key
ok - cross-project write key remap changes alpha checkpoint digest
ok - cross-project write key remap changes beta checkpoint digest
ok - cross-project write key remap changes global manifest
ok - cross-project write key remap alpha production remained closed and quarantined
ok - cross-project write key remap beta production with expected manifest remained closed and quarantined
ok - missing policy reports scope policy gap
ok - missing policy reports key policy gap
ok - missing policy reports project policy gap
ok - missing policy changes alpha production checkpoint digest
ok - missing policy changes global manifest
ok - missing policy alpha production remained closed and quarantined
ok - missing policy alpha test shares project policy gap remained closed and quarantined
ok - missing attempt reports missing latest attempt
ok - missing attempt reports attempt history mismatch
ok - missing attempt changes alpha checkpoint digest
ok - missing attempt changes global manifest
ok - missing attempt alpha production remained closed and quarantined
ok - missing attempt alpha production denied admission, replay and visibility without side effects
ok - duplicate fence set reports duplicate attempts
ok - duplicate fence set reports non-contiguous attempts
ok - duplicate fence set reports attempt history mismatch
ok - duplicate fence set has latest fence 3 so latest-missing alone would miss it
ok - duplicate fence set changes alpha checkpoint digest
ok - duplicate fence set changes global manifest
ok - duplicate fence set alpha production remained closed and quarantined
ok - duplicate fence set alpha production denied admission, replay and visibility without side effects
ok - non-contiguous fence set reports a gap
ok - non-contiguous fence set reports history mismatch
ok - non-contiguous fence set has no duplicate fences
ok - non-contiguous fence set has latest fence 3
ok - non-contiguous fence set changes alpha checkpoint digest
ok - non-contiguous fence set changes global manifest
ok - non-contiguous attempt fence set alpha production remained closed and quarantined
ok - non-contiguous attempt fence set alpha production denied admission, replay and visibility without side effects
ok - deterministic database manifest survives real pg_dump/pg_restore: ee274bfe7fee0512ef51b4cb94ae61a8469b56fc899753464a781309c8e590e6
ok - restored mapping permission probes leave mapping rows and quota ACLs unchanged
PASS - all isolated synthetic quota admission and recovery checks passed
```

Limits and fail-closed boundary: structural checks cover observable missing/duplicate/cross-scope references plus missing write-key/policy scope and missing/duplicate/non-contiguous attempt history; a write-key or policy remap that leaves every structural invariant satisfied (for example swapping keys between two scopes that both still have valid keys and policies) is **not** structurally detectable. It is detected only if the caller compares against a pre-tampering expected `scope_checkpoint_digest` or manifest captured outside the rollback domain; this prototype has **no authenticated trusted external storage or custody** for that value—the tests use synthetic caller-supplied expectations and must not be described as an existing trusted external material check. Without such an externally trusted expectation, the optional expected digest is absent and unobservable equal-looking substitutions are not claimed to be detected. `quota.attempts` has no scope column: an orphan attempt with a missing `cycle_id` (via FK bypass) cannot be attributed to any scope by `scope_integrity_faults` or the scope digest; only global `manifest_rows`/global manifest comparison covers all attempt rows, so no scope attribution is claimed for such orphans. Integrity checks run at recovery/open time, not continuously against privileged corruption after a scope is already open. No new architecture decision was required for this prototype hardening; ADR-067 remains Proposed, C0 owner acceptance, C1 intended host, C3 cross-store recovery, managed-key custody, and numeric budgets remain open.

## Failed development runs retained

These failures occurred before the passing run; none was counted as evidence of correct behavior.

| Failure                               | Actual diagnostic                                                                                                                           | Correction                                                                                                                                                                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Maximum-envelope generator field path | `TypeError: Cannot set properties of undefined (setting 'properties')`                                                                      | Used `event.payload.properties` for a direct event object.                                                                                                                                                             |
| JSON fixture import                   | `invalid input syntax for type json ... Token "recoveryFloorMs" is invalid`                                                                 | Used CSV with a tab delimiter and an unused quote character so nested-policy backslashes survive `COPY`.                                                                                                               |
| Retention seed type                   | `column "legacy_cutover_ms" is of type bigint but expression is of type text`                                                               | Cast the external integer text to `bigint`.                                                                                                                                                                            |
| SQL assertion conversion              | `cannot cast type bigint to jsonb`                                                                                                          | Replaced direct numeric casts with `to_jsonb(...)`.                                                                                                                                                                    |
| Released-time assertion               | `expected null, got <NULL>`                                                                                                                 | Asserted SQL `first_ms IS NULL` rather than confusing SQL NULL with JSON `null`.                                                                                                                                       |
| Expected-old-policy control           | `ERROR: syntax error at or near ":"`                                                                                                        | Moved psql-variable SQL from `-c` into `ON_ERROR_STOP` SQL files so the test reaches `stale_policy` and authentication checks.                                                                                         |
| Callback regression variable name     | `column reference "cycle_id" is ambiguous`                                                                                                  | Renamed/qualified PL/pgSQL test variables; reran the actual callback assertions.                                                                                                                                       |
| Recovery version-array validation     | `column "value" does not exist`                                                                                                             | Added explicit `unnest(...) AS version(value)` aliases.                                                                                                                                                                |
| ACL snapshot query type               | `operator is not unique: unknown \|\| "char"` in `acl_snapshot`                                                                             | Cast `d.defaclobjtype::text` before concatenation.                                                                                                                                                                     |
| Boolean comparison output             | `test true = t` silently failed because `::text` boolean values render `true`/`false`, not `t`/`f`                                          | Compared `to_regclass` and privilege booleans against `true`/`false`.                                                                                                                                                  |
| Unauthorized role catalog assertion   | `assertion unauthorized role has no quota function privileges failed: expected 0, got 28` because `PUBLIC` grants appear as role privileges | Asserted no function grant beyond `PUBLIC` defaults plus non-executability of the four functions revoked at that baseline (later expanded to all seven `SECURITY DEFINER` functions); kept schema-level denial probes. |

## Verification boundaries

No real credentials, customer records, existing database, NATS, ClickHouse, KMS, deployment, deletion, registration, or external network connection was used. The database, mapping corruption transactions, and archive were destroyed with the disposable container. No runtime integration, cross-store checkpoint cut, or production activation was verified.
