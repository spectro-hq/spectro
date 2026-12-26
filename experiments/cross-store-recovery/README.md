# Offline synthetic cross-store checkpoint validation (Issue #22 C3)

This directory is an **isolated, non-deployed offline experiment** for the C3
cross-store recovery checks in
[`PROJECT_QUOTAS_AND_RETENTION_PLAN_2026-12.md`](../../docs/architecture/PROJECT_QUOTAS_AND_RETENTION_PLAN_2026-12.md)
and [ADR-067 (Proposed)](../../docs/adr/ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md).
It was introduced at baseline
`3b3c0e6a4e723a72a1937e06c323e2b3b328fbb1`; the hardened negative controls and
cut-mismatch cases are on top of local commit `751cc43`.

**Status: implementation self-verification only.** Independent QA reproduced
the previous revision (`751cc43`, 8 cases / 508 assertions) and raised coverage
boundaries that are addressed below with explicit tests and disclosures. That
does not constitute approval of this revision; independent review and
reproduction remain pending. This is not production behavior, C0/C3 completion,
capacity evidence, independent failure-domain proof, or activation of quotas,
retention, online shadow, deployment, or registration.

## Run

Prerequisites:

- repository dependencies installed offline (for example
  `pnpm install --offline --frozen-lockfile`; `run.sh` never installs or pulls);
- local Docker images already present (no pulls): `postgres:18-alpine`,
  `clickhouse/clickhouse-server:26.3.33.24-alpine`, `nats:2.14.6-alpine`,
  `node:24.22.3-bookworm-slim`;
- a local Docker unix endpoint (the host uses OrbStack); no `DOCKER_HOST` or
  `DOCKER_CONTEXT` override;
- no database/broker credentials, external services, or real customer data.

From the repository root:

```sh
./experiments/cross-store-recovery/run.sh
```

The command builds only the existing `@spectro/protocol`, `@spectro/artifacts`,
`@spectro/pipeline`, and `@spectro/processor` packages, generates deterministic
synthetic fixtures, captures early and final quiesced cut artifacts, runs every
restore case in fresh disposable stores, and removes only its own labeled
resources. Reports are written under ignored `.local/cross-store-recovery-<id>/`.
See [RESULTS.md](RESULTS.md) for observed versions, hashes, commands, outcomes,
QA follow-up, and failed development runs.

## Isolation and outbound suppression

- Every source/restore set gets a fresh uniquely named Docker **internal**
  network (`--internal`, private subnet) and fresh named data volumes. Store
  containers publish no ports, have no host bind mounts, have no IPv4 default
  route, and have no non-loopback IPv6 interface. Existing containers, volumes,
  networks, images, and the user's OrbStack application are never modified or
  stopped.
- Driver containers run on the internal network with a read-only root
  filesystem, `--cap-drop ALL`, `no-new-privileges`, and only read-only mounts
  for this repository, synthetic fixture/checkpoint files, and a loopback-only
  `/etc/resolv.conf` (`nameserver 127.0.0.1`). DNS lookups fail locally; a
  connection to documentation address `192.0.2.1:443` fails with `ENETUNREACH`.
- Outbound delivery handling is exercised with the **real**
  `AlertDeliveryWorker`, `NotificationDeliveryGateway`, and
  `NotificationSecretBox` classes in the complete case **and in every
  inconsistent/closed-scope case**:
  - a queued delivery for a disabled channel is marked `suppressed` with
    `last_error_code = destination_disabled` and `attempt_count = 0` before the
    gateway is called;
  - a queued delivery for an enabled channel targeting a private IP literal is
    rejected by the real gateway's `private_address` validation and marked
    `failed` without calling the DNS resolver or outbound transport;
  - historical `delivered` and `suppressed` rows remain unchanged;
  - `resolveProcessorAlertingConfig({ SPECTRO_ALERT_DELIVERY_MODE: 'disabled' })`
    reports `deliveryEnabled: false`.
