# Offline synthetic cross-store checkpoint validation and real-path observation (Issue #22 C3)

This directory is an **isolated, non-deployed offline experiment** for the C3
cross-store recovery checks in
[`PROJECT_QUOTAS_AND_RETENTION_PLAN_2026-12.md`](../../docs/architecture/PROJECT_QUOTAS_AND_RETENTION_PLAN_2026-12.md)
and [ADR-067 (Proposed)](../../docs/adr/ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md).
It was introduced at baseline
`3b3c0e6a4e723a72a1937e06c323e2b3b328fbb1`; the hardened negative controls and
cut-mismatch cases are on top of local commit `751cc43`. The real-path
observation scenarios (`observe.mjs`) were added on baseline
`826547d2cd6f832c9c0b87ae906f142bc5535eb7`.

**Status: implementation self-verification only.** Independent QA reproduced
the previous revision (`751cc43`, 8 cases / 508 assertions) and raised coverage
boundaries that are addressed below with explicit tests and disclosures. That
does not constitute approval of this revision; independent review and
reproduction remain pending. This is not production behavior, C0/C3 completion,
capacity evidence, independent failure-domain proof, or activation of quotas,
retention, online shadow, deployment, or registration. The observation
scenarios deliberately record the **current** production-path limitations
(no admission port, no logical expiry gate, no per-event anchor resolution in
the processor) rather than claiming proposed ADR-067 behavior is implemented.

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
restore case in fresh disposable stores, runs the four real-path observation
scenarios each in their own fresh disposable stores, and removes only its own
labeled resources. Reports are written under ignored `.local/cross-store-recovery-<id>/`.
See [RESULTS.md](RESULTS.md) for observed versions, hashes, commands, outcomes,
QA follow-up, failed development runs, and observation evidence.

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
- The four observation scenarios each start a fresh labeled internal network
  and fresh PostgreSQL, ClickHouse, and NATS containers/volumes, apply the same
  migrations/prototype schema/events DDL, and run `observe.mjs` in the same
  read-only, capability-dropped, `no-new-privileges` driver container with
  read-only mounts and loopback-only `/etc/resolv.conf`. Each scenario repeats
  the DNS (`EAI_AGAIN`) and documentation-range TCP (`ENETUNREACH`) probes,
  records that no alert worker or external provider is invoked, and has its
  network/port/bind/route/IPv6 isolation attested by the orchestrator after the
  driver exits. Observation runs add no outbound capability and perform no
  physical deletion, TTL, `OPTIMIZE`, or production/schema change.

## Real components versus synthetic prototype

| Layer             | What runs here                                                                                                                                                                                                                                           | Boundary                                                                                                                                                                                                                                                                                                                                                  |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protocol fixtures | `@spectro/protocol` `validateEvent` / `validateEnvelope` and byte limits                                                                                                                                                                                 | Synthetic deterministic single-event envelopes only; public dummy HMAC/policy keys in fixture input, not credentials; broker uses single-event envelopes                                                                                                                                                                                                  |
| PostgreSQL        | Fresh PostgreSQL 18.6; all 11 repository control-plane migrations (`apps/api/migrations`) and real alert tables; existing `experiments/quota-admission` prototype SQL (`schema.sql`, `admission.sql`, `recovery.sql`)                                    | Quota/identity/retention ledger is the synthetic PostgreSQL-only prototype, not production schema; experiment helpers live in schema `c3`                                                                                                                                                                                                                 |
| JetStream         | Fresh NATS 2.14.6 with real `@spectro/pipeline` `ensureJetStreamPipeline`, `JetStreamAdmissionSink`, `JetStreamAdmissionSource`, `ProcessorWorker`, `readAdmissionPipelineSnapshot`, and the NATS stream snapshot/restore API                            | No production credentials, live broker, or external routing; restore-case broker messages are single-event envelopes; observation scenarios add one validated two-event old+new envelope and an exact-envelope duplicate probe within the 120-second broker duplicate window                                                                              |
| ClickHouse        | Fresh ClickHouse 26.3.33.24 with the repository `events_v1` DDL; real `EventProcessor` and `ClickHouseProcessedEventWriter` via `@clickhouse/client`                                                                                                     | No pre-write expiry skip or per-event admission lookup. Observation visibility compares the stored ClickHouse `admitted_at_ms` candidate predicate, prototype `visible_count`, and a driver-only identity-anchored helper. Production Product API has **no** logical-expiry or recovery-scope gate; ClickHouse itself does not filter closed/expired rows |
| Quota bridge      | Driver calls prototype `quota.admit`, `finish_attempt`, `processor_apply`, `open_restored_scope`, `visible_count`, `apply_recovery_policy`, `check_known_answer`                                                                                         | Production ingestion/processor do not yet call these quota/index/recovery functions; bridging is explicit experiment code, not production behavior                                                                                                                                                                                                        |
| Observation path  | `observe.mjs` runs the real `JetStreamAdmissionSink`, `JetStreamAdmissionSource`, `ProcessorWorker`, `EventProcessor`, and `ClickHouseProcessedEventWriter` with injected deterministic clocks and call-recording wrappers around the real source/writer | Wrappers only record calls/order; writes, ACKs, broker state, and ClickHouse rows are real. Prototype `processor_apply`/`visible_count` controls are separate experiment calls, not production behavior. Driver candidate-predicate, scope-open, and identity-anchored visibility helpers are experiment-only, not production read-path protection        |
| Alerts            | Real alert schema, encryption format, `AlertDeliveryWorker`, `NotificationDeliveryGateway`, `NotificationSecretBox`                                                                                                                                      | Delivery attempts are offline suppressed/blocked before transport; no real Slack/webhook/SMTP provider is contacted; no quota scope-aware closure                                                                                                                                                                                                         |
| Checkpoint        | Quiesced `pg_dump -Fc`, ClickHouse DDL + Native stored-column export, NATS stream snapshot archive, and manifest with counts/hashes/anchors                                                                                                              | Independent snapshots are not a distributed transaction; the manifest is an unsigned external file (`trust.signed: false`, no signature field), not authenticated custody or historical coverage proof                                                                                                                                                    |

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

