# Retention and Erasure Runbook (Draft)

**Status: Draft — Gate C4 open; requires explicit owner and privacy/legal sign-off before live traffic or physical deletion**

This runbook covers two deliberately separate operator duties:

1. **Physical event retention** — the default-off ClickHouse row TTL for
   `spectro.events_v1`, gated on ADR-067 Gates C0–C4 and the logical-expiry
   and recovery evidence from PR 7.
2. **Identity erasure** — the separately governed removal of minimal
   first-admission identity records, which is never performed by the physical
   TTL tooling and requires scope closure plus replay-source control first.

Nothing in this document authorizes activation. Every command remains
default-off until the Gate C4 checklist at the end of this document is
completed and signed.

## 1. Scope and non-goals

**In scope**

- Operator workflow for enabling, inspecting, and removing the physical
  ClickHouse row TTL on `spectro.events_v1` using
  `scripts/retention-physical-ttl.mjs`.
- Dual-party separation between database restore credentials and the
  AWS KMS + Object Lock S3 policy-floor custody.
- Cross-store checkpoint manifests (`packages/pipeline` Section 11.2
  manifest builders) and the restore sequence from
  `docs/architecture/PROJECT_QUOTAS_AND_RETENTION_PLAN_2026-12.md`
  Section 11.3.
- The erasure sequence: scope closure, replay-source inventory, then —
  only after sign-off — identity record removal.

**Non-goals**

- Physical TTL does **not** govern JetStream, PostgreSQL quota/audit
  ledgers, event first-admission identity records, ADR-059 symbolication
  decisions and artifacts, ADR-062 observations/lifecycle/deliveries, or
  backup snapshots. Those stores keep their independent retention
  horizons.
- Physical TTL is **not** a product-visible deadline. Logical expiry
  (PR 7) is the product deadline; physical deletion only reclaims disk
  asynchronously during merges.
- Physical TTL is **not** reversible. Removing the TTL clause stops future
  deletion; rows already reclaimed by merges stay gone.
- This runbook does not activate self-serve, quota enforcement, or any
  live traffic path.

## 2. Dual-party role separation

Two credentials must never be held or usable by the same person during a
destructive operation:

| Party                           | Holds                                                                                                                | Scope                                                                                          |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **Database restore party**      | PostgreSQL backup/restore credentials; ClickHouse backup/restore credentials                                         | Can restore snapshots; cannot approve or lower retention policy floors                         |
| **Policy-floor approval party** | AWS KMS keys and Object Lock S3 access for the `__spectro_retention__` custody scope (`SPECTRO_QUOTA_*` environment) | Can read and sign the external minimum-trusted-policy-revision floor; cannot restore databases |

Rules:

- A physical TTL `--apply` requires a **dual-party sign-off record**: the
  policy-floor approval party confirms the external floor and key versions,
  and the database restore party confirms backup cutoff and recovery floor.
- The `--confirm-owner-c4-approval` audit reference on the CLI must point at
  that signed record; it is recorded in the command's log output.
- If one party is unavailable, the operation fails closed — there is no
  single-party override.

## 3. Scope closure and erasure sequence

**Closure is not erasure.** Closing a scope (rejecting admission, reads,
processing, and outbound delivery for it) stops new writes and hides old
ones, but identity records, backups, and queues still contain recoverable
evidence. Only a completed erasure sequence with source control removes it.

Erasure sequence, in strict order:

1. **Close the scope** to admission, reads, processing, and outbound
   delivery. Retention must be disabled for the scope while it is closed.
2. **Inventory every replay source** before any identity removal:
   JetStream streams and consumers, ClickHouse tables and backups, the
   SDK outbox horizon, caches, release artifacts, checkpoint manifests,
   and all retained backup snapshots.
3. **Prove source control or purge** each replay source. A non-UUID
   erasure barrier may record the cutover and prevent unsafe deployment,
   but it **cannot classify an unindexed old event** and is not a
   substitute for source control.
4. Only after every replay source is controlled or purged may minimal
   identity records be removed, using reviewed tooling outside this
   runbook's TTL workflow.
5. Record the erasure in the protected ledgers referenced by the
   checkpoint manifest (`protectedRefs`).

If any replay source or required evidence remains, keep the scope closed,
retain the identity records, and leave retention disabled. Deleting
identity records without that proof permits resurrection and is rejected.

## 4. Key rotation and key-loss fail-closed containment

- Digest keys are versioned. Sign only new identity records with the
  current key version; verify existing rows with their stored version.
