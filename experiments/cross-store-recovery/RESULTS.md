# Observed verification record

- Date: 2026-12-26
- Repository baseline for the real-path observation extension:
  `826547d2cd6f832c9c0b87ae906f142bc5535eb7` (`t3/offline-recovery-experiment`,
  extending the prior hardening at `3b3c0e6a4e723a72a1937e06c323e2b3b328fbb1`)
- Prior revision: local commit `751cc43` (8 cases / 508 assertions, reproduced
  by independent QA; QA raised the boundaries addressed in this revision)
- Command: `./experiments/cross-store-recovery/run.sh` from the repository root
- Host: macOS Darwin 27.4.0 arm64, 10 CPUs, 34,359,738,368 bytes memory;
  OrbStack Docker server 29.8.2; Node.js v24.24.0; pnpm 12.3.4
- Container images (all local; never pulled):
  - `postgres:18-alpine` — `sha256:6def1cb8d5ffa3443c527419cc13f395ab328c27bf90fcb1e80831aae4103bc3`
  - `clickhouse/clickhouse-server:26.3.33.24-alpine` — `sha256:07fb25a3c16f0a6ab6e5d6914ded9f32dab53f7cdbfdcf405c417010b9ab9ed0`
  - `nats:2.14.6-alpine` — `sha256:9a0ca55c529ec25c2c95866fcc34557af9f4665d2abaea8a6045f942d7e7e57b`
  - `node:24.22.3-bookworm-slim` — `sha256:8400c2d5d72e1cb9efd5ac46761a9d4622d5f92e81b620db71d4042ebaf68665`
- Store versions observed in containers: PostgreSQL 18.6, ClickHouse 26.3.33.24,
  NATS 2.14.6
- Fixture: synthetic protocol-valid custom envelopes (restore single-event set
  plus separate observation single-event/two-event set) and public deterministic
  dummy digest/policy/alert keys only. No customer data, production/staging
  connections, external network, online shadow, deployment, physical deletion,
  or registration.

## Real-path observation extension (baseline 826547d)

The full command exited **0** after 116.6 seconds, report directory
`.local/cross-store-recovery-668f5bd4` (ignored; synthetic data only):

```text
PASS - 10 offline synthetic cross-store cases and 4 observation scenarios passed; report: .local/cross-store-recovery-668f5bd4
checkpoint manifest sha256: 59d66d8eb50248f2c07ba4d2d6847840997a6067f1129274556098bcad117006
ok - case complete: 189 assertions
ok - case manifest_mismatch_missing_ch_cut: 69 assertions
ok - case mismatched_cut_old_pg_new_ch_broker: 73 assertions
ok - case mismatched_cut_old_broker: 68 assertions
ok - case ch_anchor_mismatch: 71 assertions
ok - case incomplete_index_missing_identity: 70 assertions
ok - case broker_unknown_event: 69 assertions
ok - case broker_digest_conflict: 69 assertions
ok - case hold_state_tampered: 67 assertions
ok - case missing_old_key_version: 74 assertions
ok - observation expired_single: 94 assertions
ok - observation mixed_old_new: 71 assertions
ok - observation unexpired_duplicate: 75 assertions
ok - observation missing_identity: 44 assertions
cleanup: 45 containers, 45 volumes, 15 networks removed; no self-created leftovers
```

Total visible assertions: 819 restore + 284 observation = 1103. All 10 restore
cases retained their previous assertion counts; the observation fixtures added
to `fixtures.json` changed the fixture hash to
`4964f79273bed339a029fc54a66dd2d46f2e72ca547de0408aa6a5864c62e4ac`.
Checkpoint artifacts observed in this run: `postgres.dump` 188282 bytes
`2251c7974f75163657902ea100238eb4ac80cc6f3f38a686f2b520d2b9bca26c`;
`early-postgres.dump` 187038 bytes
`d2ca455924e39dcb04a45e2446d025f736e2a8157302bbc98c7d463334cd2826`;
`events.native` 2616 bytes
`2a0e8a6ef9d7f1843a8198d3c38f10cd9e36b29d7085e15affd51718fedcba6e`;
`early-events.native` 4138 bytes
`eff880d5a4a8e4c8d43654d5d5862c73c18f1b3eb90400c5e1fee4c9f162e357`;
`events-schema.sql` DDL `c81e49606680f8b954f67c40f0501a72e56f379bbefc9eb2e36246023defe987`;
`jetstream.snapshot` 2267 bytes
`b66ca8e2246f47950f4cc891d9231f6e74335ede121e8ff14580663a1a05720a`;
`early-jetstream.snapshot` 1491 bytes
`12b1c1063ebf54bbea0c8c546e50148d9e3b157f73b2d31af9518f446ce0678e`.
PostgreSQL dump/signature/manifest/JetStream snapshot hashes vary with random
attempt tokens, UUIDs, and timestamps as before; the observation evidence values
below were identical in the preceding passing run with the same behavior
(`.local/cross-store-recovery-45be7644`).

