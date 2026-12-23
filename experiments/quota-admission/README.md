# Disposable quota-admission prototype

This directory is an **isolated, non-deployed experiment** for issue #22. It was introduced at baseline `b1d2a072187434147a5351fb068ba4c4b6cce5b1` and hardened at `8124e79852e5aaf6816553cb62de9adb0cb8efe6` after blocking fail-open reproductions. ADR-067 remains **Proposed**. Nothing here is connected to ingestion, the processor, product API, SDK, workspace configuration, migrations, CI, or a persistent service.

The prototype evaluates the recommended text `(project, environment)` scope and explicit event-to-cycle links. Monthly 100,000-event/250 MiB inputs, candidate-A burst values, and the 30-day interval are synthetic evaluation fixtures only. Candidate rejection results are not production quota enforcement.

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

`generate-fixtures.mjs` uses the repository's `validateEvent`, `validateEnvelope`, and serialized byte limits. It emits 31 protocol-valid synthetic envelopes, including two exact 100-item/1 MiB envelopes. It also checks that 101 items fail schema validation and that a schema-valid envelope one byte too large remains subject to the independent byte bound.

Submission identity uses a versioned, length-prefixed binary encoding and 16-byte ordered UUIDs. Event and batch content digests use versioned HMAC-SHA256 test vectors. The small RFC 8785 canonicalizer supports the fixture subset: JSON objects, arrays, strings, booleans, null, and safe integers. It is not a general-purpose numeric JCS library. Envelope byte accounting uses the same deterministic canonical convention; this does not change the Event Protocol or existing ingestion serializer.

All digest and policy keys are public deterministic dummy strings for test vectors. **No real KMS, key custody, credentials, or managed broker is used.** The broker is represented only by explicit ACK, refusal, timeout, and reconciliation outcomes. The event store and read projection also live in PostgreSQL solely to make the internal database boundary executable; this is not ClickHouse evidence.

The synthetic clock is an explicit SQL argument so UTC boundaries and retries are deterministic. It stands in for a future trusted database clock; it is not production time handling.

## Implemented model

- `schema.sql`: text-scoped write keys, project policies, monthly usage, four token buckets per key/project, submissions, reservation cycles, attempts, normalized event identities, explicit event-to-cycle links, synthetic event storage, recovery state, and scope barriers.
- `admission.sql`: one-transaction reservation and event reconciliation; deterministic UUID-order identity writes; monthly and burst checks; single active lease; monotonic fences and opaque tokens; strictly validated fenced completion; monotonic confirmed/released terminals; immutable final callbacks; sticky uncertainty; definitive release; current-month recharge; and keyed digest-version preservation.
- `recovery.sql`: strict version-specific known-answer checks, authenticated and structurally validated recovery policy with an independent revision floor, scoped reopen/quarantine/retirement using both submission and identity key dependencies, processor index verification, logical expiry projection, legacy-zero fallback, tombstones, and deterministic recovery manifests.
- `fixtures.sql`, `seed.sql`, and `test_*.sql`: external synthetic inputs, isolated role setup, positive tests, and negative controls. Fixture/policy tables are excluded from `pg_dump` and reloaded from external input after restore.

A definitive release marks links `released`; it does not delete their evidence. Scope erasure is simulated only by retirement and read/write/process/delivery closure. There are no `DELETE`, `TRUNCATE`, physical TTL, or real erasure statements.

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

## Limits and open decisions

- Independent review was interrupted by quota limits and **has not approved** the initial prototype or these fixes. This run is implementation self-verification, not reviewer acceptance.
- This is a correctness prototype, not C0 completion, a capacity benchmark, an independent reproduction, or a production readiness claim. No p50/p95/p99, representative workload, WAL/replication, or host-capacity evidence is produced.
- Only candidate A is encoded. No production burst, monthly entitlement, retention interval, deletion, online shadow, enforcement, or self-serve registration is selected.
- No real JetStream delivery window, ClickHouse merge/TTL, SDK retry/CORS behavior, usage API, Console, OIDC, outbound notifications, cross-store snapshot, RPO/RTO, or deployment is tested.
- The dummy key map and policy authenticator share this test process. They do not prove independent failure domains, provider IAM, dual control, key rotation operations, or legally sufficient erasure.
- The recovery manifest is an independent test vector, not authenticated historical coverage. The prototype cannot prove every broker, client outbox, artifact, and backup replay source is known or purged.
- Permanent identity cost, digest privacy, custody ownership, privacy/erasure policy, least-privilege production roles, and historical coverage remain owner/reviewer decisions. PR2 and every activation gate remain blocked under the Proposed ADR.
