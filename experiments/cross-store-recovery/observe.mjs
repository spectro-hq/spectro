// Disposable offline observational driver for the real JetStream consumer and
// real EventProcessor. Runs inside a read-only Node container on a Docker
// --internal network and talks only to fresh synthetic PostgreSQL, ClickHouse,
// and NATS stores. It observes real writes, acknowledgements, anchors, and
// visibility; it does not change production code, schema, or runtime behavior.
/* eslint-disable no-await-in-loop -- ordered publish/consume observation steps are intentional. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { stableStringify } from './lib.mjs';

const REPO = '/repo';
const pipeline = await import(`${REPO}/packages/pipeline/dist/index.js`);
const processor = await import(`${REPO}/services/processor/dist/index.js`);

const natsRequire = createRequire(`${REPO}/packages/pipeline/package.json`);
const { connect, headers } = await import(natsRequire.resolve('@nats-io/transport-node'));
const { jetstream, jetstreamManager } = await import(natsRequire.resolve('@nats-io/jetstream'));

const processorRequire = createRequire(`${REPO}/services/processor/package.json`);
const postgres = (await import(processorRequire.resolve('postgres'))).default;
const { createClient } = await import(processorRequire.resolve('@clickhouse/client'));

const env = process.env;
const fixtures = JSON.parse(readFileSync(env.C3_FIXTURE_FILE ?? '/input/fixtures.json', 'utf8'));
const C = fixtures.constants;
const scope = fixtures.observations.scope;
const obsEvents = fixtures.observations.events;
const obsSchedule = fixtures.observations.schedule;
const PROJECT = scope.project;
const ENVIRONMENT = scope.environment;
const POLICY_VERSIONS = [1, 2];

const assertions = [];
const evidence = {};

function check(label, expected, actual) {
  if (stableStringify(expected) !== stableStringify(actual)) {
    throw new Error(
      `assertion "${label}" failed: expected ${stableStringify(expected)}, got ${stableStringify(actual)}`,
    );
  }
  assertions.push(`ok - ${label}`);
}

function checkTrue(label, value) {
  check(label, true, Boolean(value));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeIntArray(value) {
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value === 'string') {
    return value.replaceAll('{', '').replaceAll('}', '').split(',').filter(Boolean).map(Number);
  }
  return [];
}

function createStores() {
  const pg = postgres(env.C3_PG_URL, { max: 4, onnotice: () => {} });
  const ch = createClient({
    url: env.C3_CH_URL,
    username: env.C3_CH_USER,
    password: env.C3_CH_PASSWORD,
    database: 'spectro',
  });
  return { pg, ch };
}

async function connectNats() {
  return connect({
    servers: env.C3_NATS_URL,
    name: 'spectro-c3-offline-observer',
    reconnect: false,
    timeout: 5_000,
  });
}

// ------------------------------ SQL helpers ------------------------------

async function seedQuota(pg) {
  await pg`
    INSERT INTO quota.retention_state (singleton, legacy_cutover_ms, recovery_floor_ms)
    VALUES (true, ${C.legacyCutoverMs}::bigint, 0::bigint)`;
  await pg`SELECT quota.add_policy(${PROJECT}, 100000, 262144000, 1)`;
  await pg`SELECT quota.add_key(${scope.keyId}, ${PROJECT}, ${ENVIRONMENT})`;
  await pg`
    UPDATE quota.scope_recovery SET is_open = true
    WHERE project = ${PROJECT} AND environment = ${ENVIRONMENT}`;
}

async function admitFixtureRow(pg, fixture, events, admissionAtMs, leaseMs = 60_000) {
  const [row] = await pg`
    SELECT c3.admit_fixture(
      ${scope.keyId}, ${PROJECT}, ${ENVIRONMENT}, ${fixture.submissionId},
      ${pg.json(fixture.batchDigests)}, ${pg.json(events)},
      ${fixture.canonicalBytes}::bigint, ${new Date(admissionAtMs)}::timestamptz,
      ${leaseMs}::integer, 0::integer
    ) AS result`;
  return row.result;
}

async function finishAttempt(pg, admitted, outcome, nowMs) {
  const [row] = await pg`
    SELECT quota.finish_attempt(
      ${Number(admitted.cycle)}::bigint, ${Number(admitted.fence)}::bigint,
      ${admitted.token}, ${outcome}, ${new Date(nowMs)}::timestamptz
    ) AS result`;
  return row.result;
}

async function admitConfirmSingle(pg, name, fixture, admissionAtMs, confirmAtMs) {
  const events = [{ id: fixture.eventId, digests: fixture.eventDigests }];
  const admitted = await admitFixtureRow(pg, fixture, events, admissionAtMs);
  check(`${name} admitted as owner`, 'owner', admitted.status);
  check(`${name} candidate matches admission time`, admissionAtMs, admitted.candidate_ms);
  const confirmed = await finishAttempt(pg, admitted, 'ack', confirmAtMs);
  check(`${name} confirmed`, 'confirmed', confirmed.status);
  return admitted;
}

async function admitConfirmBatch(
  pg,
  name,
  envelopeFixture,
  eventFixtures,
  admissionAtMs,
  confirmAtMs,
) {
  const events = eventFixtures.map((fixture) => ({
    id: fixture.eventId,
    digests: fixture.eventDigests,
  }));
  const admitted = await admitFixtureRow(pg, envelopeFixture, events, admissionAtMs);
  check(`${name} admitted as owner`, 'owner', admitted.status);
  check(`${name} candidate matches admission time`, admissionAtMs, admitted.candidate_ms);
  const confirmed = await finishAttempt(pg, admitted, 'ack', confirmAtMs);
  check(`${name} confirmed`, 'confirmed', confirmed.status);
  return admitted;
}

function eventInput(fixture) {
  return { id: fixture.eventId, digests: fixture.eventDigests, event: fixture.event };
}

async function processorApplySafe(pg, events, nowMs) {
  const [row] = await pg`
    SELECT c3.processor_safe(
      ${PROJECT}, ${ENVIRONMENT}, ${pg.json(events)}, ${nowMs}::bigint
    ) AS result`;
  return row.result;
}

async function processorApplySingle(pg, fixture, nowMs) {
  return processorApplySafe(pg, [eventInput(fixture)], nowMs);
}

async function openRestoredScope(pg, versions, manifestMatches, digest) {
  const [row] = await pg`
    SELECT c3.open_restored_scope(
      ${PROJECT}, ${ENVIRONMENT}, ${pg.json(versions)},
      ${manifestMatches}::boolean, ${digest}
    ) AS status`;
  return row.status;
}

async function visibleCount(pg, nowMs) {
  const [row] = await pg`
    SELECT c3.visible_count(${PROJECT}, ${ENVIRONMENT}, ${nowMs}::bigint) AS count`;
  return Number(row.count);
}

async function pgIdentities(pg) {
  const rows = await pg`
    SELECT event_id::text AS event_id, digest, digest_key_version, epoch, first_ms,
      state, tombstone, tombstone_ms
    FROM quota.event_index
    WHERE project = ${PROJECT} AND environment = ${ENVIRONMENT}
    ORDER BY event_id`;
  return rows.map((row) => ({
    event_id: row.event_id,
    digest_key_version: Number(row.digest_key_version),
    epoch: Number(row.epoch),
    first_ms: row.first_ms === null ? null : Number(row.first_ms),
    state: row.state,
    tombstone: Boolean(row.tombstone),
    tombstone_ms: row.tombstone_ms === null ? null : Number(row.tombstone_ms),
  }));
}

async function pgStoreRows(pg) {
  const rows = await pg`
    SELECT event_id::text AS event_id, admitted_at_ms, processed_at_ms
    FROM quota.event_store
    WHERE project = ${PROJECT} AND environment = ${ENVIRONMENT}
    ORDER BY event_id`;
  return rows.map((row) => ({
    event_id: row.event_id,
    admitted_at_ms: Number(row.admitted_at_ms),
    processed_at_ms: Number(row.processed_at_ms),
  }));
}

async function pgScopeState(pg) {
  const retentionRows = await pg`
    SELECT candidate_interval_ms, legacy_cutover_ms, recovery_floor_ms,
      recovery_policy_revision, recovery_policy_minimum
    FROM quota.retention_state WHERE singleton`;
  const scopeRows = await pg`
    SELECT project, environment, is_open, required_key_versions
    FROM quota.scope_recovery
    WHERE project = ${PROJECT} AND environment = ${ENVIRONMENT}
    ORDER BY project, environment`;
  const retired = await pg`
    SELECT project, environment, barrier_revision, reason
    FROM quota.retired_scopes
    WHERE project = ${PROJECT} AND environment = ${ENVIRONMENT}
    ORDER BY project, environment`;
  const scopeFaults = (
    await pg`
      SELECT quota.scope_integrity_faults(${PROJECT}, ${ENVIRONMENT}) AS fault ORDER BY fault`
  ).map((row) => row.fault);
  const projectFaults = (
    await pg`SELECT quota.project_integrity_faults(${PROJECT}) AS fault ORDER BY fault`
  ).map((row) => row.fault);
  return {
    retention: retentionRows.map((row) => ({
      candidate_interval_ms: Number(row.candidate_interval_ms),
      legacy_cutover_ms: Number(row.legacy_cutover_ms),
      recovery_floor_ms: Number(row.recovery_floor_ms),
      recovery_policy_revision:
        row.recovery_policy_revision === null ? null : Number(row.recovery_policy_revision),
      recovery_policy_minimum:
        row.recovery_policy_minimum === null ? null : Number(row.recovery_policy_minimum),
    })),
    scopeRows: scopeRows.map((row) => ({
      project: row.project,
      environment: row.environment,
      is_open: Boolean(row.is_open),
      required_key_versions: normalizeIntArray(row.required_key_versions),
    })),
    retired: retired.map((row) => ({
      project: row.project,
      environment: row.environment,
      barrier_revision: Number(row.barrier_revision),
      reason: row.reason,
    })),
    scopeFaults,
    projectFaults,
  };
}

async function applyRecoveryPolicyAndOpen(pg) {
  const [applied] = await pg`
    SELECT quota.apply_recovery_policy(
      ${fixtures.policy.currentPolicy.text}, ${fixtures.policy.currentPolicy.signature},
      ${fixtures.publicDummyKeys.policy}, ${C.minimumTrustedRevision}::bigint
    ) AS revision`;
  check('observation recovery policy revision applied', 2, Number(applied.revision));
  const status = await openRestoredScope(pg, POLICY_VERSIONS, true, null);
  check('observation AP scope opens under current policy', 'open', status);
  const state = await pgScopeState(pg);
  check(
    'observation AP scope is open with policy floor',
    {
      isOpen: true,
      floorMs: C.recoveryFloorMs,
      revision: 2,
      minimum: 2,
      requiredVersions: POLICY_VERSIONS,
    },
    {
      isOpen: state.scopeRows.length === 1 && state.scopeRows[0].is_open,
      floorMs: state.retention[0].recovery_floor_ms,
      revision: state.retention[0].recovery_policy_revision,
      minimum: state.retention[0].recovery_policy_minimum,
      requiredVersions: state.scopeRows[0]?.required_key_versions,
    },
  );
  check('observation AP scope has no integrity faults', [], state.scopeFaults);
  check('observation AP project has no integrity faults', [], state.projectFaults);
  evidence.policy = state;
  return state;
}

// --------------------------- ClickHouse helpers ---------------------------

async function chQuery(ch, query, queryParams) {
  const result = await ch.query({
    query,
    ...(queryParams === undefined ? {} : { query_params: queryParams }),
    format: 'JSONEachRow',
    clickhouse_settings: { output_format_json_quote_64bit_integers: 1 },
  });
  return result.json();
}

async function chLogicalRows(ch) {
  const rows = await chQuery(
    ch,
    `SELECT event_id, timestamp_ms, envelope_sent_at_ms, admitted_at_ms, processed_at_ms,
      processing_version, project_id, environment, context_json, payload_json
     FROM spectro.events_v1 FINAL
     WHERE project_id = {project:String} AND environment = {environment:String}
     ORDER BY event_id`,
    { project: PROJECT, environment: ENVIRONMENT },
  );
  return rows.map((row) => ({
    event_id: row.event_id,
    timestamp_ms: Number(row.timestamp_ms),
    envelope_sent_at_ms: Number(row.envelope_sent_at_ms),
    admitted_at_ms: Number(row.admitted_at_ms),
    processed_at_ms: Number(row.processed_at_ms),
    processing_version: Number(row.processing_version),
    project_id: row.project_id,
    environment: row.environment,
    context_json: row.context_json,
    payload_json: row.payload_json,
  }));
}

async function chPhysicalVersions(ch) {
  const rows = await chQuery(
    ch,
    `SELECT event_id, count() AS versions, min(admitted_at_ms) AS min_admitted,
      max(admitted_at_ms) AS max_admitted, min(processed_at_ms) AS min_processed,
      max(processed_at_ms) AS max_processed
     FROM spectro.events_v1
     WHERE project_id = {project:String} AND environment = {environment:String}
     GROUP BY event_id
     ORDER BY event_id`,
    { project: PROJECT, environment: ENVIRONMENT },
  );
  return rows.map((row) => ({
    event_id: row.event_id,
    versions: Number(row.versions),
    min_admitted_at_ms: Number(row.min_admitted),
    max_admitted_at_ms: Number(row.max_admitted),
    min_processed_at_ms: Number(row.min_processed),
    max_processed_at_ms: Number(row.max_processed),
  }));
}

async function chCandidateVisibleIds(ch, effectiveNowMs, retention) {
  const rows = await chQuery(
    ch,
    `SELECT event_id
     FROM spectro.events_v1 FINAL
     WHERE project_id = {project:String} AND environment = {environment:String}
       AND (CASE WHEN admitted_at_ms = 0 THEN ${Number(retention.legacy_cutover_ms)}
            ELSE admitted_at_ms END) + ${Number(retention.candidate_interval_ms)}
         > ${Number(effectiveNowMs)}
     ORDER BY event_id`,
    { project: PROJECT, environment: ENVIRONMENT },
  );
  return rows.map((row) => row.event_id);
}

async function computeVisibility(pg, ch, observedNowMs) {
  const state = await pgScopeState(pg);
  const retention = state.retention[0];
  const effectiveNowMs = Math.max(observedNowMs, retention.recovery_floor_ms);
  const rows = await chLogicalRows(ch);
  const physical = await chPhysicalVersions(ch);
  const identities = await pgIdentities(pg);
  const identityById = new Map(identities.map((identity) => [identity.event_id, identity]));
  const driverScopeGateOpen =
    state.scopeRows.length === 1 &&
    state.scopeRows[0].is_open &&
    !state.retired.some((row) => row.project === PROJECT && row.environment === ENVIRONMENT);
  const identityAnchorVisible = [];
  const comparisons = [];
  for (const row of rows) {
    const identity = identityById.get(row.event_id);
    const rowAnchor = row.admitted_at_ms > 0 ? row.admitted_at_ms : retention.legacy_cutover_ms;
    const rowAnchorExpired = rowAnchor + retention.candidate_interval_ms <= effectiveNowMs;
    let identityAnchorExpired = null;
    if (identity !== undefined && identity.first_ms !== null) {
      const identityAnchor =
        identity.first_ms > 0 ? identity.first_ms : retention.legacy_cutover_ms;
      identityAnchorExpired = identityAnchor + retention.candidate_interval_ms <= effectiveNowMs;
      if (driverScopeGateOpen && !identityAnchorExpired) {
        identityAnchorVisible.push(row.event_id);
      }
    }
    comparisons.push({
      event_id: row.event_id,
      clickHouseAdmittedAtMs: row.admitted_at_ms,
      identityFirstMs: identity?.first_ms ?? null,
      identityFound: identity !== undefined,
      identityState: identity?.state ?? null,
      rowAnchorExpiredAtEffectiveNow: rowAnchorExpired,
      identityAnchorExpiredAtEffectiveNow: identityAnchorExpired,
    });
  }
  return {
    observedNowMs,
    effectiveNowMs,
    recoveryFloorMs: retention.recovery_floor_ms,
    driverScopeGateOpen,
    clickHouseFinalRows: rows.map((row) => ({
      event_id: row.event_id,
      admitted_at_ms: row.admitted_at_ms,
      processed_at_ms: row.processed_at_ms,
      envelope_sent_at_ms: row.envelope_sent_at_ms,
      timestamp_ms: row.timestamp_ms,
    })),
    clickHousePhysical: physical,
    clickHousePhysicalTotal: physical.reduce((sum, item) => sum + item.versions, 0),
    candidatePredicateVisibleIds: await chCandidateVisibleIds(ch, effectiveNowMs, retention),
    staleUnflooredCandidateVisibleIds: await chCandidateVisibleIds(
      ch,
      retention.recovery_floor_ms - 1,
      retention,
    ),
    identityAnchoredDriverVisibleIds: identityAnchorVisible.toSorted(),
    anchorComparisons: comparisons,
    prototypeVisibleCount: await visibleCount(pg, effectiveNowMs),
    prototypeStaleClockVisibleCount: await visibleCount(pg, retention.recovery_floor_ms - 1),
    prototypeEventStore: await pgStoreRows(pg),
    identities: identities.map((identity) => ({
      event_id: identity.event_id,
      first_ms: identity.first_ms,
      state: identity.state,
      digest_key_version: identity.digest_key_version,
      epoch: identity.epoch,
      tombstone: identity.tombstone,
    })),
    scopeFaults: state.scopeFaults,
    projectFaults: state.projectFaults,
  };
}

function rowFor(rows, eventId) {
  const row = rows.find((candidate) => candidate.event_id === eventId);
  assert(row, `Expected a ClickHouse FINAL row for ${eventId}`);
  return row;
}

function checkClickHouseContent(label, row, fixture) {
  check(
    `${label} ClickHouse context matches fixture`,
    stableStringify(fixture.event.context),
    stableStringify(JSON.parse(row.context_json)),
  );
  check(
    `${label} ClickHouse payload matches fixture`,
    stableStringify(fixture.event.payload),
    stableStringify(JSON.parse(row.payload_json)),
  );
}

// ----------------------------- NATS helpers -----------------------------

async function captureBroker(nc) {
  const jsm = await jetstreamManager(nc);
  const stream = await jsm.streams.info(pipeline.ADMITTED_STREAM);
  let consumer;
  try {
    consumer = await jsm.consumers.info(pipeline.ADMITTED_STREAM, pipeline.PROCESSOR_CONSUMER);
  } catch {
    consumer = undefined;
  }
  const pipelineSnapshot = consumer ? await pipeline.readAdmissionPipelineSnapshot(nc) : undefined;
  const messages = [];
  for (let seq = stream.state.first_seq; seq <= stream.state.last_seq; seq += 1) {
    let stored;
    try {
      stored = await jsm.streams.getMessage(pipeline.ADMITTED_STREAM, { seq });
    } catch {
      stored = null;
    }
    if (!stored) continue;
    const envelopeId = stored.header?.get?.(pipeline.ENVELOPE_ID_HEADER);
    const admittedAtHeader = stored.header?.get?.(pipeline.ADMITTED_AT_HEADER);
    let eventIds = [];
    let decodeError;
    try {
      const decoded = pipeline.decodeAdmittedEnvelope(new Uint8Array(stored.data), {
        envelopeId: envelopeId === undefined ? undefined : String(envelopeId),
        admittedAt: Number(admittedAtHeader),
      });
      eventIds = decoded.envelope.items.map((item) => item.payload.id);
    } catch (error) {
      decodeError = error instanceof Error ? error.message : String(error);
      try {
        const raw = JSON.parse(Buffer.from(stored.data).toString('utf8'));
        eventIds = Array.isArray(raw.items)
          ? raw.items.map((item) => item?.payload?.id).filter((id) => typeof id === 'string')
          : [];
      } catch {
        eventIds = [];
      }
    }
    messages.push({
      seq: stored.seq,
      subject: stored.subject,
      envelopeId: envelopeId === undefined ? null : String(envelopeId),
      admittedAtHeader: admittedAtHeader === undefined ? null : Number(admittedAtHeader),
      eventIds,
      decodeError,
    });
  }
  const streamState = {
    messages: stream.state.messages,
    bytes: stream.state.bytes,
    first_seq: stream.state.first_seq,
    last_seq: stream.state.last_seq,
  };
  const consumerState = consumer
    ? {
        name: consumer.name,
        num_pending: consumer.num_pending,
        num_ack_pending: consumer.num_ack_pending,
        num_redelivered: consumer.num_redelivered,
        delivered_stream_seq: consumer.delivered.stream_seq,
        ack_floor_stream_seq: consumer.ack_floor.stream_seq,
      }
    : null;
  return {
    streamState,
    consumerState,
    pipelineSnapshot: pipelineSnapshot ?? null,
    messages: messages.toSorted((left, right) => left.seq - right.seq),
  };
}

function brokerSummary(capture) {
  return {
    streamState: capture.streamState,
    consumerState: capture.consumerState,
    pipelineSnapshot: capture.pipelineSnapshot,
    messages: capture.messages.map((message) => ({
      seq: message.seq,
      envelopeId: message.envelopeId,
      admittedAtHeader: message.admittedAtHeader,
      eventIds: message.eventIds,
    })),
  };
}

async function waitForBroker(nc, predicate, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let capture = await captureBroker(nc);
  while (!predicate(capture) && Date.now() < deadline) {
    await delay(50);
    capture = await captureBroker(nc);
  }
  check(`${label} broker state reached`, true, predicate(capture));
  return capture;
}

async function publishStep(nc, envelope, clockMs, label) {
  const sink = new pipeline.JetStreamAdmissionSink(nc, () => clockMs);
  await sink.append(envelope);
  const envelopeId = pipeline.createEnvelopeId(envelope);
  const eventIds = envelope.items.map((item) => item.payload.id);
  const capture = await waitForBroker(
    nc,
    (current) =>
      current.streamState.messages >= 1 &&
      current.messages.some(
        (message) => message.envelopeId === envelopeId && message.admittedAtHeader === clockMs,
      ),
    `${label} publish`,
  );
  const stored = capture.messages.find(
    (message) => message.envelopeId === envelopeId && message.admittedAtHeader === clockMs,
  );
  check(`${label} broker stored event ids`, eventIds, stored.eventIds);
  check(`${label} broker envelope id`, envelopeId, stored.envelopeId);
  return {
    label,
    envelopeId,
    sentAt: envelope.sentAt,
    headerAdmittedAtMs: clockMs,
    eventIds,
    storedSeq: stored.seq,
    brokerAfterPublish: brokerSummary(capture),
  };
}

async function publishRawDuplicateProbe(nc, envelope, clockMs) {
  const metadata = pipeline.createAdmissionMetadata(envelope, clockMs);
  const messageHeaders = headers();
  messageHeaders.set(pipeline.ENVELOPE_ID_HEADER, metadata.envelopeId);
  messageHeaders.set(pipeline.ADMITTED_AT_HEADER, String(metadata.admittedAt));
  const ack = await jetstream(nc).publish(
    pipeline.ADMITTED_SUBJECT,
    pipeline.encodeEnvelope(envelope),
    {
      msgID: metadata.envelopeId,
      headers: messageHeaders,
      expect: { streamName: pipeline.ADMITTED_STREAM },
    },
  );
  const capture = await captureBroker(nc);
  return { ack, brokerAfter: brokerSummary(capture) };
}

// ---------------------- Instrumented real path harness ----------------------

async function createHarness(ch, nc) {
  const realWriter = new processor.ClickHouseProcessedEventWriter(ch);
  const appendLog = [];
  const timeline = [];
  const writer = {
    async append(events) {
      const batch = events.map((item) => ({
        eventId: item.event.id,
        admittedAt: item.processing.admittedAt ?? null,
        processedAt: item.processing.processedAt,
        envelopeSentAt: item.processing.envelopeSentAt,
        processingVersion: item.processing.version,
      }));
      appendLog.push(batch);
      timeline.push({
        event: 'append-start',
        batchSize: batch.length,
        eventIds: batch.map((item) => item.eventId),
      });
      await realWriter.append(events);
      timeline.push({ event: 'append-end', batchSize: batch.length });
    },
  };

  const realSource = await pipeline.JetStreamAdmissionSource.create(nc);
  const deliveryLog = [];
  const source = {
    async next(expiresMs) {
      const delivery = await realSource.next(expiresMs);
      if (delivery === undefined) return undefined;
      const record = {
        envelopeId: delivery.admitted.envelopeId,
        admittedAt: delivery.admitted.admittedAt,
        eventIds: delivery.admitted.envelope.items.map((item) => item.payload.id),
        acknowledged: false,
        retried: false,
        terminated: false,
      };
      deliveryLog.push(record);
      timeline.push({
        event: 'delivery',
        envelopeId: record.envelopeId,
        admittedAt: record.admittedAt,
        eventIds: record.eventIds,
      });
      return {
        admitted: delivery.admitted,
        acknowledge() {
          record.acknowledged = true;
          timeline.push({ event: 'ack', envelopeId: record.envelopeId });
          delivery.acknowledge();
        },
        retry(delayMs) {
          record.retried = true;
          timeline.push({
            event: 'retry',
            envelopeId: record.envelopeId,
            delayMs: delayMs ?? null,
          });
          delivery.retry(delayMs);
        },
        terminate() {
          record.terminated = true;
          timeline.push({ event: 'terminate', envelopeId: record.envelopeId });
          delivery.terminate();
        },
      };
    },
  };

  const harness = {
    appendLog,
    deliveryLog,
    timeline,
    retryNotices: [],
    steps: [],
    currentProcessedAt: 0,
  };
  const eventProcessor = new processor.EventProcessor(writer, () => harness.currentProcessedAt);
  const worker = new processor.ProcessorWorker(source, eventProcessor, 1_000, (notice) => {
    harness.retryNotices.push(notice);
  });
  harness.worker = worker;
  return harness;
}

async function runOne(harness, nc, options) {
  const {
    label,
    processedAtMs,
    expiresMs = 5_000,
    expectedIdle = false,
    expectedEnvelopeId,
    expectedAdmittedAt,
    expectedEventIds,
    expectedEvents,
    expectedBatchSizes,
    expectedAckSeq,
    expectedBrokerAfter,
  } = options;
  harness.currentProcessedAt = processedAtMs;
  const deliveryStart = harness.deliveryLog.length;
  const appendStart = harness.appendLog.length;
  const timelineStart = harness.timeline.length;
  const retryStart = harness.retryNotices.length;
  const result = await harness.worker.runOnce(expiresMs);
  let brokerCapture;
  if (!expectedIdle && expectedAckSeq !== undefined) {
    brokerCapture = await waitForBroker(
      nc,
      (capture) =>
        capture.consumerState !== null &&
        capture.consumerState.ack_floor_stream_seq >= expectedAckSeq &&
        capture.consumerState.num_pending === 0 &&
        capture.consumerState.num_ack_pending === 0 &&
        capture.streamState.messages === 0,
      label,
    );
  } else {
    brokerCapture = await captureBroker(nc);
  }
  const step = {
    label,
    processedAtMs,
    result,
    deliveries: harness.deliveryLog.slice(deliveryStart),
    appendBatches: harness.appendLog.slice(appendStart),
    retryNotices: harness.retryNotices.slice(retryStart),
    timeline: harness.timeline.slice(timelineStart),
    brokerAfter: brokerSummary(brokerCapture),
  };
  harness.steps.push(step);
  if (expectedIdle) {
    check(`${label} idle status`, { status: 'idle' }, result);
    check(`${label} idle made no delivery`, 0, step.deliveries.length);
    check(`${label} idle made no append`, 0, step.appendBatches.length);
    check(`${label} idle made no retry notice`, 0, step.retryNotices.length);
    return step;
  }
  check(`${label} worker processed`, 'processed', result.status);
  check(`${label} worker envelope id`, expectedEnvelopeId, result.envelopeId);
  check(`${label} worker processed count`, expectedEvents.length, result.processed);
  check(`${label} delivery count`, 1, step.deliveries.length);
  const delivery = step.deliveries[0];
  check(`${label} delivery envelope id`, expectedEnvelopeId, delivery.envelopeId);
  check(`${label} delivery admitted header`, expectedAdmittedAt, delivery.admittedAt);
  if (expectedEventIds !== undefined) {
    check(`${label} delivery event ids`, expectedEventIds, delivery.eventIds);
  }
  check(`${label} delivery acknowledged`, true, delivery.acknowledged);
  check(`${label} delivery not retried`, false, delivery.retried);
  check(`${label} delivery not terminated`, false, delivery.terminated);
  check(`${label} no retry notices`, [], step.retryNotices);
  check(
    `${label} real writer rows`,
    expectedEvents.map(({ eventId, admittedAtMs, processedAtMs: processed }) => ({
      eventId,
      admittedAtMs,
      processedAtMs: processed,
    })),
    step.appendBatches.flat().map(({ eventId, admittedAt, processedAt }) => ({
      eventId,
      admittedAtMs: admittedAt,
      processedAtMs: processedAt,
    })),
  );
  if (expectedBatchSizes !== undefined) {
    check(
      `${label} writer batch sizes`,
      expectedBatchSizes,
      step.appendBatches.map((batch) => batch.length),
    );
  }
  const deliveryIndex = step.timeline.findIndex((entry) => entry.event === 'delivery');
  const appendStartIndex = step.timeline.findIndex((entry) => entry.event === 'append-start');
  const appendEndIndex = step.timeline.findIndex((entry) => entry.event === 'append-end');
  const ackIndex = step.timeline.findIndex((entry) => entry.event === 'ack');
  checkTrue(
    `${label} ack follows durable append in observed order`,
    deliveryIndex >= 0 &&
      appendStartIndex > deliveryIndex &&
      appendEndIndex > appendStartIndex &&
      ackIndex > appendEndIndex,
  );
  if (expectedBrokerAfter !== undefined) {
    check(
      `${label} broker after`,
      {
        stored: expectedBrokerAfter.stored,
        pending: expectedBrokerAfter.pending,
        ackPending: expectedBrokerAfter.ackPending,
      },
      {
        stored: step.brokerAfter.streamState.messages,
        pending: step.brokerAfter.consumerState.num_pending,
        ackPending: step.brokerAfter.consumerState.num_ack_pending,
      },
    );
  }
  return step;
}

async function observeVersions(pg, ch) {
  const [pgVersionRow] = await pg`SELECT current_setting('server_version') AS version`;
  const [chVersionRow] = await chQuery(ch, 'SELECT version() AS version');
  const varzResponse = await fetch(`http://${env.C3_NATS_MONITOR}/varz`);
  const varz = await varzResponse.json();
  checkTrue('observed PostgreSQL is major version 18', pgVersionRow.version.startsWith('18.'));
  check('observed ClickHouse version', '26.3.33.24', chVersionRow.version);
  check('observed NATS version', '2.14.6', varz.version);
  evidence.versions = {
    postgres: pgVersionRow.version,
    clickhouse: chVersionRow.version,
    nats: varz.version,
  };
}

async function probeIsolation() {
  const resolvConf = readFileSync('/etc/resolv.conf', 'utf8');
  const resolvLines = resolvConf
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  checkTrue(
    'isolated driver resolv.conf only names loopback DNS',
    resolvLines.length > 0 &&
      resolvLines.every(
        (line) => line.startsWith('nameserver 127.0.0.1') || line.startsWith('options '),
      ),
  );
  let dnsResult;
  try {
    const dns = await import('node:dns');
    await dns.promises.lookup('example.invalid');
    dnsResult = 'unexpected-success';
  } catch (error) {
    dnsResult = error?.code ?? 'dns_failed';
  }
  checkTrue(
    'isolated driver DNS lookup fails locally',
    ['EAI_AGAIN', 'ECONNREFUSED', 'ENOTFOUND'].includes(dnsResult),
  );
  const net = await import('node:net');
  const testNetConnection = await new Promise((resolve) => {
    const socket = net.connect({ port: 443, host: '192.0.2.1' });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve('timeout');
    }, 1_500);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve('connected');
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      resolve(error?.code ?? 'error');
    });
  });
  checkTrue(
    'external documentation-range network is unreachable',
    ['ENETUNREACH', 'EHOSTUNREACH'].includes(testNetConnection),
  );
  return {
    resolvConf: resolvConf.trim(),
    dnsResult,
    testNetConnection,
    alertWorkerInvoked: false,
    externalProviderCalls: 0,
  };
}

// ------------------------------ Scenarios ------------------------------

async function scenarioExpiredSingle(pg, ch, nc, harness) {
  const original = obsEvents.expired_original;
  const replay = obsEvents.expired_replay;
  const sOriginal = obsSchedule.expired_original;
  const sReplay = obsSchedule.expired_replay;

  await admitConfirmSingle(
    pg,
    'obs_expired_original',
    original,
    sOriginal.admitAtMs,
    sOriginal.confirmAtMs,
  );
  await admitConfirmSingle(
    pg,
    'obs_expired_replay',
    replay,
    sReplay.admitAtMs,
    sReplay.confirmAtMs,
  );

  // Initial lifecycle of the replay target before the modeled deadline.
  const initialPublish = await publishStep(
    nc,
    replay.envelope,
    sReplay.initialPublishAtMs,
    'expired_replay_initial',
  );
  const initialProcess = await runOne(harness, nc, {
    label: 'expired_replay_initial_process',
    processedAtMs: sReplay.initialProcessAtMs,
    expectedEnvelopeId: initialPublish.envelopeId,
    expectedAdmittedAt: sReplay.initialPublishAtMs,
    expectedEventIds: [replay.eventId],
    expectedEvents: [
      {
        eventId: replay.eventId,
        admittedAtMs: sReplay.initialPublishAtMs,
        processedAtMs: sReplay.initialProcessAtMs,
      },
    ],
    expectedBatchSizes: [1],
    expectedAckSeq: initialPublish.storedSeq,
    expectedBrokerAfter: { stored: 0, pending: 0, ackPending: 0 },
  });
  const initialPrototype = await processorApplySingle(pg, replay, sReplay.initialProcessAtMs);
  check(
    'expired_replay initial prototype processed',
    { processed: 1, skipped: 0 },
    initialPrototype,
  );

  // Original single-event envelope with its old admission header remains pending
  // in the broker until the modeled deadline.
  const originalPublish = await publishStep(
    nc,
    original.envelope,
    sOriginal.publishAtMs,
    'expired_original',
  );
  check(
    'expired_original pending in broker before deadline consume',
    1,
    originalPublish.brokerAfterPublish.consumerState.num_pending,
  );

  await applyRecoveryPolicyAndOpen(pg);

  const originalProcess = await runOne(harness, nc, {
    label: 'expired_original_process',
    processedAtMs: sOriginal.consumeAtMs,
    expectedEnvelopeId: originalPublish.envelopeId,
    expectedAdmittedAt: sOriginal.publishAtMs,
    expectedEventIds: [original.eventId],
    expectedEvents: [
      {
        eventId: original.eventId,
        admittedAtMs: sOriginal.publishAtMs,
        processedAtMs: sOriginal.consumeAtMs,
      },
    ],
    expectedBatchSizes: [1],
    expectedAckSeq: originalPublish.storedSeq,
    expectedBrokerAfter: { stored: 0, pending: 0, ackPending: 0 },
  });
  const originalPrototype = await processorApplySingle(pg, original, sOriginal.consumeAtMs);
  check(
    'expired_original prototype skips expired event',
    { processed: 0, skipped: 1 },
    originalPrototype,
  );

  const replayPublish = await publishStep(
    nc,
    replay.replayEnvelope.envelope,
    sReplay.replayPublishAtMs,
    'expired_replay',
  );
  check(
    'expired replay envelope identity differs from original envelope',
    true,
    replayPublish.envelopeId !== initialPublish.envelopeId,
  );
  const replayProcess = await runOne(harness, nc, {
    label: 'expired_replay_process',
    processedAtMs: sReplay.replayProcessAtMs,
    expectedEnvelopeId: replayPublish.envelopeId,
    expectedAdmittedAt: sReplay.replayPublishAtMs,
    expectedEventIds: [replay.eventId],
    expectedEvents: [
      {
        eventId: replay.eventId,
        admittedAtMs: sReplay.replayPublishAtMs,
        processedAtMs: sReplay.replayProcessAtMs,
      },
    ],
    expectedBatchSizes: [1],
    expectedAckSeq: replayPublish.storedSeq,
    expectedBrokerAfter: { stored: 0, pending: 0, ackPending: 0 },
  });
  const replayPrototype = await processorApplySingle(pg, replay, sReplay.replayProcessAtMs);
  check(
    'expired_replay replay prototype skips expired event',
    { processed: 0, skipped: 1 },
    replayPrototype,
  );

  const rows = await chLogicalRows(ch);
  check('expired_single ClickHouse FINAL row count', 2, rows.length);
  const originalRow = rowFor(rows, original.eventId);
  const replayRow = rowFor(rows, replay.eventId);
  check(
    'expired_original ClickHouse row keeps old header anchor and real processed time',
    {
      admitted: sOriginal.publishAtMs,
      processed: sOriginal.consumeAtMs,
      sentAt: sOriginal.publishAtMs,
    },
    {
      admitted: originalRow.admitted_at_ms,
      processed: originalRow.processed_at_ms,
      sentAt: originalRow.envelope_sent_at_ms,
    },
  );
  check(
    'expired_replay ClickHouse row renews anchor from fresh envelope header',
    {
      admitted: sReplay.replayPublishAtMs,
      processed: sReplay.replayProcessAtMs,
      sentAt: sReplay.replayPublishAtMs,
    },
    {
      admitted: replayRow.admitted_at_ms,
      processed: replayRow.processed_at_ms,
      sentAt: replayRow.envelope_sent_at_ms,
    },
  );
  checkClickHouseContent('expired_original', originalRow, original);
  checkClickHouseContent('expired_replay', replayRow, replay);

  const prototypeStores = await pgStoreRows(pg);
  check(
    'expired_single prototype event_store only holds original unexpired replay lifecycle row',
    {
      count: 1,
      eventId: replay.eventId,
      admitted: sReplay.admitAtMs,
      processed: sReplay.initialProcessAtMs,
    },
    {
      count: prototypeStores.length,
      eventId: prototypeStores[0]?.event_id,
      admitted: prototypeStores[0]?.admitted_at_ms,
      processed: prototypeStores[0]?.processed_at_ms,
    },
  );

  const visibility = await computeVisibility(pg, ch, sReplay.replayProcessAtMs);
  check(
    'expired_original candidate predicate at policy floor hides expired old-header row',
    false,
    visibility.candidatePredicateVisibleIds.includes(original.eventId),
  );
  check(
    'expired_original row remains physically present in ClickHouse FINAL',
    true,
    visibility.clickHouseFinalRows.some((row) => row.event_id === original.eventId),
  );
  check(
    'negative control: stale unfloored clock exposes expired_original row (floor is external)',
    true,
    visibility.staleUnflooredCandidateVisibleIds.includes(original.eventId),
  );
  check(
    'expired_replay renewed ClickHouse anchor passes candidate predicate (production path lacks admission port)',
    true,
    visibility.candidatePredicateVisibleIds.includes(replay.eventId),
  );
  check(
    'expired_replay identity-anchored driver gate hides expired event (experiment helper, not production)',
    false,
    visibility.identityAnchoredDriverVisibleIds.includes(replay.eventId),
  );
  check('expired_single prototype visible_count at deadline', 0, visibility.prototypeVisibleCount);
  check(
    'expired_single identity timestamps retained in prototype index',
    [
      { event_id: original.eventId, first_ms: sOriginal.admitAtMs },
      { event_id: replay.eventId, first_ms: sReplay.admitAtMs },
    ],
    visibility.identities
      .map((identity) => ({ event_id: identity.event_id, first_ms: identity.first_ms }))
      .toSorted((left, right) => left.event_id.localeCompare(right.event_id)),
  );

  evidence.expiredSingle = {
    initialLifecycle: {
      publish: initialPublish,
      process: initialProcess,
      prototype: initialPrototype,
    },
    originalHeaderProbe: {
      publish: originalPublish,
      process: originalProcess,
      prototype: originalPrototype,
      clickHouseRow: {
        admitted_at_ms: originalRow.admitted_at_ms,
        processed_at_ms: originalRow.processed_at_ms,
      },
    },
    freshHeaderReplayProbe: {
      publish: replayPublish,
      process: replayProcess,
      prototype: replayPrototype,
      clickHouseRow: {
        admitted_at_ms: replayRow.admitted_at_ms,
        processed_at_ms: replayRow.processed_at_ms,
      },
    },
    prototypeStores,
    visibility,
    limitation:
      'Production ingestion/processor has no admission port or logical expiry gate: real EventProcessor writes and ACKs both expired messages; a fresh envelope header renews ClickHouse admitted_at_ms so the candidate expiry predicate exposes the replayed event. Only the prototype processor_apply skip/visible_count and the driver-only identity-anchored gate keep it hidden; neither is wired into production.',
  };
}

async function scenarioMixedOldNew(pg, ch, nc, harness) {
  const oldFixture = obsEvents.mixed_old;
  const newFixture = obsEvents.mixed_new;
  const mixedEnvelope = obsEvents.mixed_envelope;
  const s = obsSchedule.mixed;

  await admitConfirmSingle(pg, 'obs_mixed_old', oldFixture, s.oldAdmitAtMs, s.oldConfirmAtMs);
  const oldPublish = await publishStep(
    nc,
    oldFixture.envelope,
    s.oldPublishAtMs,
    'mixed_old_initial',
  );
  const oldProcess = await runOne(harness, nc, {
    label: 'mixed_old_initial_process',
    processedAtMs: s.oldProcessAtMs,
    expectedEnvelopeId: oldPublish.envelopeId,
    expectedAdmittedAt: s.oldPublishAtMs,
    expectedEventIds: [oldFixture.eventId],
    expectedEvents: [
      {
        eventId: oldFixture.eventId,
        admittedAtMs: s.oldPublishAtMs,
        processedAtMs: s.oldProcessAtMs,
      },
    ],
    expectedBatchSizes: [1],
    expectedAckSeq: oldPublish.storedSeq,
    expectedBrokerAfter: { stored: 0, pending: 0, ackPending: 0 },
  });
  const oldInitialPrototype = await processorApplySingle(pg, oldFixture, s.oldProcessAtMs);
  check('mixed old initial prototype processed', { processed: 1, skipped: 0 }, oldInitialPrototype);

  await admitConfirmBatch(
    pg,
    'obs_mixed_envelope',
    mixedEnvelope,
    [oldFixture, newFixture],
    s.envelopeAdmitAtMs,
    s.envelopeConfirmAtMs,
  );
  const identitiesBeforeEnvelope = await pgIdentities(pg);
  const oldIdentityBefore = identitiesBeforeEnvelope.find(
    (identity) => identity.event_id === oldFixture.eventId,
  );
  const newIdentityBefore = identitiesBeforeEnvelope.find(
    (identity) => identity.event_id === newFixture.eventId,
  );
  check(
    'mixed prototype preserves old first admission anchor across overlapping batch',
    s.oldAdmitAtMs,
    oldIdentityBefore.first_ms,
  );
  check(
    'mixed prototype assigns fresh first admission anchor only to new event',
    s.envelopeAdmitAtMs,
    newIdentityBefore.first_ms,
  );

  await applyRecoveryPolicyAndOpen(pg);

  const mixedPublish = await publishStep(
    nc,
    mixedEnvelope.envelope,
    s.envelopeAdmitAtMs,
    'mixed_envelope',
  );
  const mixedProcess = await runOne(harness, nc, {
    label: 'mixed_envelope_process',
    processedAtMs: s.envelopeProcessAtMs,
    expectedEnvelopeId: mixedPublish.envelopeId,
    expectedAdmittedAt: s.envelopeAdmitAtMs,
    expectedEventIds: [oldFixture.eventId, newFixture.eventId],
    expectedEvents: [
      {
        eventId: oldFixture.eventId,
        admittedAtMs: s.envelopeAdmitAtMs,
        processedAtMs: s.envelopeProcessAtMs,
      },
      {
        eventId: newFixture.eventId,
        admittedAtMs: s.envelopeAdmitAtMs,
        processedAtMs: s.envelopeProcessAtMs,
      },
    ],
    expectedBatchSizes: [2],
    expectedAckSeq: mixedPublish.storedSeq,
    expectedBrokerAfter: { stored: 0, pending: 0, ackPending: 0 },
  });
  check(
    'mixed real EventProcessor writes both events in one batch',
    2,
    mixedProcess.appendBatches.flat().length,
  );
  const mixedPrototype = await processorApplySafe(
    pg,
    [eventInput(oldFixture), eventInput(newFixture)],
    s.envelopeProcessAtMs,
  );
  check(
    'mixed prototype skips expired old event and processes new event',
    { processed: 1, skipped: 1 },
    mixedPrototype,
  );

  const rows = await chLogicalRows(ch);
  check('mixed ClickHouse FINAL row count', 2, rows.length);
  const oldRow = rowFor(rows, oldFixture.eventId);
  const newRow = rowFor(rows, newFixture.eventId);
  check(
    'mixed real processor stamps envelope header admitted time on both rows',
    [
      {
        eventId: oldFixture.eventId,
        admitted: s.envelopeAdmitAtMs,
        processed: s.envelopeProcessAtMs,
        sentAt: s.envelopeAdmitAtMs,
      },
      {
        eventId: newFixture.eventId,
        admitted: s.envelopeAdmitAtMs,
        processed: s.envelopeProcessAtMs,
        sentAt: s.envelopeAdmitAtMs,
      },
    ],
    [oldRow, newRow].map((row) => ({
      eventId: row.event_id,
      admitted: row.admitted_at_ms,
      processed: row.processed_at_ms,
      sentAt: row.envelope_sent_at_ms,
    })),
  );
  checkClickHouseContent('mixed_old', oldRow, oldFixture);
  checkClickHouseContent('mixed_new', newRow, newFixture);

  const prototypeStores = await pgStoreRows(pg);
  check(
    'mixed prototype event_store keeps old anchor and stores new event',
    [
      {
        event_id: oldFixture.eventId,
        admitted_at_ms: s.oldAdmitAtMs,
        processed_at_ms: s.oldProcessAtMs,
      },
      {
        event_id: newFixture.eventId,
        admitted_at_ms: s.envelopeAdmitAtMs,
        processed_at_ms: s.envelopeProcessAtMs,
      },
    ],
    prototypeStores.toSorted((left, right) => left.event_id.localeCompare(right.event_id)),
  );

  const visibility = await computeVisibility(pg, ch, s.envelopeProcessAtMs);
  check(
    'mixed candidate predicate exposes both old renewed row and new row (production path limitation)',
    [oldFixture.eventId, newFixture.eventId].toSorted(),
    visibility.candidatePredicateVisibleIds,
  );
  check(
    'mixed identity-anchored driver gate retains only the new event (experiment helper, not production)',
    [newFixture.eventId],
    visibility.identityAnchoredDriverVisibleIds,
  );
  check('mixed prototype visible_count at observation time', 1, visibility.prototypeVisibleCount);
  check(
    'mixed identity anchors preserved in prototype index',
    [
      { event_id: oldFixture.eventId, first_ms: s.oldAdmitAtMs },
      { event_id: newFixture.eventId, first_ms: s.envelopeAdmitAtMs },
    ],
    visibility.identities
      .map((identity) => ({ event_id: identity.event_id, first_ms: identity.first_ms }))
      .toSorted((left, right) => left.event_id.localeCompare(right.event_id)),
  );

  evidence.mixedOldNew = {
    initialLifecycle: {
      publish: oldPublish,
      process: oldProcess,
      prototype: oldInitialPrototype,
    },
    envelopeAdmission: {
      prototype: 'owner_confirmed',
      oldIdentityFirstMs: oldIdentityBefore.first_ms,
      newIdentityFirstMs: newIdentityBefore.first_ms,
    },
    envelope: {
      publish: mixedPublish,
      process: mixedProcess,
      prototype: mixedPrototype,
      clickHouseRows: [oldRow, newRow].map((row) => ({
        event_id: row.event_id,
        admitted_at_ms: row.admitted_at_ms,
        processed_at_ms: row.processed_at_ms,
        envelope_sent_at_ms: row.envelope_sent_at_ms,
      })),
    },
    prototypeStores,
    visibility,
    limitation:
      'Production ingestion/processor has no admission port: real EventProcessor applies the envelope header admittedAt to every item, so the expired old event is renewed in ClickHouse and the new event receives the envelope time instead of its per-event index time (here equal to the envelope admission time). Prototype processor_apply preserves the old first_ms (skips it) and stores only the new event; that path is not wired into production.',
  };
}

async function scenarioUnexpiredDuplicate(pg, ch, nc, harness) {
  const duplicate = obsEvents.duplicate;
  const s = obsSchedule.duplicate;

  await admitConfirmSingle(pg, 'obs_duplicate', duplicate, s.admitAtMs, s.confirmAtMs);
  await applyRecoveryPolicyAndOpen(pg);

  const firstPublish = await publishStep(
    nc,
    duplicate.envelope,
    s.firstPublishAtMs,
    'duplicate_first',
  );
  const firstProcess = await runOne(harness, nc, {
    label: 'duplicate_first_process',
    processedAtMs: s.firstProcessAtMs,
    expectedEnvelopeId: firstPublish.envelopeId,
    expectedAdmittedAt: s.firstPublishAtMs,
    expectedEventIds: [duplicate.eventId],
    expectedEvents: [
      {
        eventId: duplicate.eventId,
        admittedAtMs: s.firstPublishAtMs,
        processedAtMs: s.firstProcessAtMs,
      },
    ],
    expectedBatchSizes: [1],
    expectedAckSeq: firstPublish.storedSeq,
    expectedBrokerAfter: { stored: 0, pending: 0, ackPending: 0 },
  });
  const firstPrototype = await processorApplySingle(pg, duplicate, s.firstProcessAtMs);
  check('duplicate first prototype processed', { processed: 1, skipped: 0 }, firstPrototype);
  const rowsAfterFirst = await chLogicalRows(ch);
  const firstRow = rowFor(rowsAfterFirst, duplicate.eventId);
  check(
    'duplicate first ClickHouse row uses original anchor',
    { admitted: s.firstPublishAtMs, processed: s.firstProcessAtMs },
    { admitted: firstRow.admitted_at_ms, processed: firstRow.processed_at_ms },
  );

  // Exact envelope retry (same sentAt => same envelope ID/msgID) within the
  // broker duplicate window: real JetStream must not store a second message.
  const brokerBeforeRetry = brokerSummary(await captureBroker(nc));
  const retrySink = new pipeline.JetStreamAdmissionSink(nc, () => s.retryPublishAtMs);
  await retrySink.append(duplicate.envelope);
  const brokerAfterRetry = brokerSummary(await captureBroker(nc));
  check(
    'duplicate exact envelope retry publishes without storing another message',
    {
      stored: brokerBeforeRetry.streamState.messages,
      pending: brokerBeforeRetry.consumerState.num_pending,
      ackPending: brokerBeforeRetry.consumerState.num_ack_pending,
      delivered: brokerBeforeRetry.consumerState.delivered_stream_seq,
      ackFloor: brokerBeforeRetry.consumerState.ack_floor_stream_seq,
    },
    {
      stored: brokerAfterRetry.streamState.messages,
      pending: brokerAfterRetry.consumerState.num_pending,
      ackPending: brokerAfterRetry.consumerState.num_ack_pending,
      delivered: brokerAfterRetry.consumerState.delivered_stream_seq,
      ackFloor: brokerAfterRetry.consumerState.ack_floor_stream_seq,
    },
  );
  const idleStep = await runOne(harness, nc, {
    label: 'duplicate_exact_retry_idle_poll',
    processedAtMs: s.retryPublishAtMs + 1,
    expiresMs: 1_000,
    expectedIdle: true,
  });
  check(
    'duplicate exact retry delivers no work to the real consumer',
    0,
    idleStep.deliveries.length,
  );

  const rawDuplicate = await publishRawDuplicateProbe(nc, duplicate.envelope, s.retryPublishAtMs);
  check('duplicate raw JetStream PubAck reports duplicate', true, rawDuplicate.ack.duplicate);
  check(
    'duplicate raw JetStream PubAck targets admitted stream',
    pipeline.ADMITTED_STREAM,
    rawDuplicate.ack.stream,
  );
  check(
    'duplicate raw JetStream PubAck reuses first stored sequence',
    firstPublish.storedSeq,
    rawDuplicate.ack.seq,
  );
  check(
    'duplicate raw JetStream probe stores no extra message',
    0,
    rawDuplicate.brokerAfter.streamState.messages,
  );

  // New envelope with the same event ID but a new sentAt: distinct envelope ID
  // and msgID, so the broker stores and delivers it again.
  const secondPublish = await publishStep(
    nc,
    duplicate.reenvelope.envelope,
    s.secondPublishAtMs,
    'duplicate_second',
  );
  check(
    'duplicate re-envelope identity differs from first envelope',
    true,
    secondPublish.envelopeId !== firstPublish.envelopeId,
  );
  const secondProcess = await runOne(harness, nc, {
    label: 'duplicate_second_process',
    processedAtMs: s.secondProcessAtMs,
    expectedEnvelopeId: secondPublish.envelopeId,
    expectedAdmittedAt: s.secondPublishAtMs,
    expectedEventIds: [duplicate.eventId],
    expectedEvents: [
      {
        eventId: duplicate.eventId,
        admittedAtMs: s.secondPublishAtMs,
        processedAtMs: s.secondProcessAtMs,
      },
    ],
    expectedBatchSizes: [1],
    expectedAckSeq: secondPublish.storedSeq,
    expectedBrokerAfter: { stored: 0, pending: 0, ackPending: 0 },
  });
  const secondPrototype = await processorApplySingle(pg, duplicate, s.secondProcessAtMs);
  check(
    'duplicate second delivery prototype processes unexpired duplicate',
    { processed: 1, skipped: 0 },
    secondPrototype,
  );

  const rowsAfterSecond = await chLogicalRows(ch);
  check(
    'duplicate unexpired event converges to one ClickHouse FINAL row',
    1,
    rowsAfterSecond.length,
  );
  const finalRow = rowFor(rowsAfterSecond, duplicate.eventId);
  check(
    'duplicate ClickHouse row took new envelope header admitted time (production path limitation)',
    {
      admitted: s.secondPublishAtMs,
      processed: s.secondProcessAtMs,
      sentAt: s.secondPublishAtMs,
    },
    {
      admitted: finalRow.admitted_at_ms,
      processed: finalRow.processed_at_ms,
      sentAt: finalRow.envelope_sent_at_ms,
    },
  );
  checkClickHouseContent('duplicate', finalRow, duplicate);

  const prototypeStores = await pgStoreRows(pg);
  check(
    'duplicate prototype event_store keeps first admission anchor unchanged',
    {
      count: 1,
      admitted: s.admitAtMs,
      processed: s.secondProcessAtMs,
    },
    {
      count: prototypeStores.length,
      admitted: prototypeStores[0]?.admitted_at_ms,
      processed: prototypeStores[0]?.processed_at_ms,
    },
  );

  const visibility = await computeVisibility(pg, ch, s.secondProcessAtMs);
  check(
    'duplicate unexpired event remains visible once in candidate predicate',
    [duplicate.eventId],
    visibility.candidatePredicateVisibleIds,
  );
  check(
    'duplicate remains visible once in identity-anchored driver gate',
    [duplicate.eventId],
    visibility.identityAnchoredDriverVisibleIds,
  );
  check('duplicate prototype visible_count', 1, visibility.prototypeVisibleCount);
  check(
    'duplicate identity first_ms anchor unchanged',
    s.admitAtMs,
    visibility.identities.find((identity) => identity.event_id === duplicate.eventId)?.first_ms,
  );

  evidence.unexpiredDuplicate = {
    firstDelivery: {
      publish: firstPublish,
      process: firstProcess,
      prototype: firstPrototype,
      clickHouseRow: {
        admitted_at_ms: firstRow.admitted_at_ms,
        processed_at_ms: firstRow.processed_at_ms,
      },
    },
    exactEnvelopeRetry: {
      brokerBeforeRetry,
      brokerAfterRetry,
      idlePoll: idleStep,
      rawDuplicateAck: rawDuplicate.ack,
      brokerAfterRawProbe: rawDuplicate.brokerAfter,
    },
    secondEnvelopeDelivery: {
      publish: secondPublish,
      process: secondProcess,
      prototype: secondPrototype,
      clickHouseRow: {
        admitted_at_ms: finalRow.admitted_at_ms,
        processed_at_ms: finalRow.processed_at_ms,
      },
    },
    physicalVersions: visibility.clickHousePhysical,
    prototypeStores,
    visibility,
    limitation:
      'Exact-envelope retry inside the broker duplicate window is suppressed by JetStream. A new envelope for the same unexpired event is processed again: real EventProcessor/ClickHouse replaces the row and changes admitted_at_ms to the new envelope header time, while prototype event_store keeps first_ms unchanged. Broker duplicate behaviour beyond the 120-second window is not observed.',
  };
}

async function scenarioMissingIdentity(pg, ch, nc, harness) {
  const control = obsEvents.missing_identity_control;
  const missing = obsEvents.missing_identity;
  const s = obsSchedule.missing_identity;

  await admitConfirmSingle(
    pg,
    'obs_missing_identity_control',
    control,
    s.controlAdmitAtMs,
    s.controlConfirmAtMs,
  );
  await applyRecoveryPolicyAndOpen(pg);

  const publish = await publishStep(nc, missing.envelope, s.publishAtMs, 'missing_identity');
  const process = await runOne(harness, nc, {
    label: 'missing_identity_process',
    processedAtMs: s.processAtMs,
    expectedEnvelopeId: publish.envelopeId,
    expectedAdmittedAt: s.publishAtMs,
    expectedEventIds: [missing.eventId],
    expectedEvents: [
      {
        eventId: missing.eventId,
        admittedAtMs: s.publishAtMs,
        processedAtMs: s.processAtMs,
      },
    ],
    expectedBatchSizes: [1],
    expectedAckSeq: publish.storedSeq,
    expectedBrokerAfter: { stored: 0, pending: 0, ackPending: 0 },
  });
  const missingPrototype = await processorApplySingle(pg, missing, s.processAtMs);
  check(
    'missing identity prototype fails closed with index_unavailable',
    { status: 'index_unavailable' },
    missingPrototype,
  );

  const rows = await chLogicalRows(ch);
  check('missing identity real processor writes ClickHouse row', 1, rows.length);
  const row = rowFor(rows, missing.eventId);
  check(
    'missing identity ClickHouse row anchors envelope header admitted time',
    { admitted: s.publishAtMs, processed: s.processAtMs, sentAt: s.publishAtMs },
    {
      admitted: row.admitted_at_ms,
      processed: row.processed_at_ms,
      sentAt: row.envelope_sent_at_ms,
    },
  );
  checkClickHouseContent('missing_identity', row, missing);

  const prototypeStores = await pgStoreRows(pg);
  check('missing identity writes no prototype event_store row', 0, prototypeStores.length);
  const identities = await pgIdentities(pg);
  check(
    'missing identity remains absent from prototype event_index',
    false,
    identities.some((identity) => identity.event_id === missing.eventId),
  );

  const visibility = await computeVisibility(pg, ch, s.processAtMs);
  check('missing identity scope remains open and fault-free', true, visibility.driverScopeGateOpen);
  check(
    'missing identity candidate predicate exposes real ClickHouse row under open driver scope gate',
    [missing.eventId],
    visibility.candidatePredicateVisibleIds,
  );
  check(
    'missing identity identity-anchored driver gate excludes row because identity is absent',
    [],
    visibility.identityAnchoredDriverVisibleIds,
  );
  check('missing identity prototype visible_count', 0, visibility.prototypeVisibleCount);

  evidence.missingIdentity = {
    publish,
    process,
    prototype: missingPrototype,
    clickHouseRow: {
      admitted_at_ms: row.admitted_at_ms,
      processed_at_ms: row.processed_at_ms,
    },
    prototypeStores,
    identities: visibility.identities,
    visibility,
    limitation:
      'Production ingestion/processor has no admission port to resolve event identity before writing. Real JetStream consumption and EventProcessor write the missing-identity event to ClickHouse and ACK it, while prototype processor_apply returns index_unavailable and writes nothing. The driver scope gate is open and does not detect missing identity; only the separate driver identity-anchored helper and prototype visible_count exclude it, and neither is production read-path protection.',
  };
}

// ------------------------------ Commands ------------------------------

async function observeScenario(scenarioName) {
  const { pg, ch } = createStores();
  let nc;
  try {
    nc = await connectNats();
    await pipeline.ensureJetStreamPipeline(nc);
    await observeVersions(pg, ch);
    await seedQuota(pg);
    evidence.isolation = await probeIsolation();
    const harness = await createHarness(ch, nc);
    if (scenarioName === 'expired_single') {
      await scenarioExpiredSingle(pg, ch, nc, harness);
    } else if (scenarioName === 'mixed_old_new') {
      await scenarioMixedOldNew(pg, ch, nc, harness);
    } else if (scenarioName === 'unexpired_duplicate') {
      await scenarioUnexpiredDuplicate(pg, ch, nc, harness);
    } else if (scenarioName === 'missing_identity') {
      await scenarioMissingIdentity(pg, ch, nc, harness);
    } else {
      throw new Error(`Unknown observation scenario ${scenarioName}`);
    }
    evidence.scenario = scenarioName;
    evidence.observedSteps = harness.steps.map((step) => ({
      label: step.label,
      processedAtMs: step.processedAtMs,
      result: step.result,
      deliveries: step.deliveries,
      appendBatches: step.appendBatches,
      retryNotices: step.retryNotices,
      timeline: step.timeline,
      brokerAfter: step.brokerAfter,
    }));
    return evidence;
  } finally {
    if (nc) await nc.close().catch(() => {});
    await ch.close().catch(() => {});
    await pg.end({ timeout: 5 }).catch(() => {});
  }
}

async function runCommand() {
  const command = process.argv[2];
  const scenarioIndex = process.argv.indexOf('--scenario');
  const scenarioName =
    scenarioIndex >= 0 ? process.argv[scenarioIndex + 1] : env.C3_OBSERVATION_SCENARIO;
  if (command !== 'observe') {
    throw new Error(`Unknown command ${command}`);
  }
  if (!scenarioName) {
    throw new Error('observe requires --scenario <name>');
  }
  await observeScenario(scenarioName);
  return {
    status: 'PASS',
    command,
    scenario: scenarioName,
    assertions: [...assertions],
    evidence,
  };
}

try {
  const result = await runCommand();
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({
      status: 'FAIL',
      command: process.argv[2],
      scenario: process.argv[process.argv.indexOf('--scenario') + 1] ?? null,
      error: error instanceof Error ? error.message : String(error),
      assertions,
      evidence,
    })}\n`,
  );
  process.exitCode = 1;
}
