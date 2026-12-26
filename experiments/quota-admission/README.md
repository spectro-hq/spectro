# Disposable quota-admission prototype

This directory is an **isolated, non-deployed experiment** for issue #22. It was introduced at baseline `b1d2a072187434147a5351fb068ba4c4b6cce5b1` and hardened at `8124e79852e5aaf6816553cb62de9adb0cb8efe6` after blocking fail-open reproductions. Scope-mapping and cross-tenant recovery controls were added at baseline `7d4e4b814ae85c6c3cb57bed5a64ef0b8ab6400e`; see the [scope-recovery probe](../../docs/architecture/QUOTA_SCOPE_RECOVERY_PROBE_2026-12.md) for every injected control, command, version, input, result, and limitation. Caller-role visibility permission controls were added at baseline `263718d45f80aa48d9e30d4a98cb36ea47f1b45e`: `quota.visible_count` is a `SECURITY DEFINER` function with a pinned `search_path = pg_catalog` and no base-table grants to `quota_caller`. Restore-permission, raw-open fixture, and cross-cluster role-absence controls were added at baseline `4d2ab498174ffdc244e8e28bdb6369cb81e1d73b`; see the [restore-permission probe](../../docs/architecture/QUOTA_RESTORE_PERMISSION_PROBE_2026-12.md). ADR-067 remains **Proposed**. Nothing here is connected to ingestion, the processor, product API, SDK, workspace configuration, migrations, CI, or a persistent service.

Raw `pg_restore` does not implement automatic fail-closed recovery: it preserves `scope_recovery.is_open` from the archive. The fixture recovery harness asserts that raw-open behavior and then performs an explicit manual `UPDATE ... SET is_open = false` before running restore checks; that manual closure is an operator/harness mitigation, not a default-safe restore guarantee. Cross-cluster and ACL observations are also limited to the synthetic prototype recorded in the probe.

The prototype evaluates the recommended text `(project, environment)` scope and explicit event-to-cycle links. Monthly 100,000-event/250 MiB inputs, candidate-A burst values, and the 30-day interval are synthetic evaluation fixtures only. Candidate rejection results are not production quota enforcement. The selected text layout has no integer scope map; no compact-map runtime is implemented or claimed, and cross-store PostgreSQL/ClickHouse/JetStream checkpoint recovery remains unverified.

## Run

Prerequisites:

- repository dependencies installed;
- Bash available through `/usr/bin/env` (the host runner uses `set -euo pipefail`);
- Node.js 22.12 or newer;
- Docker with a local `postgres:18-alpine` image (the runner never pulls);
- no database credentials or external services.

From the repository root:

```sh
./experiments/quota-admission/run.sh
```

The command builds the existing protocol package, generates and strictly validates synthetic envelopes, streams the files into a fresh container through stdin, runs all assertions, and exits nonzero on any failure. It leaves no archive or database on the host.

The container uses:

- `--network none`, `--rm`, `--read-only`, and a temporary in-memory `/tmp` filesystem;
- no host bind mounts, published ports, external volumes, or credentials;
- two CPUs, 1 GiB memory, a PID limit, dropped capabilities, and `no-new-privileges`;
- PostgreSQL on a private Unix socket only (`-h ''`), with a fresh `initdb -A trust` database;
- `pg_ctl` shutdown and container removal on success or assertion failure.

`RESULTS.md` records the observed run and earlier failures. Archive bytes and manifest hashes can change with the concurrent winners; reproducibility means the assertions and source/restored equality, not an identical hash across independent runs.

## Fixture and database boundaries

`generate-fixtures.mjs` uses the repository's `validateEvent`, `validateEnvelope`, and serialized byte limits. It emits 31 protocol-valid synthetic envelopes, including two exact 100-item/1 MiB envelopes, plus four two-event mapping fixtures spanning two projects and two environments (`mapping_alpha_prod`, `mapping_alpha_test`, `mapping_beta_prod`, `mapping_beta_test`). It also checks that 101 items fail schema validation and that a schema-valid envelope one byte too large remains subject to the independent byte bound. The mapping fixtures share one event UUID across all four scopes and give each scope one unique UUID; the shared UUID has four independent scoped identities and is a negative false-positive control.