Events (each restore-case broker message is a single-event envelope):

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

Additional observation fixtures (`fixtures.observations`) are separate from the
restore set, also protocol-validated by `validateEvent`/`validateEnvelope` and
byte-bounded, and use only scope AP (`prj_c3_alpha` / `production`):

- `obs_expired_original` (id `...0191`) — admitted/confirmed at `baseMs`; its
  original single-event envelope with the old `baseMs` admission header stays
  pending in the broker until the modeled deadline.
- `obs_expired_replay` (id `...0192`) — admitted/confirmed at `baseMs`, initially
  processed at `baseMs + 1000`, then replayed at the deadline through a new
  envelope (`sentAt` and admission header `nowMs - 1000`, same event ID).
- `obs_mixed_old` (id `...019b`, expired at the deadline) and `obs_mixed_new`
  (id `...019c`, fresh at the deadline) — the two-event mixed envelope `sentAt
nowMs - 1000` is admitted as one prototype submission at `nowMs - 1000`,
  preserving `obs_mixed_old.first_ms = baseMs` and assigning `obs_mixed_new`
  `first_ms = nowMs - 1000`.
- `obs_duplicate` (id `...01a5`, admitted/confirmed at `nowMs - 10_000`) — first
  envelope `sentAt nowMs - 10_000`, exact-envelope retry at the same `sentAt`
  (same envelope ID/msgID), then a new envelope `sentAt nowMs - 1000` carrying
  the same event ID.
- `obs_missing_identity` (id `...01af`, header `nowMs - 1000`) — never inserted
  into `quota.event_index`; `obs_missing_identity_control` (id `...01b0`,
  admitted/confirmed at `nowMs - 10_000`) seeds one clean identity so the fresh
  scope can open and remain fault-free while the missing-identity event is
  processed.
- Modeled deadlines, `baseMs`, `nowMs`, floor, and payload/context contents are
  recorded in `fixtures.json` / observation evidence.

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

## Real-path observation scenarios

Each of the four observation scenarios starts a fresh internal network and fresh
PostgreSQL/ClickHouse/NATS stores, applies the repository migrations plus the
existing quota prototype SQL and ClickHouse DDL, seeds only synthetic scope AP
state through the prototype functions, applies the signed recovery policy at
floor `nowMs`, opens AP through `open_restored_scope`, and drives the real path:
the real `JetStreamAdmissionSink` publishes protocol-valid envelopes, the real
`JetStreamAdmissionSource` + `ProcessorWorker` + `EventProcessor` consume and
process them, and the real `ClickHouseProcessedEventWriter` inserts into
`spectro.events_v1`. Deterministic clocks are injected for `sentAt`, admission
headers, and processing time; thin wrappers record calls/ordering around the
real source and writer without replacing them. The real broker and ClickHouse
are always used.

"Visibility" below is recorded with three distinct experiment views, **none of
which is production read-path protection**:

1. **Candidate predicate on real ClickHouse rows** — a driver-issued
   `SELECT ... FROM events_v1 FINAL` using the stored ClickHouse
   `admitted_at_ms` anchor plus the recovery floor; it is a candidate SQL
   predicate, not a production API query.
2. **Prototype `visible_count`** — the PostgreSQL prototype's provisional
   projection/identity/scope gate, called separately as a control.
3. **Driver identity-anchored helper** — a driver-only check that joins real
   ClickHouse rows with prototype `event_index.first_ms` and the open-scope gate
   to illustrate proposed per-event anchor behavior; it is not wired into
   production, ClickHouse, or the Product API.