### Observation scenarios: real writes, ACK, anchors, visibility

All observation scenarios ran on fresh internal networks and fresh stores with
PostgreSQL 18.6, ClickHouse 26.3.33.24, and NATS 2.14.6. The real
`JetStreamAdmissionSink`, `JetStreamAdmissionSource`, `ProcessorWorker`,
`EventProcessor`, and `ClickHouseProcessedEventWriter` executed every
publish/delivery/write; deterministic clocks were injected and thin wrappers
recorded call ordering/batches. Prototype `processor_apply`/`visible_count`
calls were separate controls; visibility was recorded through the candidate
ClickHouse predicate (stored `admitted_at_ms` + recovery floor), prototype
`visible_count`, and a driver-only identity-anchored helper. None of those
visibility helpers is production read-path protection.

| Scenario              | Real write / ACK / anchor / visibility evidence (observed values)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expired_single`      | **Old-header probe:** pending `obs_expired_original` (`...0191`, header `admittedAt=1767225600000`) delivered to the real worker, processed 1, one writer append, ACKed (delivered/ack floor 2 after prior lifecycle step); ClickHouse FINAL row admitted `1767225600000`, processed `1769817601000`, physical versions 1. Prototype skipped `{processed:0, skipped:1}`; `event_store` has only the replay lifecycle row admitted `1767225600000` processed `1767225601000`; prototype visible count 0. Candidate predicate at effective now `1769817602000` hides `...0191`; stale unfloored clock `1769817599999` exposes it (negative control: floor external). **Fresh-header replay probe:** initial lifecycle wrote `obs_expired_replay` (`...0192`) admitted `1767225600000` processed `1767225601000` (ACK floor 1; prototype processed 1). Replay envelope `7b2732f3577dcf8e0587665e9c01174e` (new sentAt/header `1769817599000`, distinct from initial `8f434a1229783d166bab01659a7d2bf1`) delivered; real worker processed 1, writer append admitted `1769817599000` processed `1769817602000`, ACK floor 3; ClickHouse FINAL admitted `1769817599000` processed `1769817602000`, physical versions 2 with admitted min `1767225600000`/max `1769817599000`. Prototype skipped `{0,1}`, `event_store` unchanged, visible count 0; candidate predicate at floor exposes `...0192` (renewed anchor), identity-anchored driver helper returns `[]` (identity `first_ms=1767225600000` expired). |
| `mixed_old_new`       | Prototype batch admission preserved old `first_ms=1767225600000` and assigned new `first_ms=1769817599000`; both confirmed. Old initial lifecycle wrote admitted `1767225600000` processed `1767225601000` (ACK floor 1; prototype processed 1). Mixed envelope `8e1a2129cbf2461534da7fca7fca7162` delivered with header `1769817599000`; real worker returned `processed:2`, one writer batch of 2 rows, ACK floor 2. ClickHouse FINAL old `...019b` admitted `1769817599000` processed `1769817603000` (physical versions 2, admitted min `1767225600000`/max `1769817599000`); new `...019c` admitted `1769817599000` processed `1769817603000` (physical 1). Prototype `processor_apply` `{processed:1, skipped:1}`; `event_store` old admitted `1767225600000` processed `1767225601000`, new admitted `1769817599000` processed `1769817603000`; visible count 1. Candidate predicate at effective now `1769817603000` exposes both (`...019b`, `...019c`); identity-anchored driver helper exposes only `...019c`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `unexpired_duplicate` | First envelope `620c70b7c9d5c25353376b7494063340` (header `1769817590000`) processed 1, writer admitted `1769817590000` processed `1769817601000`, ACK floor 1; prototype processed 1 and stored admitted `1769817590000` processed `1769817601000`. Exact-envelope retry via real sink: stored 0/pending 0/ack-pending 0, delivered/ack floor 1/1 unchanged; real worker idle poll returned `{status:'idle'}` with no delivery/append; raw JetStream publish probe returned `{stream:'SPECTRO_ADMITTED', seq:1, duplicate:true}` and no extra stored message. New envelope `aa4c1358b2c1d4889e4f26ef3c56a1bd` (same event, header `1769817599000`) delivered/processed 1/ACK floor 2; ClickHouse FINAL 1 row admitted `1769817599000` processed `1769817602000` (physical versions 2: admitted min `1769817590000`/max `1769817599000`, processed min `1769817601000`/max `1769817602000`). Prototype processed 1 but `event_store` kept admitted `1769817590000` with processed `1769817602000`; identity `first_ms` stayed `1769817590000`; candidate/identity/prototype visible sets each `[...01a5]` (count 1).                                                                                                                                                                                                                                                                                                                                                                                    |
| `missing_identity`    | Control identity `...01b0` confirmed `first_ms=1769817590000`; AP open with no scope/project faults. Envelope `011f07bbf4ccde052f9f8c50d99e7084` (missing event `...01af`, header `1769817599000`) delivered/processed 1/ACK floor 1; ClickHouse FINAL 1 row admitted `1769817599000` processed `1769817601000`, physical 1. Prototype `processor_apply` returned `{status:'index_unavailable'}`; `event_store` empty; prototype visible count 0. Candidate predicate at effective now `1769817601000` with open driver scope gate exposes `...01af`; identity-anchored driver helper returns `[]` (identity absent); `...01af` absent from prototype `event_index`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

**Limits surfaced (not repaired here):** current production ingestion/processor
has no admission port, no per-event first-admission lookup, no logical-expiry
gate, and no pre-write skip. Expired single events and expired mixed-envelope
items are still written to ClickHouse and ACKed; a fresh envelope header renews
ClickHouse `admitted_at_ms` and can make an expired event pass the candidate
expiry predicate; a new envelope for an unexpired duplicate replaces
`admitted_at_ms`; missing-identity events are written and ACKed. Only separate
prototype functions and driver-only visibility helpers showed the proposed
skip/quarantine behavior; none is wired into production or the Product API.

### Observation isolation, outbound suppression, and cleanup

- Each of the four observation runs used its own fresh `--internal` network
  (`spectro-c3-668f5bd4-o-{expired-single,mixed-old-new,unexpired-duplicate,missing-identity}-internal`),
  fresh PostgreSQL/ClickHouse/NATS containers, and fresh named volumes. The
  orchestrator attested `Internal=true`, only the 3 store containers attached,
  zero published ports, no host bind mounts, no IPv4 default route, no
  non-loopback IPv6 interface, and only the scenario's own named volume mounts.
- Each observation driver container ran read-only with `--cap-drop ALL`,
  `no-new-privileges`, loopback-only `/etc/resolv.conf`
  (`nameserver 127.0.0.1`, `options timeout:1 attempts:1`), and read-only
  repository/fixture mounts. Driver probes recorded DNS lookup `EAI_AGAIN` and
  TCP `192.0.2.1:443` `ENETUNREACH` in every scenario; no alert worker or
  external provider was invoked (`alertWorkerInvoked:false`,
  `externalProviderCalls:0`), and no outbound capability exists in the driver.
- Cleanup removed only tracked labeled resources: **45 containers, 45 volumes,
  15 networks** (1 source + 10 restore + 4 observation networks; 3 store
  containers/volumes per case/scenario). Filtered leftover checks for
  `spectro.run=668f5bd4` returned no containers, volumes, or networks;
  pre-existing containers, volumes, networks, images, and OrbStack were not
  modified or stopped.

### Failed development run retained

| Phase                                            | Actual diagnostic                                                       | Cause and correction                                                                                                           | Cleanup check                                                                                                                                                                                   |
| ------------------------------------------------ | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run driver observation for unexpired_duplicate` | `observe unexpired_duplicate failed: 'expires' must be at least 1000ms` | Idle worker poll passed a 400 ms consumer expiry; the NATS client requires at least 1000 ms. Changed the idle poll to 1000 ms. | 42 containers, 42 volumes, 14 networks removed; leftovers `{containers:"", volumes:"", networks:""}`; 10 restore cases and 2 observations had passed before the failure (not passing evidence). |

