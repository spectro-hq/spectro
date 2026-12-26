# Observed verification record

- Date: 2026-12-26
- Repository baseline: `3b3c0e6a4e723a72a1937e06c323e2b3b328fbb1`
  (`t3/offline-recovery-validation`)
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
- Fixture: synthetic protocol-valid custom events and public deterministic dummy
  digest/policy/alert keys only. No customer data, production/staging
  connections, external network, online shadow, deployment, physical deletion,
  or registration.

## Final run

The complete command exited **0** after 70.5 seconds:

```text
PASS - 8 offline synthetic cross-store cases passed; report: .local/cross-store-recovery-a720ae34
checkpoint manifest sha256: ee71bbc55b265fdd4515ad24f2ab04bf675be61b471aa42be2857a139a38c973
ok - case complete: 175 assertions
ok - case manifest_mismatch_missing_ch_cut: 47 assertions
ok - case ch_anchor_mismatch: 50 assertions
ok - case incomplete_index_missing_identity: 49 assertions
ok - case broker_unknown_event: 48 assertions
ok - case broker_digest_conflict: 48 assertions
ok - case hold_state_tampered: 46 assertions
ok - case missing_old_key_version: 45 assertions
cleanup: 27 containers, 27 volumes, 9 networks removed; no self-created leftovers
```

The ignored report directory `.local/cross-store-recovery-a720ae34` retains
`result.json`, `fixtures.json`, `resources.json`, `checkpoint/` (synthetic
`postgres.dump`, `early-events.native`, `events.native`, `events-schema.sql`,
`jetstream.snapshot`, `manifest.json`), and `cases/` (driver evidence per
stage/case). The report directory is owner-only and contains synthetic data
only.

Observed fixture hash (identical across independent runs):
`912fbe0ea1a8f3085fef8d633738c3b932000773e5e39d0d9bf00e7bc15126e5`.

Observed checkpoint artifacts:

| Artifact                          |  Bytes | SHA-256                                                            |
| --------------------------------- | -----: | ------------------------------------------------------------------ |
| `postgres.dump`                   | 188279 | `0045e82e27da01bbc1b9c323f23d52b78a49841358975d9a61b7dc601599cf05` |
| `early-events.native`             |   4138 | `eff880d5a4a8e4c8d43654d5d5862c73c18f1b3eb90400c5e1fee4c9f162e357` |
| `events.native`                   |   2616 | `2a0e8a6ef9d7f1843a8198d3c38f10cd9e36b29d7085e15affd51718fedcba6e` |
| `events-schema.sql` DDL (trimmed) |      — | `c81e49606680f8b954f67c40f0501a72e56f379bbefc9eb2e36246023defe987` |
| `jetstream.snapshot`              |   2260 | `40eb230f727b81166865a788805de00d15336968c4f2199560b16fe4e2173034` |
| ClickHouse canonical alpha hash   |      — | `4cbe863b5a5510260de8cbbf5a66366a9d414e2e38df805867a0b04ee7598801` |
| ClickHouse canonical beta hash    |      — | `3642fa42921cd9d52e0b0292b67ba179d73d064278a32c5c640412cb9e9b1ca0` |
| ClickHouse canonical retired hash |      — | `260311a349a9cc20b6f65f23dafc9c1e68107c5eda964c14957207351616d02d` |

Store counts at the cut:

- PostgreSQL: 11 control-plane migrations, 19 `quota` functions, 13 `quota`
  tables; AP 7 identities / 6 links / 6 cycles / 8 attempts / 3 event_store
  rows / 6 charged events; BP 2/2/2/2/2/2; RT 1/1/1/1/1/1 with 1 retired row.
- ClickHouse: 6 logical/FINAL rows and 6 physical rows (AP 3, BP 2, RT 1).
- JetStream: 3 stored messages (sequences 6–8), 2 pending, 1 ack-pending,
  delivered sequence 6, ack floor 5. Message envelope IDs
  `d084b22ab9455653e29f4da315330a4d`, `4071886b407e88dc7e738c796c78e418`,
  `89fd63fe5383ad15763e50007600b768`.
- Alerts: 2 queued (`dlv_c3_disabled_queued`, `dlv_c3_private_queued`), 1
  delivered (`dlv_c3_delivered_history`, attempts 3), 1 suppressed
  (`dlv_c3_suppressed_history`, `destination_disabled`).