- Keep every old verification key while any live record or restorable
  copy needs it. Version-specific known-answer references live in the
  checkpoint manifest `custody.knownAnswerRefs`.
- **Key loss is fail-closed**: a missing required key, recovery material,
  policy, or revision floor closes the affected scope rather than
  bypassing verification. There is no "skip digest check" escape hatch.
- Reopening a scope requires restored materials and independently checked
  coverage; a bounded offline re-digest is a separately approved
  migration with proven source coverage.

## 5. Physical TTL operator workflow

Prerequisites: built pipeline (`pnpm --filter @spectro/pipeline build`),
managed custody environment, and the Gate C4 checklist below signed.

| Command                                                                                   | Effect                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node scripts/retention-physical-ttl.mjs --plan`                                          | Verifies managed custody startup, external policy floor, clock skew against `SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS`, `mode = physical`, and verified coverage; prints the exact `ALTER TABLE ... MODIFY TTL ... DELETE` statement **without executing it** |
| `node scripts/retention-physical-ttl.mjs --apply --confirm-owner-c4-approval <audit-ref>` | Re-runs every `--plan` check, then executes exactly the `MODIFY TTL ... DELETE` statement against ClickHouse                                                                                                                                             |
| `node scripts/retention-physical-ttl.mjs --status`                                        | Read-only snapshot: active part count/bytes, mutation counts, disk free/total, TTL clause presence, and expired-but-physically-present row count                                                                                                         |
| `node scripts/retention-physical-ttl.mjs --remove --confirm-remove <reason-ref>`          | Executes `REMOVE TTL` to stop future physical deletion                                                                                                                                                                                                   |

Rules:

- `--apply` **refuses to run** without `--confirm-owner-c4-approval` and
  prints the exact blocking reason and exits non-zero on any failed check
  (custody, floor, skew, mode, coverage). Confirmation references must
  match a strict bounded format and can never be (or contain) a CLI flag.
- **No routine `MATERIALIZE TTL` or `OPTIMIZE FINAL`.** Physical deletion
  happens during normal merges; whole-part drops occur only when the
  entire part is eligible. The CLI never emits those statements, and any
  exceptional backfill requires its own resource plan and approval.
- **Implicit TTL materialization is disabled.** ClickHouse 26.3.33.24
  defaults `materialize_ttl_after_modify = true`, which schedules a
  materialization mutation on every `MODIFY TTL`. The reviewed SQL always
  ends with `SETTINGS materialize_ttl_after_modify = 0`, `--apply` repeats
  `materialize_ttl_after_modify=0` as an HTTP query parameter, and
  `--plan` prints the effective setting. After applying, verify with
  `--status` that `active_mutations` did not increase.
- **ClickHouse clock is checked, not just the operator clock.** `--apply`
  (and `--plan` when `SPECTRO_CLICKHOUSE_URL` is configured) compares the
  ClickHouse server clock against the trusted PostgreSQL clock with
  `SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS` and refuses to proceed on
  excessive skew. Positive ClickHouse skew is the dangerous direction: a
  fast ClickHouse clock can evaluate TTL merges up to the permitted skew
  earlier than the trusted clock. The physical TTL deadline is therefore
  **buffered by the full permitted skew bound**
  (`clockSkewBufferMs = SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS`, printed by
  `--plan` and `--apply`): ClickHouse eligibility at its possibly-fast
  clock still implies logical expiry at the trusted PostgreSQL clock, so
  no early deletion is possible across the entire permitted skew window.
  Alerting on NTP/skew drift is mandatory for the lifetime of any active
  physical TTL, and lowering the buffer requires the same Gate C4 review
  as the original activation.
- **Deletion is irreversible.** `REMOVE TTL` only stops future deletion;
  previously reclaimed rows cannot be restored by removing the TTL clause.
  The CLI prints this warning to stderr before `--remove` executes.
- Credentials travel in environment variables, never in URLs, logs, or
  error output. ClickHouse errors are reduced to their HTTP status and
  error code/category; response bodies are never forwarded.

### Table-wide containment

ClickHouse TTL is **table-wide**: it cannot be scoped to a single project
or environment by expression alone. Containing physical deletion for one
affected scope therefore means:

1. Pause or close the affected scope in PostgreSQL admission, API reads,
   processor delivery, and alert evaluation so no new writes or
   regressions land for that scope.
2. If physical deletion for the whole table must be halted immediately
   (for example, when a scope shows incomplete identity coverage), use
   the global fallback: `--remove --confirm-remove <reason-ref>` to stop
   all future TTL deletion table-wide. Logical expiry and the recovery
   floor remain in force; only physical reclamation stops.
3. Do not re-apply `MODIFY TTL` until the affected scope's coverage,
   recovery floor, and checkpoint evidence are verified again, and record
   the removal in the Gate C4 audit trail.

## 6. Cross-store checkpoint manifest and restore sequence

### Checkpoint manifest (plan Section 11.2)

`buildRetentionCheckpointManifest` / `validateRetentionCheckpointManifest`
in `@spectro/pipeline` record:

- schema version `1`, `createdAtMs`, `sourceRevision`, `imageVersions`,
  and PostgreSQL/ClickHouse `migrationVersions`;
- `quota`: policy revision and bounded reservation counts by state and
  UTC period;
- `retention`: mode, policy revision, interval, legacy cutover, and
  `coverageVerified`;
- `backupCutoffMs`, `recoveryFloorMs`, `minimumTrustedPolicyRevision`;
- `jetstream`: stream/consumer positions, stored messages and bytes,
  pending/ACK-pending counts, delivered/acknowledged sequences, and
  `lostBytes`;
- `clickhouse`: logical `FINAL` count, physical raw count, active part
  count;
- `eventIndex`: identity/link totals, high-watermark admission time,
  replay sources covered, and `coverageAttested`;
- `custody`: digest key **versions** and known-answer **references**
  only — raw keys, payloads, secrets, and expanded environment files are
  rejected by the validator;
- `protectedRefs`: protected artifact-ledger and alert-ledger
  references.

### Restore sequence (plan Section 11.3)

1. Restore into isolated, non-public resources using existing
   custody/encryption rules. **Restore ClickHouse table definitions
   without an active `TTL` clause** — or issue `REMOVE TTL` immediately
   in the isolated offline recovery environment, before background merges
   start — so a restored table can never begin physical deletion before
   the recovery floor, coverage, `system.mutations` state, and
   retirement/erasure checkpoints are fully verified.
2. Before API, ingestion, processor, or physical TTL starts, validate
   synchronized time and restore the current authenticated retention
   policy. Set the recovery floor to at least the recorded backup cutoff
   and previous floor, and verify it against the independently protected
   minimum trusted policy revision. An old backup or old signed policy
   cannot lower that floor.
3. Apply compatible migrations and the current logical-expiry predicate.
   Old application binaries without that predicate remain blocked.
4. Prove restored event-index/identity coverage is at least as complete
   as every retained replay source, and restore every required digest-key
   version using known-answer checks. If this cannot be proven, close the
   affected scope with admission, reads, processing, outbound delivery,
   and retention disabled.
5. Reconcile pending/uncertain reservations **without auto-release from
   absence**. Restored usage comes from the PostgreSQL checkpoint, never
   inferred from ClickHouse counts.
6. Verify an unexpired control event and an expired/rebatched cohort
   through every real API surface. Expired rows must remain invisible even
   if physically restored.
7. Start the processor against a controlled non-empty broker fixture.
   Expired redeliveries must not become visible or extend deadlines.
8. Permit physical TTL only after the logical checks pass.
9. Do not open public ingress or real outbound notifications during the
   drill.

## 7. Gate C4 sign-off checklist

| #   | Item                                                                                                     | Owner                  | Evidence                                             |
| --- | -------------------------------------------------------------------------------------------------------- | ---------------------- | ---------------------------------------------------- |
| 1   | Exact retention interval and legacy cutover approved for physical deletion                               | Owner                  | Signed decision record linked in the audit reference |
| 2   | C0–C3 evidence accepted: capacity, race/failure, cross-store/old-backup non-resurrection                 | Owner + QA             | Gate records and test run references                 |
| 3   | Dual-party role separation verified (DB restore vs KMS/Object Lock)                                      | Both parties           | Role assignment record                               |
| 4   | AWS KMS + Object Lock S3 custody configured and key versions verified                                    | Policy-floor party     | `verifyStartup()` output                             |
| 5   | Backup cutoff and recovery floor recorded in the checkpoint manifest                                     | Database restore party | Manifest + validation result                         |
| 6   | Privacy/legal review of physical deletion and identity records completed                                 | Privacy/legal          | Signed review record                                 |
| 7   | Erasure sequence rehearsal (scope closure + replay-source inventory) completed                           | Operations             | Drill report                                         |
| 8   | `--plan` output reviewed; `--apply --confirm-owner-c4-approval <ref>` executed with the signed reference | Operator               | Command log                                          |