### Verification commands (final revision)

- `./experiments/cross-store-recovery/run.sh` — **PASS**: 10 restore cases
  (819 assertions) + 4 observation scenarios (284 assertions); report
  `.local/cross-store-recovery-668f5bd4`.
- `pnpm lint` — **PASS** (`oxlint .`, no findings).
- `pnpm format:check` — **PASS** (`oxfmt --check .`, 560 files).
- `node --test tests/operations/cross-store-recovery-guards.test.mjs` — **PASS**
  (6 tests, including 2 new observation guard tests).
- `bash -c 'node --test $(ls tests/operations/*.test.mjs | grep -v pipeline-status.test.mjs)'`
  — **41 pass, 3 skipped, 0 fail**.
- `pnpm test:ops` — observed 3 pre-existing environment-dependent failures in
  `tests/operations/pipeline-status.test.mjs` (it expects live local default
  NATS/ClickHouse endpoints and is unrelated to this experiment; no such
  services were started or connected to). All cross-store recovery guard tests
  pass in that run.

### Observation limits and not-verified scope

- Not production enforcement, C0/C3 completion, or acceptance of ADR-067:
  production ingestion/processor/API still lack the admission port, per-event
  anchor resolution, logical-expiry predicate, and scope-recovery read gate.
  Prototype `processor_apply`/`visible_count`, driver candidate predicate,
  open-scope gate, and identity-anchored visibility helper are experiment-only
  controls and are not production protection.