Submission identity uses a versioned, length-prefixed binary encoding and 16-byte ordered UUIDs. Event and batch content digests use versioned HMAC-SHA256 test vectors. The small RFC 8785 canonicalizer supports the fixture subset: JSON objects, arrays, strings, booleans, null, and safe integers. It is not a general-purpose numeric JCS library. Envelope byte accounting uses the same deterministic canonical convention; this does not change the Event Protocol or existing ingestion serializer.

All digest and policy keys are public deterministic dummy strings for test vectors. **No real KMS, key custody, credentials, or managed broker is used.** The broker is represented only by explicit ACK, refusal, timeout, and reconciliation outcomes. The event store and read projection also live in PostgreSQL solely to make the internal database boundary executable; this is not ClickHouse evidence.

The synthetic clock is an explicit SQL argument so UTC boundaries and retries are deterministic. It stands in for a future trusted database clock; it is not production time handling.

## Implemented model

- `schema.sql`: text-scoped write keys, project policies, monthly usage, four token buckets per key/project, submissions, reservation cycles, attempts, normalized event identities, explicit event-to-cycle links, synthetic event storage, recovery state, and scope barriers.
- `admission.sql`: one-transaction reservation and event reconciliation; deterministic UUID-order identity writes; monthly and burst checks; single active lease; monotonic fences and opaque tokens; strictly validated fenced completion; monotonic confirmed/released terminals; immutable final callbacks; sticky uncertainty; definitive release; current-month recharge; keyed digest-version preservation; and single-open-scope gating for admission.
- `recovery.sql`: strict version-specific known-answer checks, authenticated and structurally validated recovery policy with an independent revision floor, scoped reopen/quarantine/retirement using both submission and identity key dependencies, scope/project integrity fault detection for missing/duplicate/remapped/cross-scope identity, link, cycle, submission, store, and usage references, an optional trusted per-scope checkpoint digest, single-open-scope gating for processing and visibility, a `SECURITY DEFINER` `visible_count` with pinned `search_path = pg_catalog` and revoked `PUBLIC` execute, processor index verification, logical expiry projection, legacy-zero fallback, tombstones, and deterministic recovery manifests.
- `fixtures.sql`, `seed.sql`, `mapping_seed.sql`, and `test_*.sql`: external synthetic inputs, isolated role setup, positive tests, and negative controls. Fixture/policy tables are excluded from `pg_dump` and reloaded from external input after restore. `verify.sh` runs a separate disposable `mapping` database for the four-scope recovery controls; each corruption case runs in a transaction that rolls back. `test_caller.sql` runs real `SET LOCAL ROLE quota_caller` visibility and direct-read denial probes in that mapping database inside a rolled-back transaction, and is rerun on a real `pg_dump`/`pg_restore` copy of the closed mapping database. `test_restore_permissions.sql` runs unauthorized-role denials, records PUBLIC execute ACL observations, and reproduces the schema-usage-only PUBLIC execute probe inside rolled-back transactions; probe roles and helper functions leave no persistent changes. `verify.sh` also records the raw-restored open fixture state, performs an explicit manual closure, and restores archives into a second fresh `initdb` cluster without the cluster-global `quota_caller` role (same disposable container, not an independent failure domain).

A definitive release marks links `released`; it does not delete their evidence. Scope erasure is simulated only by retirement and read/write/process/delivery closure. The admission/recovery model and schema emit no `DELETE`, `TRUNCATE`, physical TTL, or real erasure statements; only the isolated corruption controls in `test_mapping_recovery.sql` inject and roll back test-only deletes and transactional constraint drops in the disposable mapping database.

## Executable coverage

The suite proves, for these synthetic fixtures:

1. Same-submission races on independent connections yield one owner, one in-progress caller, one cycle, and one charge.
2. Eight different submissions racing for a four-event monthly candidate admit exactly four, with exact event and canonical-byte counters and no rejected identity rows.
3. One project aggregates multiple environments; the same event UUID in different tenants has independent identities and usage.
4. Cross-project, cross-environment, and revoked keys fail without usage. The executable role cannot directly read private identity tables.
5. Event/byte rejection is envelope-atomic. Missing or mismatched event-index records fail processing without a fallback row.
6. UTC month boundaries use the final January millisecond and first February millisecond correctly.
7. Candidate-A full buckets admit a maximum legal envelope; zero-token buckets return a finite five-second bound and admit after refill.
8. Lease takeover increments fences; a first stale result adds attempt-local evidence only. Expired current ACKs become uncertain rather than confirming or releasing. A lost ACK followed by refusal remains uncertain and charged.
9. Uncertain retries preserve their original month and candidate across UTC rollover. A definitive first refusal releases the original month; a later retry creates a new cycle, fresh candidate, and current-month charge.
10. Positive reconciliation confirms once without double charging. Confirmed/released cycles are monotonic terminals: replayed or contradictory callbacks, NULL/invalid tokens, and reconciliation cannot alter usage, attempts, identities, or links.
11. Reordered/overlapping old-plus-new envelopes retain old first admission and version-one digests while signing new identities with version two. Expired/tombstoned events do not reappear, while new events in the same batch remain processable.
12. Legacy `admitted_at_ms = 0` remains zero and uses only the explicit cutover fallback in the projection.
13. Real `pg_dump -Fc`/`pg_restore --single-transaction` preserves a deterministic source manifest. Read-only fault projections detect missing links, missing identities, lost uncertainty, and renewed anchors without modifying rows.
14. A correctly signed old policy is rejected by an independent minimum revision. A modified policy fails authentication. NULL/empty policies, signatures, revisions, floors, keys, and malformed key-version lists fail without recovery-state changes.
15. Missing or wrong old keys fail known answers and quarantine dependent scopes. NULL manifest decisions, NULL/empty/invalid version arrays, nonexistent scopes, and incomplete dependencies stay closed. Both submission and identity versions are checked.
16. Correct independent keys and manifest checks reopen eligible scopes; retired scopes stay closed. Pending uncertainty survives restore without automatic release.
17. Clean four-scope fixtures across two projects and two environments, including one UUID shared across all four scopes, have no integrity faults and open only with a matching expected checkpoint digest; malformed and wrong digests quarantine.
18. Missing identity, link, cycle, scope row, or submission and duplicate identity, link, or scope rows quarantine every affected scope and deny admission, processing, and visibility with unchanged mapping rows; unaffected scopes still open with two own events. A duplicate scope row with mixed open/closed state is probed before `open_restored_scope` normalizes it, proving all three entry points fail closed.
19. Remapped and cross-tenant link/cycle/identity/submission/store/usage references are detected in both directions, close every affected scope (including shared project-usage scopes), and leave no cross-tenant charge, visibility, or replay. Cross-tenant `latest_cycle` no longer admits as `duplicate_success`.
20. Valid-format cross-tenant digest substitution leaves structural checks clean and is quarantined when the trusted expected checkpoint digest is supplied; runtime processing still rejects content mismatch as `admission_conflict`.
21. The unprivileged executable role `quota_caller` can call `visible_count`: closed scopes return 0; opening one clean scope exposes only its two events while other closed scopes stay at 0; four open scopes each expose two own events despite one shared UUID; unknown scopes return 0; exact-duplicate and mixed-state duplicate scope rows return 0 while unaffected scopes remain readable; caller-controlled `search_path` cannot redirect the function. The function is `SECURITY DEFINER` with pinned `search_path = pg_catalog`, not executable by `PUBLIC`, and `quota_caller` has no base-table privileges; direct reads of every private quota table fail with permission denied.
22. A real `pg_dump -Fc`/`pg_restore --single-transaction` copy of the closed mapping database preserves the deterministic mapping manifest, the closed four-scope state, and the complete schema/function/table/default ACL snapshot; `test_caller.sql` passes again on the restored database and unauthorized-role/ACL probes leave mapping rows and quota ACLs unchanged.
23. Raw restore of the open fixture retains 20/20 `is_open = true` scopes and exposes 1 event to `quota_caller` before any recovery policy or closure. The harness then records this negative control and performs an explicit manual `UPDATE quota.scope_recovery SET is_open = false`; this is an explicit operator/harness step, not automatic restore safety.
24. Restoring an archive into a fresh `initdb` cluster without the cluster-global `quota_caller` role fails atomically with `--exit-on-error --single-transaction` and leaves no schema or tables. Without those flags, the observed partial restore exits nonzero after `role "quota_caller" does not exist`, leaves 13 tables and 32 functions on the mapping archive (closed scopes) and 20 open scopes plus 1 visible event on the fixture archive, and leaves all function ACLs at default `PUBLIC` execute (`visible_count` included) while schema `quota` still has no `PUBLIC` usage. Pre-provisioning `CREATE ROLE quota_caller NOLOGIN` makes the restore atomic and preserves the ACL snapshot.
25. ACL observation on the restored mapping database: schema `quota` is not usable by `PUBLIC`; `PUBLIC` execute is revoked on `admit`, `finish_attempt`, `reconcile_ack`, and `visible_count`; the other 28 functions retain default `PUBLIC` execute, including `SECURITY DEFINER` `admit_fixture`, `complete_fixture`, `processor_fixture`, and `processor_apply`. A synthetic schema-usage-only role (created and rolled back in a transaction, no function grant) is denied the four revoked functions but reaches the body of `processor_apply`; invoker `open_restored_scope` is denied by table ACL. This is recorded as an out-of-scope exposure observation; no ACLs were hardened or expanded.

