# Offline synthetic cross-store checkpoint validation (Issue #22 C3)

This directory is an **isolated, non-deployed offline experiment** for the C3
cross-store recovery checks in
[`PROJECT_QUOTAS_AND_RETENTION_PLAN_2026-12.md`](../../docs/architecture/PROJECT_QUOTAS_AND_RETENTION_PLAN_2026-12.md)
and [ADR-067 (Proposed)](../../docs/adr/ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md).
It was introduced at baseline
`3b3c0e6a4e723a72a1937e06c323e2b3b328fbb1`.

**Status: implementation self-verification only.** Independent review and
reproduction have not approved it. It is not production behavior, C0/C3
completion, capacity evidence, independent failure-domain proof, or activation
of quotas, retention, online shadow, deployment, or registration.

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
synthetic fixtures, runs the source fixture and quiesced checkpoint cut, restores
each case into fresh disposable stores, runs all assertions, writes an ignored
report under `.local/cross-store-recovery-<id>/`, and removes only its own
labeled resources. See [RESULTS.md](RESULTS.md) for observed versions, hashes,
commands, and outcomes.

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
- Outbound delivery suppression is exercised with the **real**
  `AlertDeliveryWorker`, `NotificationDeliveryGateway`, and
  `NotificationSecretBox` classes against restored PostgreSQL `alert_deliveries`
  rows:
  - a queued delivery for a disabled channel is marked `suppressed` with
    `last_error_code = destination_disabled` and `attempt_count = 0` before the
    gateway is called;
  - a queued delivery for an enabled channel targeting a private IP literal is
    rejected by the real gateway's `private_address` validation and marked
    `failed` without calling the DNS resolver or outbound transport;
  - historical `delivered` and `suppressed` rows remain unchanged;
  - `resolveProcessorAlertingConfig({ SPECTRO_ALERT_DELIVERY_MODE: 'disabled' })`
    reports `deliveryEnabled: false`.
- Cleanup removes only resources tracked by this run (`spectro.run=<runId>`) and
  verifies no labeled leftovers remain. It never runs a prune or stops OrbStack.

## Real components versus synthetic prototype

| Layer             | What runs here                                                                                                                                                                                                        | Boundary                                                                                                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protocol fixtures | `@spectro/protocol` `validateEvent` / `validateEnvelope` and byte limits                                                                                                                                              | Synthetic deterministic events only; public dummy HMAC/policy keys, not credentials                                                                                             |
| PostgreSQL        | Fresh PostgreSQL 18.6; all 11 repository control-plane migrations (`apps/api/migrations`) and real alert tables; existing `experiments/quota-admission` prototype SQL (`schema.sql`, `admission.sql`, `recovery.sql`) | Quota/identity/retention ledger is the synthetic PostgreSQL-only prototype, not production schema; experiment helpers live in schema `c3`                                       |
| JetStream         | Fresh NATS 2.14.6 with the real `@spectro/pipeline` `ensureJetStreamPipeline`, `JetStreamAdmissionSink`, `JetStreamAdmissionSource`, `readAdmissionPipelineSnapshot`, and the NATS stream snapshot/restore API        | No production credentials, no live broker, no external message routing                                                                                                          |
| ClickHouse        | Fresh ClickHouse 26.3.33.24 with the repository `events_v1` DDL; real `EventProcessor` and `ClickHouseProcessedEventWriter` via `@clickhouse/client`                                                                  | Visibility uses an explicit candidate retention predicate plus recovery floor and recovered scope-open gate; current production Product API has **no** logical-expiry predicate |
| Quota bridge      | Driver calls prototype `quota.admit`, `finish_attempt`, `processor_apply`, `open_restored_scope`, `visible_count`, `apply_recovery_policy`, `check_known_answer`                                                      | Production ingestion/processor do not yet call these quota/index/recovery functions; bridging is explicit experiment code, not production behavior                              |
| Alerts            | Real alert schema, encryption format, `AlertDeliveryWorker`, `NotificationDeliveryGateway`, `NotificationSecretBox`                                                                                                   | Delivery attempts are offline suppressed/blocked before transport; no real Slack/webhook/SMTP provider is contacted                                                             |
| Checkpoint        | Quiesced `pg_dump -Fc`, ClickHouse DDL + Native stored-column export, NATS stream snapshot archive, and manifest with counts/hashes/anchors                                                                           | Independent snapshots are not a distributed transaction; manifest is an unsigned synthetic file, not authenticated key custody or historical coverage proof                     |