- Observation scenarios cover one synthetic scope (AP), a two-event mixed
  envelope, single-event expired probes, one exact-envelope duplicate within
  the real 120-second JetStream duplicate window, and one missing-identity
  event. 100-item/maximum envelopes, arbitrary rebatch shapes, duplicate
  behaviour beyond the 120-second window, concurrency/multiple consumers,
  mid-consume crashes, `nak` retries after writer failure, max-deliver
  exhaustion, server clock skew, and real ingestion wiring are not exercised.
- Deterministic clocks are injected into the sink/processor; recording wrappers
  surround the real source and writer; non-FINAL ClickHouse version counts are
  observed snapshots subject to background merges; no physical TTL, deletion,
  merge lag, disk reclamation, backup/restore of observation state, symbolication
  (ADR-059), occurrence/issue-lifecycle/regression/alerting (ADR-062), alert
  outbound delivery, or independent failure-domain/RPO/RTO evidence is
  produced. All containers share the single OrbStack Docker host.

## Hardened final run (prior baseline 3b3c0e6)

The complete command exited **0** after 86.7 seconds:

```text
PASS - 10 offline synthetic cross-store cases passed; report: .local/cross-store-recovery-32aceb95
checkpoint manifest sha256: 2de391494431c1444d8ff36c59c88c91e7625556c9191a77c5ebe13bda779e05
ok - case complete: 189 assertions
ok - case manifest_mismatch_missing_ch_cut: 69 assertions
ok - case mismatched_cut_old_pg_new_ch_broker: 73 assertions
ok - case mismatched_cut_old_broker: 68 assertions
ok - case ch_anchor_mismatch: 71 assertions
ok - case incomplete_index_missing_identity: 70 assertions
ok - case broker_unknown_event: 69 assertions
ok - case broker_digest_conflict: 69 assertions
ok - case hold_state_tampered: 67 assertions
ok - case missing_old_key_version: 74 assertions
cleanup: 33 containers, 33 volumes, 11 networks removed; no self-created leftovers
```

Total visible assertions: 819. The ignored report directory
`.local/cross-store-recovery-32aceb95` retains `result.json`, `fixtures.json`,
`resources.json`, `checkpoint/` (synthetic early/final archives, DDL, manifest),
and `cases/` (driver evidence per stage/case). It contains synthetic data only.