- **Negative control:** even when AP is quarantined/closed, `AlertDeliveryWorker`
  still claims the synthetic delivery (`claimed: 1`) because it has no quota
  scope-recovery or outbound-closure gate. Scope-aware outbound suppression for
  closed scopes is not implemented and is not verified; only destination
  suppression and the private-address transport block are exercised.
- Cleanup removes only resources tracked by this run (`spectro.run=<runId>`) and
  verifies no labeled leftovers remain. It never runs a prune or stops OrbStack.

## Real components versus synthetic prototype

| Layer             | What runs here                                                                                                                                                                                                        | Boundary                                                                                                                                                                                                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protocol fixtures | `@spectro/protocol` `validateEvent` / `validateEnvelope` and byte limits                                                                                                                                              | Synthetic deterministic single-event envelopes only; public dummy HMAC/policy keys in fixture input, not credentials; broker uses single-event envelopes                                                                                                                  |
| PostgreSQL        | Fresh PostgreSQL 18.6; all 11 repository control-plane migrations (`apps/api/migrations`) and real alert tables; existing `experiments/quota-admission` prototype SQL (`schema.sql`, `admission.sql`, `recovery.sql`) | Quota/identity/retention ledger is the synthetic PostgreSQL-only prototype, not production schema; experiment helpers live in schema `c3`                                                                                                                                 |
| JetStream         | Fresh NATS 2.14.6 with real `@spectro/pipeline` `ensureJetStreamPipeline`, `JetStreamAdmissionSink`, `JetStreamAdmissionSource`, `readAdmissionPipelineSnapshot`, and the NATS stream snapshot/restore API            | No production credentials, live broker, or external routing; single-event envelopes only                                                                                                                                                                                  |
| ClickHouse        | Fresh ClickHouse 26.3.33.24 with the repository `events_v1` DDL; real `EventProcessor` and `ClickHouseProcessedEventWriter` via `@clickhouse/client`                                                                  | No pre-write expiry skip; visibility uses a driver-evaluated candidate retention predicate, recovery floor, and recovered scope-open gate. Production Product API has **no** logical-expiry or recovery-scope gate; ClickHouse itself does not filter closed/expired rows |
| Quota bridge      | Driver calls prototype `quota.admit`, `finish_attempt`, `processor_apply`, `open_restored_scope`, `visible_count`, `apply_recovery_policy`, `check_known_answer`                                                      | Production ingestion/processor do not yet call these quota/index/recovery functions; bridging is explicit experiment code, not production behavior                                                                                                                        |
| Alerts            | Real alert schema, encryption format, `AlertDeliveryWorker`, `NotificationDeliveryGateway`, `NotificationSecretBox`                                                                                                   | Delivery attempts are offline suppressed/blocked before transport; no real Slack/webhook/SMTP provider is contacted; no quota scope-aware closure                                                                                                                         |
| Checkpoint        | Quiesced `pg_dump -Fc`, ClickHouse DDL + Native stored-column export, NATS stream snapshot archive, and manifest with counts/hashes/anchors                                                                           | Independent snapshots are not a distributed transaction; the manifest is an unsigned external file (`trust.signed: false`, no signature field), not authenticated custody or historical coverage proof                                                                    |

`quota.event_store` is the prototype's PostgreSQL projection used by
`visible_count` and integrity functions; it is **not** ClickHouse. The driver
writes real ClickHouse rows through the real processor writer and separately
writes/cross-checks the prototype projection, requiring exact event-ID, scope,
anchor, and content agreement. The prototype's `event_store` is never
presented as ClickHouse evidence.

## Synthetic fixture

Two active projects/scopes and one retired scope are created:

| Scope | Project / environment           | Key                   | Pre-cut state                                                                                                      |
| ----- | ------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------ |
| AP    | `prj_c3_alpha` / `production`   | `key_c3_alpha_prod`   | 7 identities, 6 links, 6 cycles, 8 attempts, 3 processed store rows, 6 charged usage events                        |
| BP    | `prj_c3_beta` / `production`    | `key_c3_beta_prod`    | 2 identities, 2 links, 2 cycles, 2 attempts, 2 processed store rows, 2 charged usage events                        |
| RT    | `prj_c3_retired` / `production` | `key_c3_retired_prod` | 1 identity, 1 link, 1 cycle, 1 attempt, 1 processed store row, 1 charged usage event; retired by policy revision 2 |

Modeled time: base `2026-01-01T00:00:00Z`, 30-day candidate interval, deadline /
recovery floor `2026-01-31T00:00:00Z`, legacy cutover `2026-01-01T00:00:00Z`.

Events (each broker message is a single-event envelope):

- `ap_old_v1` (digest v1, admitted at base, confirmed, processed) — expired at
  the modeled deadline; physically present in ClickHouse and PostgreSQL.
- `ap_legacy` — pre-migration identity with `first_ms = 0`, ClickHouse
  `admitted_at_ms = 0`; uses legacy cutover fallback and expires at the modeled
  deadline.
- `ap_new_existing_v2` (digest v2, admitted near the deadline, confirmed,
  processed) — unexpired control event visible before and after restore.
- `ap_new_pending_v2` (digest v2, confirmed pre-cut, not processed; broker
  message pending) — new control event processed only after restore.
- `ap_hold_publishing` — active `publishing` lease at the cut, no broker or
  ClickHouse/event_store row; charged usage held.
- `ap_hold_uncertain_broker` — lease takeover leaves sticky `uncertain` cycle
  with fence 2 and charged usage; broker message is pending and unprocessed
  pre-cut.
- `ap_hold_uncertain_absent` — lease takeover plus explicit `uncertain`
  callback leaves sticky `uncertain` cycle with no lease/token, no broker or
  ClickHouse/event_store row; charged usage held with no observable store row.
- `ap_old_replay` — new envelope (`sentAt`/admission header near the deadline)
  re-sending the expired `ap_old_v1` event; delivered to the durable consumer and
  left **ack-pending** at the cut.
- `bp_old_v2` (expired), `bp_new_v2` (unexpired), `rt_event_v2` (processed then
  retired) for scope/isolation controls.
- Probe/conflict fixtures (`ap_probe_new`, `rt_probe_new`, `ap_unknown_event`,
  `ap_conflict_event`) are used only for closed-scope denial and broker
  inconsistency controls.

Quiesced non-empty broker at the final cut (real `SPECTRO_ADMITTED` work-queue
stream and `spectro-processor-v1` durable consumer): 3 stored messages
(sequences 6–8), 2 pending, 1 ack-pending, delivered sequence 6, ack floor 5.
The early cut's broker is empty after four acknowledged deliveries (ack floor
4), used only for the old-broker cut-mismatch case.

Alerts: deterministic synthetic encrypted channel secrets and four delivery rows
(two queued, one historical delivered, one historical suppressed) across a
disabled webhook channel and an enabled webhook channel whose destination is the
private literal `https://10.20.30.40/hook`.

## Checkpoint, manifest, and cut artifacts

Two quiesced cut points are captured from the source stores:

1. **Early cut** after early fixture phase (5 ClickHouse rows; open/early quota
   scopes; empty broker after four acked messages):
   `early-events.native`, `early-postgres.dump`, `early-jetstream.snapshot` +
   `early-jetstream-meta.json`.
2. **Final cut** after final fixture phase and policy application (6 ClickHouse
   rows; closed scopes with retired RT; non-empty broker):
   `postgres.dump`, `events.native`, `events-schema.sql`, `jetstream.snapshot`,
   and `manifest.json`.