`quota.event_store` is the prototype's PostgreSQL projection used by
`visible_count` and integrity functions; it is **not** ClickHouse. The driver
writes real ClickHouse rows through the real processor writer and separately
writes/cross-checks the prototype projection, requiring exact event-ID,
scope, anchor, and content agreement. The prototype's `event_store` is never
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

Events:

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

Quiesced non-empty broker at the cut (real `SPECTRO_ADMITTED` work-queue stream
and `spectro-processor-v1` durable consumer): 3 stored messages (sequences 6–8),
2 pending, 1 ack-pending, delivered sequence 6, ack floor 5.

Alerts: deterministic synthetic encrypted channel secrets and four delivery rows
(two queued, one historical delivered, one historical suppressed) across a
disabled webhook channel and an enabled webhook channel whose destination is the
private literal `https://10.20.30.40/hook`.

## Checkpoint and manifest

The cut is taken after all fixture actions finish and no client is writing:

1. PostgreSQL `pg_dump -Fc` of the fresh synthetic database.
2. ClickHouse `create_table_query` DDL plus Native-format export of the stored
   columns of `spectro.events_v1` (ordered deterministically).
3. NATS `$JS.API.STREAM.SNAPSHOT.SPECTRO_ADMITTED` archive plus its config/state
   metadata.
4. A manifest recording source revision, tool/image versions, fixture/policy
   metadata, known-answer references (versions/tags only), archive SHA-256s,
   per-scope PostgreSQL ledger signatures/digests, minimal identity anchors,
   cycle/usage summaries, ClickHouse canonical row hashes/anchors, JetStream
   stream/consumer positions and message hashes, and alert delivery states.
   No raw keys, payloads, secrets, or environment files are written into the
   manifest.

The manifest is compared per scope during recovery. Archive-file hash mismatches
and unattributable broker/schema faults fail the whole restore closed; per-scope
content/coverage inconsistencies close the affected scope while clean scopes can
open independently. A trusted per-scope PostgreSQL digest is also supplied to
`quota.open_restored_scope`.

Independent key/policy checks run before any scope opens: version-specific known
answers for digest keys v1/v2, rejection of a correctly signed old policy below
the minimum trusted revision 2, rejection of a tampered current policy, and
application of the current policy with recovery floor `now`.

## Restore cases

Each case restores into a fresh internal network and fresh PostgreSQL,
ClickHouse, and NATS containers/volumes. The complete case restores the final
checkpoint artifacts; the mismatched-cut case restores the genuine early
ClickHouse export paired with the final PostgreSQL/broker cut. The remaining
inconsistent-coverage cases restore the complete artifacts and then inject a
controlled corruption into the disposable restored stores before recovery checks
(explicit fail-closed fault controls, not separate prerecorded archives).

| Case                                | Fixture / injection                                                                          | Expected recovery result                                                                                                                |
| ----------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `complete`                          | Final PostgreSQL + ClickHouse + JetStream artifacts                                          | AP open, BP open, RT retired; anchors, holds, broker replay, visibility, alerts, isolation all verified                                 |
| `manifest_mismatch_missing_ch_cut`  | Final PostgreSQL/broker paired with early ClickHouse export missing `ap_new_existing_v2`     | Global `artifact_hash_mismatch:clickhouse`; AP/BP quarantined, RT retired; missing store row and CH manifest mismatch diagnosed         |
| `ch_anchor_mismatch`                | Restored ClickHouse `admitted_at_ms` for AP `ap_new_existing_v2` incremented by 1 ms         | AP quarantined (`ch_anchor_mismatch`, CH manifest mismatch); BP open; RT retired                                                        |
| `incomplete_index_missing_identity` | Delete AP `ap_old_v1` link and identity from restored PostgreSQL                             | AP quarantined (`store_without_identity`, `cycle_link_count_mismatch`, CH/broker event without identity, PG manifest mismatch); BP open |
| `broker_unknown_event`              | Publish an extra pending AP envelope whose event has no PostgreSQL identity                  | AP quarantined (`broker_event_without_identity`, broker manifest mismatch); BP open                                                     |
| `broker_digest_conflict`            | Publish a pending AP envelope reusing a known event ID with different content                | AP quarantined (`broker_digest_conflict`, broker manifest mismatch); BP open                                                            |
| `hold_state_tampered`               | Flip an `uncertain` AP cycle and identity to `confirmed` consistently in restored PostgreSQL | AP quarantined by trusted PG manifest mismatch even though structural integrity faults are empty; BP open                               |
| `missing_old_key_version`           | Recovery supplies only available digest key version 2                                        | AP quarantined because it depends on v1; BP (v2-only dependency) open; RT retired                                                       |