Observed fixture hash (identical across passing runs):
`912fbe0ea1a8f3085fef8d633738c3b932000773e5e39d0d9bf00e7bc15126e5`.

Observed checkpoint artifacts:

| Artifact                          |  Bytes | SHA-256                                                            |
| --------------------------------- | -----: | ------------------------------------------------------------------ |
| `postgres.dump` (final)           | 188285 | `6ad5a4f61be40b99fe31bd8e5b3277573bd81aee18217d91190642526ef20e80` |
| `early-postgres.dump`             | 187040 | `1e35c1b379273ef3c1470a2a5890f984cf5fbc1939a45fb582de58a3889df513` |
| `events.native` (final)           |   2616 | `2a0e8a6ef9d7f1843a8198d3c38f10cd9e36b29d7085e15affd51718fedcba6e` |
| `early-events.native`             |   4138 | `eff880d5a4a8e4c8d43654d5d5862c73c18f1b3eb90400c5e1fee4c9f162e357` |
| `events-schema.sql` DDL (trimmed) |      — | `c81e49606680f8b954f67c40f0501a72e56f379bbefc9eb2e36246023defe987` |
| `jetstream.snapshot` (final)      |   2250 | `55fc11ef873fc18e11bc50f30684b60288d1b6bedf3148a3f500bfc55c61de5a` |
| `early-jetstream.snapshot`        |   1488 | `bfb193e03ea165a657c601e48d5763ad1c909d2050d77be9bd47b87671000c1b` |
| ClickHouse canonical alpha hash   |      — | `4cbe863b5a5510260de8cbbf5a66366a9d414e2e38df805867a0b04ee7598801` |
| ClickHouse canonical beta hash    |      — | `3642fa42921cd9d52e0b0292b67ba179d73d064278a32c5c640412cb9e9b1ca0` |
| ClickHouse canonical retired hash |      — | `260311a349a9cc20b6f65f23dafc9c1e68107c5eda964c14957207351616d02d` |

Store counts at the final cut:

- PostgreSQL: 11 control-plane migrations, 19 `quota` functions, 13 `quota`
  tables; AP 7 identities / 6 links / 6 cycles / 8 attempts / 3 event_store
  rows / 6 charged events; BP 2/2/2/2/2/2; RT 1/1/1/1/1/1 with 1 retired row.
- ClickHouse: 6 logical/FINAL rows and 6 physical rows (AP 3, BP 2, RT 1).
- JetStream final: 3 stored messages (sequences 6–8), 2 pending, 1 ack-pending,
  delivered sequence 6, ack floor 5. Message envelope IDs
  `d084b22ab9455653e29f4da315330a4d`, `4071886b407e88dc7e738c796c78e418`,
  `89fd63fe5383ad15763e50007600b768`.
- JetStream early: empty after four acknowledged deliveries (acked floor 4),
  used for the old-broker cut-mismatch case.
- Alerts: 2 queued (`dlv_c3_disabled_queued`, `dlv_c3_private_queued`), 1
  delivered (`dlv_c3_delivered_history`, attempts 3), 1 suppressed
  (`dlv_c3_suppressed_history`, `destination_disabled`).

Fixture hash and ClickHouse canonical hashes/schema hash remained stable across
passing runs. PostgreSQL scope digests/signatures, `pg_dump` hashes, JetStream
snapshot hashes, and the manifest hash vary across runs because prototype
attempt tokens use random UUIDs and rows/archives carry timestamps; assertions
and semantic invariants are reproducible, not fixed archive/manifest hashes.

## Complete-case observations (189 assertions)

- Manifest is explicitly recorded unsigned (`trust.signed: false`, no signature
  field). Independent policy/known-answer checks pass with both v1/v2 in the
  restore keyring; wrong/null keys and signed old policy below floor are
  rejected without state mutation; current policy restores revision 2, minimum 2,
  floor `1769817600000`.
- Anchors verified across PostgreSQL, prototype projection, and ClickHouse:
  `ap_old_v1` `1767225600000`, `ap_legacy` `0`, `ap_new_existing_v2`
  `1769817590000`, `ap_new_pending_v2` `1769817595000`,
  `ap_hold_publishing` `1769817570000`, `ap_hold_uncertain_broker`
  `1769817530000`, `ap_hold_uncertain_absent` `1769817560000`, `bp_old_v2`
  `1767225600000`, `bp_new_v2` `1769817590000`, `rt_event_v2`
  `1769817590000`.