ClickHouse canonical hashes and fixture hash were identical across all three
passing runs (`e5d7d067`, `3dda08c9`, final `a720ae34`).
PostgreSQL scope digests/signatures, `pg_dump` hash, and manifest hash change
between runs because prototype attempt tokens use random UUIDs and control-plane
rows/archive headers carry timestamps; assertions and semantic invariants are
reproducible, but fixed cross-run archive/manifest hashes are not claimed.

## Complete-case observations

- Restored schema DDL hash, stored column set, and store versions match the
  checkpoint; known answers v1/v2 pass, wrong/missing v1 fails, signed old
  policy revision 1 is rejected with `stale_policy` without state mutation,
  tampered current policy fails `policy_authentication_failed`, and the current
  policy restores revision 2, minimum trusted revision 2, floor
  `1769817600000`.
- Anchors verified: `ap_old_v1` `1767225600000`, `ap_legacy` `0`,
  `ap_new_existing_v2` `1769817590000`, `bp_old_v2` `1767225600000`,
  `bp_new_v2` `1769817590000`, `rt_event_v2` `1769817590000`; PostgreSQL
  identities, prototype projection, and ClickHouse `admitted_at_ms` agree.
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
  replay ClickHouse `admitted_at_ms` remained `1767225600000` (not renewed);
  prototype `event_store` for old replay kept its original admission and
  processed time; alpha store rows = 5; alpha usage remained 6 charged events.

- Hold states remained after restore and replay: publishing hold `publishing`
  with lease `1769817630000` and token; broker hold `uncertain`/sticky/fence 2
  with lease `1769817592000`; absent hold `uncertain`/sticky/fence 2 with no
  lease/token; attempts and identity states matched the fixture; reconciliation
  without positive evidence was rejected for all three holds (before replay) and
  hold cycles stayed uncertain after replay processing.
- Visibility at floor `1769817600000` (and with modeled stale clock
  `1769817599999`, which still uses the floor):
  - alpha visible ClickHouse event IDs before replay:
    `019c0000-0000-7000-8000-000000000067` (`ap_new_existing_v2`) only;
    expired `ap_old_v1` and legacy zero hidden while remaining physically
    present;
  - beta visible: `019c0000-0000-7000-8000-0000000000ca` (`bp_new_v2`) only;
  - retired scope visible count 0 despite its physical ClickHouse row;
  - after replay: alpha visible =
    `...0067` (`ap_new_existing_v2`), `...0068` (`ap_new_pending_v2`),
    `...006a` (`ap_hold_uncertain_broker`); beta unchanged; retired 0; matches
    prototype `visible_count` values 3/1/0.
- Retired scope denied real admission with `scope_retired` and processing with
  `scope_retired`.
- Outbound suppression observed with the real alert worker/gateway:
  worker result `{claimed: 1, delivered: 0, retrying: 0, failed: 1, evaluated:
0, evaluationErrors: 0}`, gateway destinations
  `["https://10.20.30.40/hook"]`, resolver calls 0, transport calls 0. Final
  delivery states: disabled queued → `suppressed` / `destination_disabled` /
  attempts 0; private queued → `failed` / `private_address` / attempts 1;
  historical delivered and suppressed rows unchanged. Operator
  `SPECTRO_ALERT_DELIVERY_MODE=disabled` resolved to
  `{enabled: true, projectionEnabled: true, deliveryEnabled: false}`.
- Network probes inside the driver: DNS lookup `EAI_AGAIN` against loopback-only
  resolv.conf; TCP to `192.0.2.1:443` returned `ENETUNREACH`.

## Inconsistent checkpoint controls