Every closed scope is denied through the real prototype entry points
(`admission` returns `recovery_closed`, processing returns `recovery_closed`,
`visible_count` returns 0, ClickHouse gate returns no visible rows) while
PostgreSQL rows, ClickHouse canonical/physical rows, broker messages, and alerts
remain unchanged by the denial probes.

## What the complete case verifies

- Restored store versions and ClickHouse schema DDL hash match the checkpoint;
  independent key/policy floor checks pass and stale/tampered policies are
  rejected.
- Per-event anchors agree across PostgreSQL `event_index.first_ms`, prototype
  `event_store.admitted_at_ms`, and real ClickHouse `admitted_at_ms`; legacy
  zero remains zero in both PostgreSQL and ClickHouse; old/new control events
  retain their original anchors; v1 and v2 digest versions coexist.
- All holds survive restore untouched: publishing lease, fence/token/lease
  expiry, sticky uncertainty, attempts, charged usage/bytes, and identity states
  (confirmed/pending/uncertain). Reconciliation without positive evidence is
  rejected; absence from ClickHouse/event_store does not release holds.
- The restored broker matches stream/consumer positions and message hashes.
  Draining the real consumer processes:
  - the expired old replay with preserved anchor (`first_ms` unchanged;
    envelope header was a new admission time; prototype skipped it; ClickHouse
    FINAL retains the original `admitted_at_ms` and only refreshes
    `processed_at_ms`; still invisible);
  - the pending new control event (processed with preserved anchor, now
    visible);
  - the uncertain-hold broker event (processed with preserved anchor, visible,
    while its cycle/usage remain conservatively `uncertain`/charged).
- Expired and legacy rows remain physically present in ClickHouse but invisible
  through the candidate retention predicate at the recovery floor, including
  with a modeled stale clock below the floor; ClickHouse visibility matches the
  prototype `visible_count` for each scope; AP/BP visible sets stay isolated;
  retired scope stays closed and denies admission/processing/visibility.
- Outbound suppression and network-isolation checks described above pass.

## Limitations

- **Not production behavior.** The quota/retention/identity model is the
  synthetic PostgreSQL prototype; production ingestion, processor, and Product
  API do not implement the proposed integration, and the Product API has no
  logical-expiry predicate. No production code, migration, deployment,
  registration, online shadow, or persistent schema change was made.
- **Not an independent failure domain.** All fresh containers share one Docker
  host (OrbStack) and separate fresh internal networks/volumes on the same
  machine. There is no separate host, off-host backup, crash/power-loss timing,
  or measured RPO/RTO.
- **No physical deletion/TTL/merge work.** Physical deletion was prohibited;
  expired rows remain physically present; ClickHouse merges/TTL lag, mixed-part
  behavior, disk reclamation, and post-physical-deletion rebatch are not tested.
- **Corruption controls are bounded.** Only the mismatched-cut case uses a
  checkpoint archive from a different cut; the other inconsistent cases inject
  controlled corruption into freshly restored disposable stores before recovery
  checks. Superuser fixture mutations model damaged restores/imports and are not
  normal runtime permissions.
- **Outbound scope is bounded.** Real alert worker/gateway suppression and
  private-address rejection are verified with synthetic encrypted channels and
  an injected DNS/transport trap; no external provider, SMTP, Slack, or webhook
  is contacted, and the full issue-regression/occurrence alert path is not
  re-exercised with error events.
- **Custody and manifest trust are synthetic.** Digest/policy keys are public
  deterministic test vectors; no KMS, versioned key service, independent
  custody, signed manifest, or historical replay-source coverage proof is
  implemented. Cross-run archive/manifest hashes vary with generated attempt
  tokens and archive timestamps while deterministic fixture/canonical ClickHouse
  hashes stay stable.
- **No capacity or performance claims.** Small correctness fixtures do not
  measure throughput, latency, WAL/backup size, merge-peak disk, or production
  budgets. C0 remains open; C1–C4 remain open.

## Files

- `generate-fixtures.mjs` — protocol-validated deterministic synthetic fixture
  generator (public dummy test keys, deterministic alert secret vectors).
- `lib.mjs` — shared canonicalization, digest, and fixture ID helpers.
- `experiment.sql` — JSON-parameter adapters for the existing quota prototype
  functions (`c3` schema; disposable experiment only).
- `driver.mjs` — in-container fixture setup, quiesced snapshot capture, restore
  verification, and fail-closed consistency checks.
- `run.mjs` — host Docker orchestrator for fresh networks/volumes/stores,
  checkpoint extraction, all restore cases, isolation inspection, and tracked
  cleanup.
- `run.sh` — offline build and entrypoint.
- `RESULTS.md` — recorded observed runs, versions, hashes, failed development
  runs, and limits.