- Restored broker matched the checkpoint before replay: 3 messages, 2 pending,
  1 ack-pending, delivered 6, ack floor 5, identical message hashes.
- Restored consumer drain (real `JetStreamAdmissionSource`, prototype
  `processor_apply`, real `EventProcessor` + `ClickHouseProcessedEventWriter`):

  | Envelope                          | Header admitted time | Preserved anchor | Prototype result       | ClickHouse `processed_at_ms` |
  | --------------------------------- | -------------------: | ---------------: | ---------------------- | ---------------------------: |
  | `ap_old_replay` (expired replay)  |        1769817599000 |    1767225600000 | processed 0, skipped 1 |                1769817601000 |
  | `ap_new_pending_v2` (new control) |        1769817595000 |    1769817595000 | processed 1, skipped 0 |                1769817602000 |
  | `ap_hold_uncertain_broker`        |        1769817530000 |    1769817530000 | processed 1, skipped 0 |                1769817603000 |

  After drain: stream stored/pending/ack-pending = 0/0/0, ack floor 8; old
  replay ClickHouse `admitted_at_ms` remained `1767225600000`; prototype
  `event_store` for old replay kept its original admission and processed time;
  alpha store rows = 5; alpha usage remained 6 charged events.

- **Pre-write-skip negative control observed:** the expired replay row's
  ClickHouse `processed_at_ms` changed from `1767225601000` to `1769817601000`
  with `admitted_at_ms` unchanged `1767225600000`. Prototype skipped its own
  projection, but the real processor wrote a new expired version; visibility
  hiding therefore relies on the candidate read predicate + recovery floor, not
  on production pre-write skip.
- Hold states remained after restore and replay: publishing hold `publishing`
  with lease `1769817630000` and token; broker hold `uncertain`/sticky/fence 2
  with lease `1769817592000`; absent hold `uncertain`/sticky/fence 2 with no
  lease/token; attempts and identity states matched; reconciliation without
  positive evidence was rejected for all three holds before replay; hold cycles
  stayed uncertain after replay processing.
- Visibility at floor `1769817600000` (and stale modeled clock `1769817599999`
  still using the floor):
  - alpha visible before replay: `...0067` (`ap_new_existing_v2`) only;
  - beta visible: `...00ca` (`bp_new_v2`) only;
  - retired scope visible count 0 and raw ClickHouse retention query returns
    `...012d` (`rt_event_v2`) — **negative control** showing retirement relies
    on external scope gate;
  - raw ClickHouse retention query at stale unfloored time `1769817599999`
    returns `...0065` (`ap_old_v1` expired), `...0066` (`ap_legacy` expired),
    `...0067` — **negative control** showing the recovery floor is external;
  - after replay: alpha visible = `...0067`, `...0068`, `...006a`; beta
    unchanged; retired 0; matches prototype `visible_count` 3/1/0.
- Retired scope denied real admission and processing with `scope_retired`.
- Outbound suppression in complete case: worker result `{claimed: 1, delivered:
0, retrying: 0, failed: 1, evaluated: 0, evaluationErrors: 0}`, gateway
  destinations `["https://10.20.30.40/hook"]`, resolver 0, transport 0; disabled
  queued → `suppressed` / `destination_disabled`; private queued → `failed` /
  `private_address`; historical delivered/suppressed unchanged; operator
  rollback switch disables external delivery.
- Network probes inside driver: DNS `EAI_AGAIN` against loopback-only
  resolv.conf; TCP to `192.0.2.1:443` `ENETUNREACH`.

## Inconsistent / alternate-cut controls