The final manifest records source revision, tool/image versions, fixture/policy
metadata, known-answer references (versions/tags only), archive SHA-256s
(including early artifact references), per-scope PostgreSQL ledger
signatures/digests, minimal identity anchors, cycle/usage summaries, ClickHouse
canonical row hashes/anchors, JetStream stream/consumer positions and message
hashes, alert delivery states, and `trust: { signed: false }`. It contains no
raw keys, payloads, secrets, or environment files, and no signature or custody
proof. Restore compares stores against this unsigned manifest by content.

The restore-side digest keyring is injected per case via
`C3_AVAILABLE_KEY_VERSIONS`; only provisioned versions are placed in the
verification keyring and used for known-answer checks and broker digest
validation. The public deterministic fixture keys remain in the synthetic
fixture input because the generator needs them to compute fixture digests; this
is not a KMS, key-rotation, or independent-custody test.

Independent key/policy checks run before any scope opens: version-specific known
answers for available digest versions, explicit failure with NULL/wrong key and
latest-key fallback for missing versions, rejection of a correctly signed old
policy below minimum trusted revision 2, rejection of a tampered current policy,
and application of the current policy with recovery floor `now`. The current
policy signing key is present in all cases; a missing policy-signing-key case is
not part of this experiment.

## Restore cases

Each case restores into a fresh internal network and fresh PostgreSQL,
ClickHouse, and NATS containers/volumes. The complete case restores final
artifacts. Three cases use genuine artifacts from different quiesced cut points
against the final manifest. The remaining six cases restore final artifacts and
then inject a controlled corruption into disposable restored stores before
recovery checks (explicit fail-closed fault controls, not prerecorded corrupted
archives).

| Case                                  | Fixture / injection                                                                          | Expected recovery result                                                                                                                                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `complete`                            | Final PostgreSQL + ClickHouse + JetStream artifacts                                          | AP open, BP open, RT retired; anchors, holds, broker replay, visibility, alerts, isolation verified; negative controls recorded                                                                                        |
| `manifest_mismatch_missing_ch_cut`    | Final PostgreSQL + broker paired with early ClickHouse export missing `ap_new_existing_v2`   | Global `artifact_hash_mismatch:clickhouse`; AP/BP quarantined, RT retired; missing store row and CH manifest mismatch diagnosed                                                                                        |
| `mismatched_cut_old_pg_new_ch_broker` | Early PostgreSQL paired with final ClickHouse + final broker                                 | Global `artifact_hash_mismatch:postgres`; AP quarantined with PG manifest mismatch, CH event without identity/extra store row, pending/uncertain broker events without identities; BP quarantined globally; RT retired |
| `mismatched_cut_old_broker`           | Final PostgreSQL + ClickHouse paired with early empty broker snapshot                        | Global `artifact_hash_mismatch:jetstream`; AP broker manifest mismatch; AP/BP quarantined globally; RT retired                                                                                                         |
| `ch_anchor_mismatch`                  | Restored ClickHouse `admitted_at_ms` for AP `ap_new_existing_v2` incremented by 1 ms         | AP quarantined (`ch_anchor_mismatch`, CH manifest mismatch); BP open; RT retired                                                                                                                                       |
| `incomplete_index_missing_identity`   | Delete AP `ap_old_v1` link and identity from restored PostgreSQL                             | AP quarantined (`store_without_identity`, `cycle_link_count_mismatch`, CH/broker event without identity, PG manifest mismatch); BP open                                                                                |
| `broker_unknown_event`                | Publish an extra pending AP envelope whose event has no PostgreSQL identity                  | AP quarantined (`broker_event_without_identity`, broker manifest mismatch); BP open                                                                                                                                    |
| `broker_digest_conflict`              | Publish a pending AP envelope reusing a known event ID with different content                | AP quarantined (`broker_digest_conflict`, broker manifest mismatch); BP open                                                                                                                                           |
| `hold_state_tampered`                 | Flip an `uncertain` AP cycle and identity to `confirmed` consistently in restored PostgreSQL | AP quarantined by trusted PG manifest mismatch even though structural integrity faults are empty; BP open                                                                                                              |
| `missing_old_key_version`             | Restore keyring supplies only digest key version 2 (no v1 material used by verification)     | AP quarantined by prototype key-dependency check (`initialStatus=quarantined`, driver key guard not needed) with `key_version_unavailable:1` and `broker_key_unavailable:1`; BP (v2-only dependency) open; RT retired  |