All visibility views use the effective trusted time
`max(observed processing time, recovery floor)`; stale-clock observations use
`floor - 1 ms` solely as an external-floor negative control. The current
production `EventProcessor` has **no admission port, no per-event first-admission
lookup, no logical-expiry predicate, and no pre-write skip**; the observed real
behavior therefore intentionally demonstrates these gaps.

| Scenario              | Real-path observation (observed in the recorded run; timings are modeled ms)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Expected limitation / negative control (not a production guarantee)                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expired_single`      | Two single-event probes. **Old header:** `obs_expired_original` message sits pending with `admittedAt = baseMs`; at the deadline the real worker processes 1 event, the writer inserts 1 ClickHouse version (`admitted_at_ms = baseMs`, `processed_at_ms = nowMs + 1000`), and the delivery is ACKed (ack floor advances). ClickHouse FINAL retains the expired row; the candidate predicate at the floor hides it, while the stale unfloored clock (`floor - 1`) exposes it. Prototype `processor_apply` returns `{processed:0, skipped:1}`, `event_store` stays empty, `visible_count = 0`. **Fresh header replay:** `obs_expired_replay` was processed once at `baseMs + 1000` (anchor `baseMs`, prototype `event_store` admitted `baseMs`); its deadline replay has a new envelope/header `admittedAt = nowMs - 1000`. The real worker processes 1 event and ACKs; the writer inserts a second ClickHouse version (non-FINAL observed 2 versions: min admitted `baseMs`, max admitted `nowMs - 1000`), FINAL row `admitted_at_ms = nowMs - 1000`, `processed_at_ms = nowMs + 2000`. The candidate predicate now shows the replayed event as unexpired; the driver identity helper and prototype still treat `first_ms = baseMs` as expired (`visible_count = 0`, prototype skip `{0,1}`, `event_store` unchanged). | The real path writes expired events and ACKs them; no pre-write skip exists. A fresh replay header renews ClickHouse `admitted_at_ms`, so even the candidate expiry predicate exposes the expired replay. Only the prototype/driver-only checks hide it; the driver identity-anchored helper and candidate predicate are not production read paths. The stale unfloored clock exposes the old-header row, showing the recovery floor is an external policy input, not ClickHouse TTL. |
| `mixed_old_new`       | The prototype admits the two-event envelope `[obs_mixed_old, obs_mixed_new]` as one submission at `nowMs - 1000`: `obs_mixed_old` keeps `first_ms = baseMs`; `obs_mixed_new` gets `first_ms = nowMs - 1000`, confirmed. The old event was initially processed at `baseMs + 1000` (ClickHouse row admitted `baseMs`, prototype `event_store` admitted `baseMs`). At the deadline the real consumer delivers the mixed envelope (header `admittedAt = nowMs - 1000`); `ProcessorWorker.runOnce` returns `processed: 2` in one call and one writer append of 2 rows, then ACKs (ack floor advances 2). ClickHouse FINAL rows: old event admitted `nowMs - 1000` (renewed; observed 2 non-FINAL versions) processed `nowMs + 3000`; new event admitted `nowMs - 1000` processed `nowMs + 3000`. Candidate predicate shows both; driver identity helper shows only the new event; prototype `processor_apply` returns `{processed:1, skipped:1}`, `event_store` keeps old admitted `baseMs` and stores new admitted `nowMs - 1000`, `visible_count = 1`.                                                                                                                                                                                                                                                                    | The real processor has no per-event admission resolution and copies the envelope header admitted time onto every item, renewing the expired old event in ClickHouse. The new event is retained, but its ClickHouse anchor is the envelope admission time rather than a looked-up per-event time (equal here by setup). Prototype per-event skip/anchor behavior is not wired into production; all visibility helpers are experiment-only.                                             |
| `unexpired_duplicate` | `obs_duplicate` identity/confirmed `first_ms = nowMs - 10_000`. First envelope (`sentAt = nowMs - 10_000`, header same) is consumed by the real worker, writes one ClickHouse row (admitted `nowMs - 10_000`, processed `nowMs + 1000`), ACKs (floor 1); prototype `processor_apply` processes 1 and stores admitted `nowMs - 10_000`. An exact-envelope retry (same `sentAt`/envelope ID/msgID, wall-clock within seconds) is accepted by the real sink without storing another message: stored/pending/ack-pending stay 0/0/0, delivered/ack floor stay 1/1; a real worker poll is `idle` with no delivery/append; a raw JetStream publish probe returns `duplicate: true`, `seq: 1`, `stream: SPECTRO_ADMITTED` and no extra stored message. A second envelope with the same event ID but `sentAt = nowMs - 1000` gets a distinct envelope ID, is stored/delivered, processed (1) and ACKed (floor 2): ClickHouse converges to 1 FINAL row with `admitted_at_ms = nowMs - 1000`, `processed_at_ms = nowMs + 2000` (observed 2 non-FINAL versions, admitted min `nowMs - 10_000`/max `nowMs - 1000`). Prototype `processor_apply` processes the unexpired duplicate but `event_store.admitted_at_ms` stays `nowMs - 10_000` while `processed_at_ms` updates to `nowMs + 2000`; `visible_count = 1`.                  | Exact-envelope deduplication comes from the real JetStream 120-second duplicate window only. A new envelope carrying the same unexpired event is processed again; the real ClickHouse row's `admitted_at_ms` changes to the new header time, so the proposed "unchanged admitted_at_ms" convergence is not met by production and holds only in the prototype projection. Duplicate behaviour beyond the broker window, merge timing, and TTL are not observed.                        |
| `missing_identity`    | A clean control identity (`obs_missing_identity_control`, `first_ms = nowMs - 10_000`) makes AP open and fault-free. `obs_missing_identity` has no `quota.event_index` row and is published with header `admittedAt = nowMs - 1000`. The real worker processes 1 event and ACKs (floor 1); real ClickHouse has 1 FINAL/physical row admitted `nowMs - 1000`, processed `nowMs + 1000`. Prototype `processor_apply` fails closed with `index_unavailable`; `event_store` stays empty and prototype `visible_count = 0`. Candidate predicate with the open driver scope gate shows the missing-identity event; the driver identity-anchored helper excludes it because the identity is absent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Production has no admission port to resolve identity before writing: the missing-identity event is written and ACKed. The scope-open gate alone does not detect missing identity because the scope itself is clean; only a separate driver identity helper and the prototype control exclude it, and neither is production read-path protection.                                                                                                                                      |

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
  experiment and is hidden only by the candidate read predicate/floor. The
  observation scenarios explicitly reproduce this on the real consumer/processor
  path (expired single event, two-event old+new envelope, unexpired duplicate,
  missing identity); restore-case broker messages remain single-event envelopes.
  One two-event mixed envelope is exercised in observation; 100-item/maximum
  envelopes, other rebatch shapes, and real ingestion/admission wiring are not
  exercised.
- **Observation visibility and gating are not production protection.** The
  candidate ClickHouse expiry predicate, recovery floor, open-scope gate, and
  identity-anchored visibility helper in `observe.mjs` are experiment-only
  driver evaluations; prototype `processor_apply`/`visible_count` are separate
  prototype calls not wired into production ingestion, processor, or Product
  API. The recorded observation "expected limitations" (renewed anchors,
  duplicate anchor shift, missing-identity writes/ACKs) are observations of the
  current production path, not accepted behavior or a claim that a gate exists.
- **Observation timing, wrappers, and scope breadth.** Observation scenarios use
  injected deterministic clocks for `sentAt`, admission headers, and processing
  time, call-recording wrappers around the real source/writer, and only one
  synthetic scope (AP). Exact-envelope duplicate suppression relies on real
  NATS wall-clock duplicate window (observed within seconds of first publish;
  behavior beyond 120 seconds is untested). Non-FINAL ClickHouse version counts
  are observed snapshot values and may be collapsed by background merges.
  Mid-consume crashes/restarts, `nak` redelivery after processing failure,
  max-deliver exhaustion, concurrent consumers, server clock skew, physical
  TTL/deletion/merge lag, and disk reclamation are not exercised.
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
  generator (public dummy test keys, deterministic alert secret vectors, and
  separate validated observation envelopes including the mixed two-event
  envelope).
- `lib.mjs` — shared canonicalization, digest, and fixture ID helpers.
- `experiment.sql` — JSON-parameter adapters for the existing quota prototype
  functions (`c3` schema; disposable experiment only).
- `driver.mjs` — in-container fixture setup, early/final snapshot capture,
  restore verification, keyring isolation, negative controls, and fail-closed
  consistency checks for the restore cases.
- `observe.mjs` — in-container observational driver for the four real-path
  scenarios: seeds prototype state, publishes protocol-valid envelopes with the
  real `JetStreamAdmissionSink`, consumes with the real `JetStreamAdmissionSource`
  / `ProcessorWorker` / `EventProcessor` / `ClickHouseProcessedEventWriter`,
  records broker/consumer ACK state, ClickHouse writes, anchors, visibility
  views, and isolation probes; performs no deletion or outbound calls.
- `run.mjs` — host Docker orchestrator for fresh networks/volumes/stores,
  early/final checkpoint extraction, all restore cases, all observation
  scenarios, isolation inspection, and tracked cleanup.
- `run.sh` — offline build and entrypoint.
- `RESULTS.md` — recorded observed runs, versions, hashes, QA follow-up, failed
  development runs, observation evidence, and limits.