| Case                                  | Global faults                       | Scope status (AP / BP / RT)         | Key diagnostics and notes                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------- | ----------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest_mismatch_missing_ch_cut`    | `artifact_hash_mismatch:clickhouse` | quarantined / quarantined / retired | Final PG+broker + early CH; AP `ch_store_missing`, `manifest_ch_anchor_mismatch`, `manifest_ch_mismatch`; global gate closes BP                                                                                                                                                                                                                                           |
| `mismatched_cut_old_pg_new_ch_broker` | `artifact_hash_mismatch:postgres`   | quarantined / quarantined / retired | Early PG + final CH+broker; AP `manifest_pg_mismatch`, `ch_event_without_identity`, `ch_store_extra`, `broker_event_without_identity` for new pending and uncertain broker events                                                                                                                                                                                         |
| `mismatched_cut_old_broker`           | `artifact_hash_mismatch:jetstream`  | quarantined / quarantined / retired | Final PG+CH + early empty broker; AP `manifest_broker_messages_mismatch`; restored broker 0 messages                                                                                                                                                                                                                                                                      |
| `ch_anchor_mismatch`                  | none                                | quarantined / open / retired        | AP `ch_anchor_mismatch`, `manifest_ch_anchor_mismatch`, `manifest_ch_mismatch`, `store_ch_anchor_mismatch`                                                                                                                                                                                                                                                                |
| `incomplete_index_missing_identity`   | none                                | quarantined / open / retired        | AP `pg_scope_fault:store_without_identity`, `pg_scope_fault:cycle_link_count_mismatch`, `ch_event_without_identity`, `broker_event_without_identity`, `manifest_pg_mismatch`                                                                                                                                                                                              |
| `broker_unknown_event`                | none                                | quarantined / open / retired        | AP `broker_event_without_identity`, `manifest_broker_messages_mismatch`                                                                                                                                                                                                                                                                                                   |
| `broker_digest_conflict`              | none                                | quarantined / open / retired        | AP `broker_digest_conflict`, `manifest_broker_messages_mismatch`                                                                                                                                                                                                                                                                                                          |
| `hold_state_tampered`                 | none                                | quarantined / open / retired        | AP `manifest_pg_mismatch` with structural integrity faults empty                                                                                                                                                                                                                                                                                                          |
| `missing_old_key_version`             | none                                | quarantined / open / retired        | Restore keyring `[2]` only, no v1 material; known-answer v1 with NULL/wrong/latest-key fallback all false; AP `scopeKeyFaults = [broker_key_unavailable:1, key_version_unavailable:1]`; prototype `open_restored_scope` initial status `quarantined` with content faults empty and manifest matching; driver key safety guard not triggered; BP v2-only opens; RT retired |

In every case, closed scopes returned `recovery_closed` for admission and
processing and prototype `visible_count` 0; clean BP (when applicable) stayed
open with one visible event; retired RT stayed closed. PostgreSQL scope
signatures, ClickHouse canonical/physical content, broker message hashes/state,
and alert rows were unchanged by denial probes.

Additional negative controls in every inconsistent case:

- Raw ClickHouse retention query returns unexpired rows for closed scopes:
  all three scopes' raw results were non-empty in the two alternate-cut cases
  and the closed AP (plus closed RT) had raw unexpired rows in the other cases;
  the driver-level scope gate returned empty and prototype `visible_count` 0.
- The real alert worker ran in every inconsistent case: result `{claimed: 1,
delivered: 0, retrying: 0, failed: 1}` with same suppression/private-address
  outcomes, and `claimed: 1` while AP was closed is asserted as the negative
  control showing no quota scope-aware outbound closure exists in the worker.

## Independent QA follow-up

| QA finding (previous revision `751cc43`, 8 cases / 508 assertions)                                                                    | Resolution in this revision                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `missing_old_key_version` only passed `availableVersions=[2]`; driver in-memory v1 key was still used in preflight                    | Restore keyring is per case via `C3_AVAILABLE_KEY_VERSIONS`; missing-key case provisions only v2 and never uses v1 material for known-answer or broker digest checks. Assertions verify v1 absent, NULL/wrong/latest-key fallback failures, `key_version_unavailable:1`, `broker_key_unavailable:1`, and prototype key-dependency quarantine. Public dummy keys remain in synthetic fixture input only for digest generation (documented). |
| `ap_old_replay` still called real processor after prototype skipped and wrote ClickHouse, so production pre-write skip was not proven | Kept the real processor write path and added an explicit negative-control assertion/evidence (`oldReplayRewrite`) that `processed_at_ms` changes while anchor is preserved; README/RESULTS state production pre-write skip and per-event admission resolution are not implemented/verified.                                                                                                                                                |
| Closed-scope ClickHouse read gate was driver-only; abnormal cases did not run alert worker                                            | Added raw ClickHouse retention negative controls for closed/retired scopes and stale unfloored clock; every inconsistent case runs the real alert worker and asserts the no-scope-aware-closure negative control; docs state the read gate is driver/prototype-only and production API lacks expiry/scope gates.                                                                                                                           |
| Only one genuine differing-cut pair; broker uses single-event envelopes; external manifest unsigned                                   | Added two more genuine cut-mismatch cases (3 pairwise combinations from early/final quiesced cut points), added manifest `trust.signed: false` + no signature assertion, and explicitly listed mixed-envelope rebatch, unsigned-manifest trust, and ADR-059/062 gaps.                                                                                                                                                                      |

## Isolation attestation

Each of the 11 fresh networks was `Internal=true` with only the 3 store
containers of that run attached; every store container had empty
`PortBindings`, `PublishAllPorts=false`, only its fresh named data volume
mounted (for example `/var/lib/postgresql`, `/var/lib/clickhouse`, `/data`), no
IPv4 default route (only the synthetic `10.251.x.0/24` route), no non-loopback
IPv6 interface, and no published ports. The driver ran read-only,
capability-dropped, `no-new-privileges`, on the internal network with only
read-only synthetic mounts and the loopback-only resolv.conf.

All 33 containers, 33 volumes, and 11 networks created by the final run were
removed; label-filtered checks for `spectro.run=32aceb95` returned no leftover
containers, volumes, or networks. Pre-existing Docker containers, volumes,
networks, images, and OrbStack were not modified or stopped.

## Failed development runs retained

None of these failures counts as passing evidence; every failed run removed only
its own labeled resources (verified no leftover labels):

| Phase                                                            | Actual diagnostic                                                                | Cause and correction                                                                                                                                                       |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source fixture early phase`                                     | `Table spectro.events_v1 does not exist`                                         | Source ClickHouse needed repository `001_events_v1.sql` DDL after readiness; added DDL application before fixture setup                                                    |
| `apply synthetic database schemas` / `restore ClickHouse schema` | `Connection refused (localhost:9000)`                                            | ClickHouse entrypoint runs a temporary init server bound to `127.0.0.1` before the real server; readiness raced the restart. Readiness now probes the container network IP |
| `source fixture final phase`                                     | `column "fault" does not exist`                                                  | `scope_integrity_faults`/`project_integrity_faults` return unnamed `SETOF text`; aliased as `fault`                                                                        |
| `restore manifest_mismatch_missing_ch_cut`                       | assertion expected `ch_store_missing:ap_new_existing_v2`, actual used event UUID | Expectation corrected to synthetic UUID (diagnostic already correct)                                                                                                       |