Every closed scope is denied through the real prototype entry points
(`admission` returns `recovery_closed`, processing returns `recovery_closed`,
`visible_count` returns 0) while PostgreSQL rows, ClickHouse canonical/physical
rows, broker messages, and alerts remain unchanged by the denial probes.
ClickHouse raw retention query results and scope-gate behavior are recorded as
negative controls.

## What the complete case verifies (and explicitly does not claim)

- Restored store versions and ClickHouse schema DDL hash match the checkpoint;
  independent key/policy floor checks pass and stale/tampered policies are
  rejected. Restore keyring provides both v1 and v2 in this case.
- Per-event anchors agree across PostgreSQL `event_index.first_ms`, prototype
  `event_store.admitted_at_ms`, and real ClickHouse `admitted_at_ms`; legacy zero
  remains zero in both PostgreSQL and ClickHouse; old/new control events retain
  their original anchors; v1 and v2 digest versions coexist.
- All holds survive restore untouched: publishing lease, fence/token/lease
  expiry, sticky uncertainty, attempts, charged usage/bytes, and identity states
  (confirmed/pending/uncertain). Reconciliation without positive evidence is
  rejected; absence from ClickHouse/event_store does not release holds.
- The restored broker matches stream/consumer positions and message hashes.
  Draining the real consumer processes:
  - the expired old replay with preserved anchor (`first_ms` unchanged; envelope
    header was a new admission time; prototype skipped its projection;
    ClickHouse FINAL retains the original `admitted_at_ms` and only refreshes
    `processed_at_ms`; still invisible);
  - the pending new control event (processed with preserved anchor, now
    visible);
  - the uncertain-hold broker event (processed with preserved anchor, visible,
    while its cycle/usage remain conservatively `uncertain`/charged).
- **Negative control — pre-write skip:** after the prototype reports
  `processed: 0, skipped: 1`, the experiment still calls the real
  `EventProcessor` / ClickHouse writer. The expired event's ClickHouse
  `processed_at_ms` changes from `1767225601000` to `1769817601000` while
  `admitted_at_ms` stays `1767225600000`. This verifies that the expired replay
  row is physically rewritten and hidden only by the candidate query predicate
  plus recovery floor; it does **not** prove production pre-write skip.
- **Negative control — expiry floor:** the raw ClickHouse retention query at
  stale unfloored time `now - 1` returns the expired `ap_old_v1`/`ap_legacy` rows
  as well as the unexpired control event. Visibility expiry at deadline depends
  on the driver-supplied effective clock/floor, not on ClickHouse TTL or
  intrinsic table behavior.
- **Negative control — retired/closed scope gate:** the raw ClickHouse retention
  query still returns the unexpired retired `rt_event_v2` row; the retired
  denial (visible counts 0) comes from the external scope-open/retirement gate
  and prototype `visible_count`, not ClickHouse. In inconsistent cases, raw
  ClickHouse retention queries return unexpired rows for closed scopes while the
  driver-level scope gate and prototype `visible_count` return none.
- **Negative control — alert worker scope awareness:** the real alert worker
  runs in every case, including inconsistent/closed-scope cases, and still
  claims/suppresses/fails its synthetic deliveries (`claimed: 1`) because it has
  no quota scope-aware outbound closure. Destination suppression and private-IP
  rejection continue to hold.
- AP/BP visible sets stay isolated when a scope opens cleanly; retired scope
  stays closed and denies admission/processing/visibility.

## Explicit uncovered boundaries

The following are **not** implemented or verified here and must not be inferred
from passing cases:

- **Production processor pre-write skip / per-event admission resolution.**
  Current production `EventProcessor` accepts only one `admittedAt` per envelope
  and has no admission-index or expiry pre-write gate (ADR-067 §4.2 is proposed,
  not implemented). Expired replay still writes a ClickHouse version in this
  experiment and is hidden only by the candidate read predicate/floor. Mixed
  old-plus-new multi-event envelopes and real broker/processor rebatch are not
  exercised because broker messages are single-event envelopes.
- **Production closed-scope read/outbound gating.** The Product API has no
  logical-expiry predicate, recovery floor, or scope-recovery gate; ClickHouse
  itself returns unexpired rows for closed/retired scopes under the raw
  retention predicate. `AlertDeliveryWorker` has no quota scope-aware
  outbound-delivery closure. The experiment's driver-level gate and prototype
  `visible_count` are not production read-path isolation.
- **Manifest authentication and custody.** The external manifest is unsigned
  (`trust.signed: false`, no signature field) and is trusted by convention.
  Tampering with both the manifest and matching forged store contents, signed
  manifests, KMS/key-service failure/rotation, independent custody, and
  historical replay-source coverage proof are not tested.
- **Cut-skew breadth.** Three genuine differing-cut pairs from two quiesced cut
  points are tested (early CH vs final PG/broker, early PG vs final CH/broker,
  early broker vs final PG/CH). Arbitrary independent cut times, per-table skew,
  mid-transaction/crash cuts, write-in-flight snapshots, and power loss are not
  covered. The other six inconsistent cases inject controlled corruption into
  freshly restored disposable stores (superuser test affordances, not normal
  runtime permissions).
- **ADR-059 symbolication replay.** `EventProcessor` runs without a
  symbolication service/artifact blob store; symbolication decisions,
  referenced artifacts, and replay/regeneration are not exercised.
- **ADR-062 occurrence/regression alerting.** Error events, issue occurrence
  observations, issue lifecycle resolution/regression transitions, regression
  alert delivery idempotency, alert-rule evaluation (threshold metrics), and
  real Slack/webhook/SMTP providers are not exercised. The alert worker check
  runs `deliverPending` plus empty threshold evaluation (`evaluated: 0`) with
  synthetic encrypted channels and only verifies destination suppression/SSRF
  rejection.
- **Key-custody breadth.** The missing-key case restricts only the restore
  digest keyring to v2 (no v1 material used in known-answer or broker digest
  verification; public deterministic dummy keys remain in synthetic fixture
  input for digest generation). The policy signing key is present in every
  case; missing/corrupt policy key, rotation service, KMS, and independent
  recovery materials are not tested.
- **Storage lifecycle and environment breadth.** Physical deletion/TTL/merge
  lag, mixed-part behavior, disk reclamation, post-physical-deletion rebatch,
  ClickHouse background merge timing, capacity/performance, off-host backups,
  separate failure-domain hosts, and RPO/RTO are not measured. All containers
  share one OrbStack Docker host on separate fresh internal networks/volumes.

## Files

- `generate-fixtures.mjs` — protocol-validated deterministic synthetic fixture
  generator (public dummy test keys, deterministic alert secret vectors).
- `lib.mjs` — shared canonicalization, digest, and fixture ID helpers.
- `experiment.sql` — JSON-parameter adapters for the existing quota prototype
  functions (`c3` schema; disposable experiment only).
- `driver.mjs` — in-container fixture setup, early/final snapshot capture,
  restore verification, keyring isolation, negative controls, and fail-closed
  consistency checks.
- `run.mjs` — host Docker orchestrator for fresh networks/volumes/stores,
  early/final checkpoint extraction, all restore cases, isolation inspection,
  and tracked cleanup.
- `run.sh` — offline build and entrypoint.
- `RESULTS.md` — recorded observed runs, versions, hashes, QA follow-up, failed
  development runs, and limits.