| Case                                | Global faults                       | Scope status (AP / BP / RT)         | Key diagnostics                                                                                                                                                              |
| ----------------------------------- | ----------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest_mismatch_missing_ch_cut`  | `artifact_hash_mismatch:clickhouse` | quarantined / quarantined / retired | AP `ch_store_missing`, `manifest_ch_anchor_mismatch`, `manifest_ch_mismatch`; global gate closes BP                                                                          |
| `ch_anchor_mismatch`                | none                                | quarantined / open / retired        | AP `ch_anchor_mismatch`, `manifest_ch_anchor_mismatch`, `manifest_ch_mismatch`, `store_ch_anchor_mismatch`                                                                   |
| `incomplete_index_missing_identity` | none                                | quarantined / open / retired        | AP `pg_scope_fault:store_without_identity`, `pg_scope_fault:cycle_link_count_mismatch`, `ch_event_without_identity`, `broker_event_without_identity`, `manifest_pg_mismatch` |
| `broker_unknown_event`              | none                                | quarantined / open / retired        | AP `broker_event_without_identity`, `manifest_broker_messages_mismatch`                                                                                                      |
| `broker_digest_conflict`            | none                                | quarantined / open / retired        | AP `broker_digest_conflict`, `manifest_broker_messages_mismatch`                                                                                                             |
| `hold_state_tampered`               | none                                | quarantined / open / retired        | AP `manifest_pg_mismatch` with structural integrity faults empty                                                                                                             |
| `missing_old_key_version`           | none                                | quarantined / open / retired        | AP key dependency on v1 fails `open_restored_scope`; BP v2-only opens                                                                                                        |

In every case, closed scopes returned `recovery_closed` for admission and
processing, `visible_count` 0, and empty ClickHouse gate results; clean BP (when
applicable) stayed open with one visible event; retired RT stayed closed.
PostgreSQL scope signatures, ClickHouse canonical/physical content, broker
message hashes/state, and alert rows were unchanged by denial probes.

## Isolation attestation

Each of the 9 fresh networks was `Internal=true` with only the 3 store
containers of that run attached; every store container had empty
`PortBindings`, `PublishAllPorts=false`, only its fresh named data volume
mounted (for example `/var/lib/postgresql`, `/var/lib/clickhouse`, `/data`), no
IPv4 default route (only the synthetic `10.251.x.0/24` route), no non-loopback
IPv6 interface, and no published ports. The driver ran read-only,
capability-dropped, `no-new-privileges`, on the internal network with only
read-only synthetic mounts and the loopback-only resolv.conf.

All 27 containers, 27 volumes, and 9 networks created by the final run were
removed; label-filtered checks for `spectro.run=a720ae34` returned no leftover
containers, volumes, or networks. The pre-existing Docker containers, volumes,
networks, images, and OrbStack process were not modified or stopped.

## Failed development runs retained

None of these failures was counted as passing evidence; every failed run
removed only its own labeled resources (verified no leftover labels):

| Phase                                                            | Actual diagnostic                                                                | Cause and correction                                                                                                                                                                                       |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source fixture early phase`                                     | `Table spectro.events_v1 does not exist`                                         | Source ClickHouse needed the repository `001_events_v1.sql` DDL applied after readiness; added DDL application before fixture setup                                                                        |
| `apply synthetic database schemas` / `restore ClickHouse schema` | `Connection refused (localhost:9000)`                                            | ClickHouse entrypoint runs a temporary init server bound to `127.0.0.1` before starting the real server; readiness probed localhost and raced the restart. Readiness now probes the container's network IP |
| `source fixture final phase`                                     | `column "fault" does not exist`                                                  | `scope_integrity_faults`/`project_integrity_faults` return an unnamed `SETOF text`; aliased as `fault`                                                                                                     |
| `restore manifest_mismatch_missing_ch_cut`                       | assertion expected `ch_store_missing:ap_new_existing_v2`, actual used event UUID | Test expectation corrected to use the synthetic UUID (diagnostic itself was already correct)                                                                                                               |

## Limits

This is implementation self-verification in a disposable offline fixture, not
independent review, reproduction, C0/C3 completion, or production acceptance.
The quota ledger is the existing PostgreSQL-only prototype, not production
schema; production ingestion, processor, and API do not implement the proposed
quota/retention integration, and the API has no logical-expiry predicate. All
containers share one OrbStack Docker host; this is not an independent host or
failure domain, and no RPO/RTO is measured. Physical deletion, TTL/merge lag,
disk reclamation, external providers/SMTP/Slack delivery, full
issue-regression/occurrence alert replay, managed key custody, signed
manifest/historical coverage proof, and capacity/performance are not tested.
Seven inconsistent cases inject controlled corruption into freshly restored
disposable stores; only `manifest_mismatch_missing_ch_cut` pairs artifacts from
different cut times. Manifest/archive hashes are synthetic and unsigned.