The hardened pass itself had no failed execution; two lint findings (unused
`alertsBefore`, unnecessary spread fallback) were fixed before the final run.

### Limits (baseline 3b3c0e6)

This is implementation self-verification in a disposable offline fixture, not
independent review, reproduction, C0/C3 completion, or production acceptance.
The quota ledger is the existing PostgreSQL-only prototype, not production
schema; production ingestion, processor, and API do not implement the proposed
quota/retention integration, and the API has no logical-expiry predicate or
scope-recovery read gate. `EventProcessor` has no pre-write expiry/admission
gate and was not run with symbolication (ADR-059) or issue occurrence/regression
observation (ADR-062); alert worker checks cover synthetic `deliverPending` and
empty threshold evaluation only, with no quota scope-aware outbound closure and
no real Slack/webhook/SMTP providers. All containers share one OrbStack Docker
host; this is not an independent host or failure domain, and no RPO/RTO is
measured. Physical deletion, TTL/merge lag, disk reclamation, mixed old+new
multi-event rebatch through the real broker/processor, managed KMS/key custody,
signed manifest/coverage proof, arbitrary cut skew and mid-transaction/crash
cuts, and capacity/performance are not tested. Manifest/archive hashes are
synthetic and unsigned; the restore-side digest keyring is supplied externally
per case, while public dummy keys remain in synthetic fixture input for digest
generation.