## Limits and open decisions

- Independent review was interrupted by quota limits and **has not approved** the initial prototype or these fixes. Scope-mapping recovery controls are implementation self-verification; independent reproduction has not run.
- The text layout has no integer scope map. Compact-map corruption and immutable bidirectional mapping through restore are not implemented or tested.
- Checkpoint digests for the mapping controls are synthetic externally supplied expectations, not authenticated custody or historical coverage. Without the optional expected digest, structurally consistent digest substitution is not detected by recovery, though processing rejects content mismatch.
- Cross-store PostgreSQL/ClickHouse/JetStream checkpoint recovery is not implemented or reproduced; C3 remains unverified and no broker, ClickHouse, KMS, outbound-suppression, or independent failure-domain evidence is claimed.
- Scope-integrity queries are correctness fixtures only; their production-scale cost, WAL/backup impact, and latency were not measured.
- This is a correctness prototype, not C0 completion, a capacity benchmark, an independent reproduction, or a production readiness claim. No p50/p95/p99, representative workload, WAL/replication, or host-capacity evidence is produced.
- Only candidate A is encoded. No production burst, monthly entitlement, retention interval, deletion, online shadow, enforcement, or self-serve registration is selected.
- No real JetStream delivery window, ClickHouse merge/TTL, SDK retry/CORS behavior, usage API, Console, OIDC, outbound notifications, cross-store snapshot, RPO/RTO, or deployment is tested.
- The dummy key map and policy authenticator share this test process. They do not prove independent failure domains, provider IAM, dual control, key rotation operations, or legally sufficient erasure.
- The recovery manifest is an independent test vector, not authenticated historical coverage. The prototype cannot prove every broker, client outbox, artifact, and backup replay source is known or purged.
- Permanent identity cost, digest privacy, custody ownership, privacy/erasure policy, least-privilege production roles, and historical coverage remain owner/reviewer decisions. PR2 and every activation gate remain blocked under the Proposed ADR.
- Caller-role visibility controls are implementation self-verification in the synthetic PostgreSQL prototype, without independent review or reproduction. `visible_count` and the other definer functions remain owned by the prototype superuser; dedicated least-privilege owner roles, full schema-function ACL hardening beyond `visible_count`, and production role boundaries were not designed or tested.
- Restore-permission, raw-open fixture, and cross-cluster role-absence controls are implementation self-verification only. Raw restore has no automatic close-on-restore; the harness's manual closure is not a product default-safe mechanism. The fresh-cluster control uses a second `initdb` cluster in the same disposable container (separate catalogs/socket), not a separate container, host, or independent failure domain. The mapping restore is same-container PostgreSQL only; cross-store PostgreSQL/ClickHouse/JetStream checkpoint recovery remains unverified.
- `PUBLIC` execute on the 28 non-revoked prototype functions is recorded as an ACL observation only. No new grants, production role boundaries, or broader ACL hardening were added in this pass; the schema-usage-only probe role and all probe changes were rolled back in the disposable database. `quota_caller` remains cluster-global and must be provisioned before an atomic restore into a fresh cluster.
