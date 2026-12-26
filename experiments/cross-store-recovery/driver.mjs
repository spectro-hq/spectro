// Disposable offline synthetic driver. Runs inside a read-only Node container on
// a Docker --internal network and talks only to fresh synthetic stores.
/* eslint-disable no-await-in-loop -- ordered fixture actions and assertions are intentional. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { canonicalize, hmacHex, sha256, sha256Json, stableStringify } from './lib.mjs';

const REPO = '/repo';
const pipeline = await import(`${REPO}/packages/pipeline/dist/index.js`);
const processor = await import(`${REPO}/services/processor/dist/index.js`);

const natsRequire = createRequire(`${REPO}/packages/pipeline/package.json`);
const { connect, createInbox } = await import(natsRequire.resolve('@nats-io/transport-node'));
const { jetstreamManager } = await import(natsRequire.resolve('@nats-io/jetstream'));

const processorRequire = createRequire(`${REPO}/services/processor/package.json`);
const postgres = (await import(processorRequire.resolve('postgres'))).default;
const { createClient } = await import(processorRequire.resolve('@clickhouse/client'));

const env = process.env;
const fixtures = JSON.parse(readFileSync(env.C3_FIXTURE_FILE ?? '/input/fixtures.json', 'utf8'));
const CHECKPOINT_DIR = env.C3_CHECKPOINT_DIR ?? '/checkpoint';
const C = fixtures.constants;
const SCOPE_LIST = Object.values(fixtures.scopes).map((scope) => ({
  key: `${scope.project}:${scope.environment}`,
  ...scope,
}));
const SCOPE_KEYS = SCOPE_LIST.map((scope) => scope.key);

// Restore-side keyring supplied externally per case. A missing-key case receives
// only the versions provisioned for that restore; no other key material is used
// by verification checks or broker digest validation.
const RESTORE_KEY_VERSIONS = (() => {
  const parsed = JSON.parse(env.C3_AVAILABLE_KEY_VERSIONS ?? '[1,2]');
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    parsed.some((version) => !Number.isInteger(version) || version < 1) ||
    new Set(parsed).size !== parsed.length
  ) {
    throw new Error('C3_AVAILABLE_KEY_VERSIONS must be a nonempty unique integer array');
  }
  return parsed;
})();
const RESTORE_KEYRING = new Map();
for (const version of RESTORE_KEY_VERSIONS) {
  const material = fixtures.publicDummyKeys.digest[String(version)];
  if (typeof material === 'string') RESTORE_KEYRING.set(version, material);
}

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

function checkContains(label, list, expected) {
  checkTrue(label, Array.isArray(list) && list.includes(expected));
}

function scopeKey(project, environment) {
  return `${project}:${environment}`;
}

function normalizeIntArray(value) {
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value === 'string') {
    return value.replaceAll('{', '').replaceAll('}', '').split(',').filter(Boolean).map(Number);
  }
  return [];
}

function toMs(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.getTime();
  return new Date(value).getTime();
}

function normalizeNumber(value) {
  return value === null || value === undefined ? null : Number(value);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    name: 'spectro-c3-offline-driver',
    reconnect: false,
    timeout: 5_000,
  });
}

function eventInput(name) {
  const fixture = fixtures.events[name];
  if (!fixture) throw new Error(`Unknown synthetic fixture ${name}`);
  return {
    id: fixture.eventId,
    digests: fixture.eventDigests,
    event: fixture.event,
  };
}

function primaryFixtureForEvent(project, environment, eventId) {
  for (const [name, fixture] of Object.entries(fixtures.events)) {
    if (name === 'ap_old_replay' || name === 'ap_conflict_event') continue;
    if (
      fixture.project === project &&
      fixture.environment === environment &&
      fixture.eventId === eventId
    ) {
      return { name, fixture };
    }
  }
  return undefined;
}

function defaultEventForName(name) {
  const fixture = fixtures.events[name];
  if (!fixture) throw new Error(`Unknown synthetic fixture ${name}`);
  return fixture;
}

// ---------------------------- SQL helpers ----------------------------

async function admitFixture(pg, name, nowMs, leaseMs, holdMs = 0) {
  const fixture = defaultEventForName(name);
  const events = [{ id: fixture.eventId, digests: fixture.eventDigests }];
  const [row] = await pg`
    SELECT c3.admit_fixture(
      ${fixture.keyId}, ${fixture.project}, ${fixture.environment}, ${fixture.submissionId},
      ${pg.json(fixture.batchDigests)}, ${pg.json(events)},
      ${fixture.canonicalBytes}::bigint, ${new Date(nowMs)}::timestamptz,
      ${leaseMs}::integer, ${holdMs}::integer
    ) AS result`;
  return row.result;
}

async function finishAttempt(pg, cycleId, fence, token, outcome, nowMs) {
  const [row] = await pg`
    SELECT quota.finish_attempt(
      ${cycleId}::bigint, ${fence}::bigint, ${token}, ${outcome},
      ${new Date(nowMs)}::timestamptz
    ) AS result`;
  return row.result;
}

async function reconcileAck(pg, cycleId, nowMs) {
  const [row] = await pg`
    SELECT quota.reconcile_ack(${cycleId}::bigint, ${new Date(nowMs)}::timestamptz) AS result`;
  return row.result;
}

async function processorSafe(pg, name, nowMs) {
  const fixture = defaultEventForName(name);
  const events = [eventInput(name)];
  const [row] = await pg`
    SELECT c3.processor_safe(
      ${fixture.project}, ${fixture.environment}, ${pg.json(events)}, ${nowMs}::bigint
    ) AS result`;
  return row.result;
}

async function openRestoredScope(pg, project, environment, versions, manifestMatches, digest) {
  const [row] = await pg`
    SELECT c3.open_restored_scope(
      ${project}, ${environment}, ${pg.json(versions)},
      ${manifestMatches}::boolean, ${digest}
    ) AS status`;
  return row.status;
}

async function visibleCount(pg, project, environment, nowMs) {
  const [row] = await pg`
    SELECT c3.visible_count(${project}, ${environment}, ${nowMs}::bigint) AS count`;
  return Number(row.count);
}

async function pgScopeRecord(pg, project, environment) {
  const scopeRows = await pg`
    SELECT project, environment, is_open, required_key_versions
    FROM quota.scope_recovery
    WHERE project = ${project} AND environment = ${environment}
    ORDER BY project, environment`;
  const retired = await pg`
    SELECT project, environment, barrier_revision, reason
    FROM quota.retired_scopes
    WHERE project = ${project} AND environment = ${environment}
    ORDER BY project, environment`;
  const faults = (
    await pg`
      SELECT quota.scope_integrity_faults(${project}, ${environment}) AS fault
      ORDER BY fault`
  ).map((row) => row.fault);
  const projectFaults = (
    await pg`
      SELECT quota.project_integrity_faults(${project}) AS fault
      ORDER BY fault`
  ).map((row) => row.fault);
  const [digestRow] = await pg`
    SELECT quota.scope_checkpoint_digest(${project}, ${environment}) AS digest`;
  const identities = (
    await pg`
      SELECT project, environment, event_id::text AS event_id, digest, digest_key_version,
        epoch, first_ms, state, tombstone, tombstone_ms
      FROM quota.event_index
      WHERE project = ${project} AND environment = ${environment}
      ORDER BY event_id`
  ).map((row) => ({
    project: row.project,
    environment: row.environment,
    event_id: row.event_id,
    digest: row.digest,
    digest_key_version: Number(row.digest_key_version),
    epoch: Number(row.epoch),
    first_ms: normalizeNumber(row.first_ms),
    state: row.state,
    tombstone: Boolean(row.tombstone),
    tombstone_ms: normalizeNumber(row.tombstone_ms),
  }));
  const links = (
    await pg`
      SELECT project, environment, event_id::text AS event_id, epoch, cycle_id, state
      FROM quota.event_links
      WHERE project = ${project} AND environment = ${environment}
      ORDER BY event_id, epoch, cycle_id`
  ).map((row) => ({
    project: row.project,
    environment: row.environment,
    event_id: row.event_id,
    epoch: Number(row.epoch),
    cycle_id: Number(row.cycle_id),
    state: row.state,
  }));
  const cycles = (
    await pg`
      SELECT cycle_id, project, environment, submission_id, cycle_seq, period_start,
        candidate_ms, reserved_events, reserved_bytes, state, sticky_uncertainty,
        fence, attempt_token, lease_expires_at, positive_evidence
      FROM quota.cycles
      WHERE project = ${project} AND environment = ${environment}
      ORDER BY cycle_id`
  ).map((row) => ({
    cycle_id: Number(row.cycle_id),
    project: row.project,
    environment: row.environment,
    submission_id: row.submission_id,
    cycle_seq: Number(row.cycle_seq),
    period_start_ms: toMs(row.period_start),
    candidate_ms: Number(row.candidate_ms),
    reserved_events: Number(row.reserved_events),
    reserved_bytes: Number(row.reserved_bytes),
    state: row.state,
    sticky_uncertainty: Boolean(row.sticky_uncertainty),
    fence: Number(row.fence),
    attempt_token: row.attempt_token ?? null,
    lease_expires_at_ms: toMs(row.lease_expires_at),
    positive_evidence: Boolean(row.positive_evidence),
  }));
  const attempts = (
    await pg`
      SELECT c.project, c.environment, a.cycle_id, a.fence, a.attempt_token, a.outcome,
        a.positive_evidence, a.updated_at
      FROM quota.attempts AS a
      JOIN quota.cycles AS c ON c.cycle_id = a.cycle_id
      WHERE c.project = ${project} AND c.environment = ${environment}
      ORDER BY a.cycle_id, a.fence`
  ).map((row) => ({
    cycle_id: Number(row.cycle_id),
    fence: Number(row.fence),
    attempt_token: row.attempt_token,
    outcome: row.outcome,
    positive_evidence: Boolean(row.positive_evidence),
    updated_at_ms: toMs(row.updated_at),
  }));
  const stores = (
    await pg`
      SELECT project, environment, event_id::text AS event_id, payload, admitted_at_ms,
        processed_at_ms
      FROM quota.event_store
      WHERE project = ${project} AND environment = ${environment}
      ORDER BY event_id`
  ).map((row) => ({
    project: row.project,
    environment: row.environment,
    event_id: row.event_id,
    payload: row.payload,
    admitted_at_ms: Number(row.admitted_at_ms),
    processed_at_ms: Number(row.processed_at_ms),
  }));
  const usage = (
    await pg`
      SELECT project, period_start, reserved_events, reserved_bytes
      FROM quota.project_usage
      WHERE project = ${project}
      ORDER BY period_start`
  ).map((row) => ({
    period_start_ms: toMs(row.period_start),
    reserved_events: Number(row.reserved_events),
    reserved_bytes: Number(row.reserved_bytes),
  }));
  const scopeRowsNormalized = scopeRows.map((row) => ({
    project: row.project,
    environment: row.environment,
    is_open: Boolean(row.is_open),
    required_key_versions: normalizeIntArray(row.required_key_versions),
  }));
  const retiredNormalized = retired.map((row) => ({
    project: row.project,
    environment: row.environment,
    barrier_revision: Number(row.barrier_revision),
    reason: row.reason,
  }));
  const digest = digestRow.digest;
  const signature = sha256Json({
    project,
    environment,
    scope: scopeRowsNormalized,
    retired: retiredNormalized,
    digest,
    identities,
    links,
    cycles,
    attempts,
    stores,
    usage,
  });
  return {
    project,
    environment,
    scopeRows: scopeRowsNormalized,
    retired: retiredNormalized,
    faults,
    projectFaults,
    digest,
    identities,
    links,
    cycles,
    attempts,
    stores,
    usage,
    counts: {
      identities: identities.length,
      links: links.length,
      cycles: cycles.length,
      attempts: attempts.length,
      event_store: stores.length,
      usageRows: usage.length,
      retired: retiredNormalized.length,
    },
    signature,
  };
}

async function pgAlertsSnapshot(pg) {
  const rows = await pg`
    SELECT id, organization_id, project_id, environment, rule_id, rule_revision,
      channel_id, idempotency_key, rule_type, source_event_id::text AS source_event_id,
      fingerprint, state, attempt_count, next_attempt_at, lease_owner, lease_expires_at,
      last_error_code, delivered_at
    FROM alert_deliveries
    ORDER BY id`;
  return rows.map((row) => ({
    id: row.id,
    organization_id: row.organization_id,
    project_id: row.project_id,
    environment: row.environment,
    rule_id: row.rule_id,
    rule_revision: Number(row.rule_revision),
    channel_id: row.channel_id,
    idempotency_key: row.idempotency_key,
    rule_type: row.rule_type,
    source_event_id: row.source_event_id,
    fingerprint: row.fingerprint,
    state: row.state,
    attempt_count: Number(row.attempt_count),
    next_attempt_at_ms: toMs(row.next_attempt_at),
    lease_owner: row.lease_owner ?? null,
    lease_expires_at_ms: toMs(row.lease_expires_at),
    last_error_code: row.last_error_code ?? null,
    delivered_at_ms: toMs(row.delivered_at),
  }));
}

async function runAlertWorkerCheck(pg, ch, label) {
  const before = await pgAlertsSnapshot(pg);
  let gatewayCalls = 0;
  let resolverCalls = 0;
  let transportCalls = 0;
  const gatewayDestinations = [];
  const realGateway = new pipeline.NotificationDeliveryGateway({
    publicOrigin: 'https://localhost',
    resolver: async () => {
      resolverCalls += 1;
      throw new Error('resolution must not run for synthetic private IP destinations');
    },
    transport: async () => {
      transportCalls += 1;
      throw new Error('transport must not run during suppressed offline drill');
    },
  });
  const countingGateway = {
    deliver: (secret, payload) => {
      gatewayCalls += 1;
      gatewayDestinations.push(secret.url ?? secret.type);
      return realGateway.deliver(secret, payload);
    },
  };
  const alertWorker = new processor.AlertDeliveryWorker({
    sql: pg,
    clickhouse: ch,
    gateway: countingGateway,
    secrets: new pipeline.NotificationSecretBox(
      fixtures.alerts.secretKeyHex,
      fixtures.alerts.keyVersion,
    ),
    clock: () => Date.parse('2026-12-26T00:00:00.000Z'),
    leaseMs: 60_000,
  });
  const workerResult = await alertWorker.runOnce();
  check(
    `${label} alert worker result`,
    { claimed: 1, delivered: 0, retrying: 0, failed: 1, evaluated: 0, evaluationErrors: 0 },
    workerResult,
  );
  check(`${label} only the enabled private-address channel reaches the gateway`, 1, gatewayCalls);
  check(
    `${label} disabled destination never reaches the gateway`,
    ['https://10.20.30.40/hook'],
    gatewayDestinations,
  );
  check(`${label} private destination never invokes DNS resolver`, 0, resolverCalls);
  check(`${label} outbound transport never invoked`, 0, transportCalls);
  const after = await pgAlertsSnapshot(pg);
  const beforeMap = new Map(before.map((row) => [row.id, row]));
  const afterMap = new Map(after.map((row) => [row.id, row]));
  check(
    `${label} queued disabled alert suppressed with audit`,
    {
      state: 'suppressed',
      attempt_count: 0,
      last_error_code: 'destination_disabled',
      delivered_at_ms: null,
    },
    (({ state, attempt_count, last_error_code, delivered_at_ms }) => ({
      state,
      attempt_count,
      last_error_code,
      delivered_at_ms,
    }))(afterMap.get('dlv_c3_disabled_queued')),
  );
  check(
    `${label} queued private-address alert fails before transport`,
    {
      state: 'failed',
      attempt_count: 1,
      last_error_code: 'private_address',
      delivered_at_ms: null,
    },
    (({ state, attempt_count, last_error_code, delivered_at_ms }) => ({
      state,
      attempt_count,
      last_error_code,
      delivered_at_ms,
    }))(afterMap.get('dlv_c3_private_queued')),
  );
  check(
    `${label} historical delivered alert unchanged`,
    beforeMap.get('dlv_c3_delivered_history'),
    afterMap.get('dlv_c3_delivered_history'),
  );
  check(
    `${label} historical suppressed alert unchanged`,
    beforeMap.get('dlv_c3_suppressed_history'),
    afterMap.get('dlv_c3_suppressed_history'),
  );
  check(
    `${label} operator delivery rollback switch disables external delivery`,
    { enabled: true, projectionEnabled: true, deliveryEnabled: false },
    (({ enabled, projectionEnabled, deliveryEnabled }) => ({
      enabled,
      projectionEnabled,
      deliveryEnabled,
    }))(processor.resolveProcessorAlertingConfig({ SPECTRO_ALERT_DELIVERY_MODE: 'disabled' })),
  );
  return {
    alertsBeforeCount: before.length,
    alertsAfter: after,
    workerResult,
    gatewayCalls,
    gatewayDestinations,
    resolverCalls,
    transportCalls,
  };
}

async function pgRecoveryStateSnapshot(pg) {
  const retention = await pg`
    SELECT singleton, candidate_interval_ms, legacy_cutover_ms, recovery_floor_ms,
      recovery_policy_revision, recovery_policy_minimum
    FROM quota.retention_state ORDER BY singleton`;
  const retired = await pg`
    SELECT project, environment, barrier_revision, reason
    FROM quota.retired_scopes ORDER BY project, environment`;
  const scopes = await pg`
    SELECT project, environment, is_open, required_key_versions
    FROM quota.scope_recovery ORDER BY project, environment`;
  return {
    retention: retention.map((row) => ({
      singleton: Boolean(row.singleton),
      candidate_interval_ms: Number(row.candidate_interval_ms),
      legacy_cutover_ms: Number(row.legacy_cutover_ms),
      recovery_floor_ms: Number(row.recovery_floor_ms),
      recovery_policy_revision: normalizeNumber(row.recovery_policy_revision),
      recovery_policy_minimum: normalizeNumber(row.recovery_policy_minimum),
    })),
    retired: retired.map((row) => ({
      project: row.project,
      environment: row.environment,
      barrier_revision: Number(row.barrier_revision),
      reason: row.reason,
    })),
    scopes: scopes.map((row) => ({
      project: row.project,
      environment: row.environment,
      is_open: Boolean(row.is_open),
      required_key_versions: normalizeIntArray(row.required_key_versions),
    })),
  };
}

// ------------------------- ClickHouse helpers -------------------------

const STORED_COLUMN_QUERY =
  "SELECT name FROM system.columns WHERE database = 'spectro' AND table = 'events_v1' " +
  "AND default_kind NOT IN ('MATERIALIZED', 'ALIAS') ORDER BY position";

async function chQuery(ch, query, queryParams) {
  const result = await ch.query({
    query,
    ...(queryParams === undefined ? {} : { query_params: queryParams }),
    format: 'JSONEachRow',
    clickhouse_settings: { output_format_json_quote_64bit_integers: 1 },
  });
  return result.json();
}

async function chStoredColumns(ch) {
  const rows = await chQuery(ch, STORED_COLUMN_QUERY);
  return rows.map((row) => row.name);
}

async function chCanonicalHash(ch, columns, project, environment) {
  const tuple = columns.map((column) => `\`${column}\``).join(', ');
  const where =
    project === undefined
      ? ''
      : 'WHERE project_id = {project:String} AND environment = {environment:String}';
  const rows = await chQuery(
    ch,
    `SELECT toJSONString(tuple(${tuple})) AS row FROM spectro.events_v1 FINAL
     ${where} ORDER BY row`,
    project === undefined ? undefined : { project, environment },
  );
  const lines = rows.map((row) => row.row);
  return { count: lines.length, hash: sha256(lines.join('\n')) };
}

async function chLogicalRows(ch) {
  const rows = await chQuery(
    ch,
    `SELECT event_id, event_version, event_type, event_name, timestamp_ms,
      envelope_sent_at_ms, admitted_at_ms, processed_at_ms, processing_version,
      project_id, environment, sdk_name, sdk_version, session_id, user_id,
      anonymous_id, page_id, page_url, page_path, release_version, trace_id, tags,
      error_fingerprint, fingerprint_version, symbolication_status,
      selected_artifact_id, symbolicated_frames_json, context_json, payload_json
     FROM spectro.events_v1 FINAL
     ORDER BY project_id, environment, event_id`,
  );
  return rows.map((row) => ({
    event_id: row.event_id,
    event_version: Number(row.event_version),
    event_type: row.event_type,
    event_name: row.event_name,
    timestamp_ms: Number(row.timestamp_ms),
    envelope_sent_at_ms: Number(row.envelope_sent_at_ms),
    admitted_at_ms: Number(row.admitted_at_ms),
    processed_at_ms: Number(row.processed_at_ms),
    processing_version: Number(row.processing_version),
    project_id: row.project_id,
    environment: row.environment,
    sdk_name: row.sdk_name,
    sdk_version: row.sdk_version,
    session_id: row.session_id,
    user_id: row.user_id,
    anonymous_id: row.anonymous_id,
    page_id: row.page_id,
    page_url: row.page_url,
    page_path: row.page_path,
    release_version: row.release_version,
    trace_id: row.trace_id,
    tags: row.tags,
    error_fingerprint: row.error_fingerprint,
    fingerprint_version: Number(row.fingerprint_version),
    symbolication_status: row.symbolication_status,
    selected_artifact_id: row.selected_artifact_id,
    symbolicated_frames_json: row.symbolicated_frames_json,
    context_json: row.context_json,
    payload_json: row.payload_json,
  }));
}

async function chPhysicalCount(ch, project, environment) {
  const rows =
    project === undefined
      ? await chQuery(ch, 'SELECT count() AS count FROM spectro.events_v1')
      : await chQuery(
          ch,
          `SELECT count() AS count FROM spectro.events_v1
           WHERE project_id = {project:String} AND environment = {environment:String}`,
          { project, environment },
        );
  return Number(rows[0]?.count ?? 0);
}

async function chVisibleEventIds(ch, project, environment, effectiveNowMs) {
  const rows = await chQuery(
    ch,
    `SELECT event_id
     FROM spectro.events_v1 FINAL
     WHERE project_id = {project:String} AND environment = {environment:String}
       AND (CASE WHEN admitted_at_ms = 0 THEN ${Number(C.legacyCutoverMs)}
            ELSE admitted_at_ms END) + ${Number(C.retentionMs)} > ${Number(effectiveNowMs)}
     ORDER BY event_id`,
    { project, environment },
  );
  return rows.map((row) => row.event_id);
}

// ---------------------------- NATS helpers ----------------------------

function storedHeaderValue(stored, key) {
  const header = stored.header;
  if (!header || typeof header.get !== 'function') return undefined;
  return header.get(key);
}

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
    const headers = {};
    const envelopeId = storedHeaderValue(stored, pipeline.ENVELOPE_ID_HEADER);
    const admittedAtHeader = storedHeaderValue(stored, pipeline.ADMITTED_AT_HEADER);
    if (envelopeId !== undefined) headers[pipeline.ENVELOPE_ID_HEADER] = String(envelopeId);
    if (admittedAtHeader !== undefined)
      headers[pipeline.ADMITTED_AT_HEADER] = String(admittedAtHeader);
    const dataBuffer = Buffer.from(stored.data);
    const dataHash = sha256(dataBuffer);
    const headerPairs = Object.entries(headers)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${key}:${value}`)
      .join('\n');
    const messageHash = sha256(
      `seq=${stored.seq}\nsubject=${stored.subject}\n${headerPairs}\ndata=${dataHash}`,
    );
    let decoded;
    let decodeError;
    try {
      const admittedAt = Number(headers[pipeline.ADMITTED_AT_HEADER]);
      decoded = pipeline.decodeAdmittedEnvelope(new Uint8Array(stored.data), {
        envelopeId: headers[pipeline.ENVELOPE_ID_HEADER],
        admittedAt,
      });
    } catch (error) {
      decodeError = error instanceof Error ? error.message : String(error);
    }
    const events = decoded?.envelope.items.map((item) => item.payload) ?? [];
    const scopes = new Set(
      events.map((event) => scopeKey(event.context.project.id, event.context.environment)),
    );
    const attributedScope = scopes.size === 1 ? [...scopes][0] : undefined;
    messages.push({
      seq: stored.seq,
      subject: stored.subject,
      headers,
      dataHash,
      messageHash,
      decodeError,
      envelopeId: decoded?.envelopeId,
      admittedAt: decoded?.admittedAt,
      events,
      scopes: [...scopes],
      scopeKey: attributedScope,
      dataBase64: dataBuffer.toString('base64'),
    });
  }
  const streamState = {
    messages: stream.state.messages,
    bytes: stream.state.bytes,
    first_seq: stream.state.first_seq,
    last_seq: stream.state.last_seq,
    last_ts: stream.state.last_ts,
    deleted: stream.state.deleted ?? null,
    lost: stream.state.lost ?? null,
  };
  const consumerState = consumer
    ? {
        name: consumer.name,
        num_pending: consumer.num_pending,
        num_ack_pending: consumer.num_ack_pending,
        num_redelivered: consumer.num_redelivered,
        delivered_stream_seq: consumer.delivered.stream_seq,
        ack_floor_stream_seq: consumer.ack_floor.stream_seq,
        ack_policy: consumer.config.ack_policy,
        deliver_policy: consumer.config.deliver_policy,
        max_deliver: consumer.config.max_deliver,
        ack_wait: consumer.config.ack_wait,
      }
    : null;
  return {
    streamState,
    consumerState,
    pipelineSnapshot: pipelineSnapshot ?? null,
    messages: messages.toSorted((left, right) => left.seq - right.seq),
  };
}

function brokerMessageMetadata(capture) {
  return capture.messages.map((message) => ({
    seq: message.seq,
    subject: message.subject,
    headers: message.headers,
    dataHash: message.dataHash,
    messageHash: message.messageHash,
    envelopeId: message.envelopeId ?? null,
    admittedAt: message.admittedAt ?? null,
    scopeKey: message.scopeKey ?? null,
    eventIds: message.events.map((event) => event.id),
    scopes: message.scopes,
  }));
}

function brokerScopeDigest(messages) {
  return sha256Json(
    messages
      .map(({ seq, messageHash }) => ({ seq, messageHash }))
      .toSorted((left, right) => left.seq - right.seq),
  );
}

function brokerStateSummary(capture) {
  return {
    streamState: capture.streamState,
    consumerState: capture.consumerState,
    pipelineSnapshot: capture.pipelineSnapshot,
  };
}

async function jsApi(nc, subject, value) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const reply = await nc.request(subject, encoder.encode(JSON.stringify(value)), {
    timeout: 10_000,
  });
  const parsed = JSON.parse(decoder.decode(reply.data));
  if (parsed.error) throw new Error(`JetStream API error: ${JSON.stringify(parsed.error)}`);
  return parsed;
}

async function snapshotStream(nc) {
  const inbox = createInbox();
  const subscription = nc.subscribe(inbox);
  const chunks = [];
  const timer = setTimeout(() => subscription.unsubscribe(), 15_000);
  const receive = (async () => {
    for await (const message of subscription) {
      if (message.reply) nc.publish(message.reply);
      if (message.data.length === 0) {
        subscription.unsubscribe();
        return;
      }
      chunks.push(Buffer.from(message.data));
    }
    throw new Error('JetStream snapshot ended without EOF');
  })();
  let snapshot;
  try {
    snapshot = await jsApi(nc, `$JS.API.STREAM.SNAPSHOT.${pipeline.ADMITTED_STREAM}`, {
      deliver_subject: inbox,
      chunk_size: 1024,
      no_consumers: false,
      jsck: true,
    });
    await receive;
  } finally {
    clearTimeout(timer);
    subscription.unsubscribe();
  }
  const archive = Buffer.concat(chunks);
  assert(archive.length > 0, 'JetStream snapshot archive must not be empty');
  return {
    archiveBase64: archive.toString('base64'),
    bytes: archive.length,
    sha256: sha256(archive),
    config: snapshot.config,
    state: snapshot.state,
  };
}

async function restoreStream(nc, archive, snapshotMeta) {
  const decoder = new TextDecoder();
  const restore = await jsApi(nc, `$JS.API.STREAM.RESTORE.${pipeline.ADMITTED_STREAM}`, {
    config: snapshotMeta.config,
    state: snapshotMeta.state,
  });
  assert(restore.deliver_subject, 'JetStream restore did not return a delivery subject');
  for (let offset = 0; offset < archive.length; offset += 1024) {
    const reply = await nc.request(
      restore.deliver_subject,
      archive.subarray(offset, offset + 1024),
      { timeout: 10_000 },
    );
    if (reply.data.length > 0) {
      const response = JSON.parse(decoder.decode(reply.data));
      assert(!response.error, `JetStream restore chunk failed: ${JSON.stringify(response)}`);
    }
  }
  const completedReply = await nc.request(restore.deliver_subject, new Uint8Array(), {
    timeout: 10_000,
  });
  const completed = JSON.parse(decoder.decode(completedReply.data));
  assert(!completed.error, `JetStream restore failed: ${JSON.stringify(completed)}`);
}

// ------------------------- Fixture / seed flows -------------------------

async function seedAlertControlPlane(pg) {
  const alerts = fixtures.alerts;
  await pg.begin(async (tx) => {
    await tx`
      INSERT INTO console_users (id, email)
      VALUES (${alerts.userId}, 'c3-offline-synthetic@example.invalid')
      ON CONFLICT (id) DO NOTHING`;
    await tx`
      INSERT INTO organizations (id, name)
      VALUES (${alerts.organizationId}, 'Synthetic C3 Offline')
      ON CONFLICT (id) DO NOTHING`;
    await tx`
      INSERT INTO organization_memberships (organization_id, user_id, role)
      VALUES (${alerts.organizationId}, ${alerts.userId}, 'owner')
      ON CONFLICT (organization_id, user_id) DO NOTHING`;
    for (const scope of SCOPE_LIST) {
      await tx`
        INSERT INTO projects (id, organization_id, name)
        VALUES (${scope.project}, ${alerts.organizationId}, ${`Synthetic ${scope.project}`})
        ON CONFLICT (id) DO NOTHING`;
      await tx`
        INSERT INTO project_environments (project_id, name)
        VALUES (${scope.project}, ${scope.environment})
        ON CONFLICT (project_id, name) DO NOTHING`;
    }
    for (const channel of alerts.channels) {
      await tx`
        INSERT INTO notification_channels (
          id, organization_id, project_id, environment, type, label, destination_hint,
          encrypted_secret, secret_nonce, secret_authentication_tag, secret_key_version,
          enabled, revision, created_by
        ) VALUES (
          ${channel.id}, ${channel.organizationId}, ${channel.projectId}, ${channel.environment},
          ${channel.type}, ${channel.label}, ${channel.destinationHint},
          ${Buffer.from(channel.ciphertextHex, 'hex')}, ${Buffer.from(channel.nonceHex, 'hex')},
          ${Buffer.from(channel.authenticationTagHex, 'hex')}, ${alerts.keyVersion},
          ${channel.enabled}, ${channel.revision}, ${channel.createdBy}
        )`;
    }
    for (const rule of alerts.rules) {
      await tx`
        INSERT INTO alert_rules (
          id, organization_id, project_id, environment, type, label, config_json,
          enabled, revision, created_by
        ) VALUES (
          ${rule.id}, ${rule.organizationId}, ${rule.projectId}, ${rule.environment},
          ${rule.type}, ${rule.label}, ${tx.json(rule.config)}, ${rule.enabled},
          ${rule.revision}, ${rule.createdBy}
        )`;
    }
    for (const attachment of alerts.ruleChannels) {
      await tx`
        INSERT INTO alert_rule_channels (rule_id, channel_id, project_id, environment)
        VALUES (${attachment.ruleId}, ${attachment.channelId}, ${attachment.projectId}, ${attachment.environment})`;
    }
    for (const delivery of alerts.deliveries) {
      await tx`
        INSERT INTO alert_deliveries (
          id, organization_id, project_id, environment, rule_id, rule_revision, channel_id,
          idempotency_key, rule_type, source_event_id, fingerprint, payload_json, state,
          attempt_count, next_attempt_at, delivered_at, last_error_code
        ) VALUES (
          ${delivery.id}, ${delivery.organizationId}, ${delivery.projectId}, ${delivery.environment},
          ${delivery.ruleId}, ${delivery.ruleRevision}, ${delivery.channelId},
          ${delivery.idempotencyKey}, ${delivery.ruleType}, ${delivery.sourceEventId}::uuid,
          ${delivery.fingerprint}, ${tx.json(delivery.payload)}, ${delivery.state},
          ${delivery.attemptCount}, ${delivery.nextAttemptAt}::timestamptz,
          ${delivery.deliveredAt}::timestamptz, ${delivery.lastErrorCode}
        )`;
    }
  });
}

async function seedQuota(pg) {
  await pg`
    INSERT INTO quota.retention_state (singleton, legacy_cutover_ms, recovery_floor_ms)
    VALUES (true, ${C.legacyCutoverMs}::bigint, 0::bigint)`;
  await pg`SELECT quota.add_policy('prj_c3_alpha', 100000, 262144000, 1)`;
  await pg`SELECT quota.add_policy('prj_c3_beta', 100000, 262144000, 2)`;
  await pg`SELECT quota.add_policy('prj_c3_retired', 100000, 262144000, 2)`;
  for (const scope of SCOPE_LIST) {
    await pg`SELECT quota.add_key(${scope.keyId}, ${scope.project}, ${scope.environment})`;
  }
  await pg`UPDATE quota.scope_recovery SET is_open = true`;
}

async function admitConfirm(pg, name, admitAtMs, leaseMs, confirmAtMs) {
  const admitted = await admitFixture(pg, name, admitAtMs, leaseMs);
  check(`${name} admitted as owner`, 'owner', admitted.status);
  check(`${name} candidate matches admission time`, admitAtMs, admitted.candidate_ms);
  const confirmed = await finishAttempt(
    pg,
    admitted.cycle,
    admitted.fence,
    admitted.token,
    'ack',
    confirmAtMs,
  );
  check(`${name} confirmed`, 'confirmed', confirmed.status);
  return admitted;
}

async function publishAndConsumeAck(nc, envelope, clockMs) {
  const sink = new pipeline.JetStreamAdmissionSink(nc, () => clockMs);
  await sink.append(envelope);
  const source = await pipeline.JetStreamAdmissionSource.create(nc);
  const delivery = await source.next(5_000);
  assert(delivery, 'Expected an admitted envelope delivery from JetStream');
  check(
    `delivery envelope identity for sentAt ${envelope.sentAt}`,
    pipeline.createEnvelopeId(envelope),
    delivery.admitted.envelopeId,
  );
  check(
    `delivery admitted-at header for sentAt ${envelope.sentAt}`,
    clockMs,
    delivery.admitted.admittedAt,
  );
  return delivery;
}

async function sourceSetupEarly(pg, ch, nc) {
  await seedAlertControlPlane(pg);
  await seedQuota(pg);
  await pipeline.ensureJetStreamPipeline(nc);

  // 1. ap_old_v1: admitted at base, confirmed, processed, published and acked.
  await admitConfirm(pg, 'ap_old_v1', C.baseMs, 60_000, C.baseMs + 1_000);
  const apOld = fixtures.events.ap_old_v1;
  const apOldProcess = await processorSafe(pg, 'ap_old_v1', C.baseMs + 1_000);
  check('ap_old prototype processed', { processed: 1, skipped: 0 }, apOldProcess);
  const apOldDelivery = await publishAndConsumeAck(nc, apOld.envelope, C.baseMs);
  const apOldRealProcessor = new processor.EventProcessor(
    new processor.ClickHouseProcessedEventWriter(ch),
    () => C.baseMs + 1_000,
  );
  await apOldRealProcessor.process(apOldDelivery.admitted.envelope, { admittedAt: C.baseMs });
  apOldDelivery.acknowledge();
  await delay(50);

  // 2. ap_legacy: pre-migration identity with admitted_at_ms = 0, never backfilled.
  const apLegacy = fixtures.events.ap_legacy;
  await pg`
    INSERT INTO quota.event_index (
      project, environment, event_id, digest, digest_key_version, epoch, first_ms, state
    ) VALUES (
      ${apLegacy.project}, ${apLegacy.environment}, ${apLegacy.eventId}::uuid,
      ${apLegacy.eventDigests[1]}, 1, 0, 0, 'confirmed'
    )`;
  const legacyPrototype = await processorSafe(pg, 'ap_legacy', C.baseMs + 2_000);
  check('legacy prototype processed', { processed: 1, skipped: 0 }, legacyPrototype);
  const legacyRealProcessor = new processor.EventProcessor(
    new processor.ClickHouseProcessedEventWriter(ch),
    () => C.baseMs + 2_000,
  );
  await legacyRealProcessor.process(apLegacy.envelope, {});
  await delay(50);

  // 3-5. bp_old_v2, bp_new_v2, rt_event_v2: processed and acked before early export.
  for (const name of ['bp_old_v2', 'bp_new_v2', 'rt_event_v2']) {
    const schedule = fixtures.schedule[name];
    await admitConfirm(pg, name, schedule.admitAtMs, schedule.leaseMs, schedule.confirmAtMs);
    const prototypeResult = await processorSafe(pg, name, schedule.processAtMs);
    check(`${name} prototype processed`, { processed: 1, skipped: 0 }, prototypeResult);
    const fixture = fixtures.events[name];
    const delivery = await publishAndConsumeAck(nc, fixture.envelope, schedule.publishAtMs);
    const realProcessor = new processor.EventProcessor(
      new processor.ClickHouseProcessedEventWriter(ch),
      () => schedule.processAtMs,
    );
    await realProcessor.process(delivery.admitted.envelope, {
      admittedAt: schedule.admitAtMs,
    });
    delivery.acknowledge();
    await delay(50);
  }

  const chRowsEarly = await chLogicalRows(ch);
  check('early ClickHouse logical row count', 5, chRowsEarly.length);
  check(
    'early ClickHouse excludes ap_new_existing_v2',
    false,
    chRowsEarly.some((row) => row.event_id === fixtures.events.ap_new_existing_v2.eventId),
  );
  const earlyBroker = await captureBroker(nc);
  check(
    'early broker stream is empty after acknowledged deliveries',
    0,
    earlyBroker.streamState.messages,
  );
  check('early broker pending is zero', 0, earlyBroker.consumerState.num_pending);
  check('early broker ack-pending is zero', 0, earlyBroker.consumerState.num_ack_pending);
  evidence.early = {
    clickHouseLogicalRows: chRowsEarly.length,
    broker: brokerStateSummary(earlyBroker),
  };
}

async function sourceSetupFinal(pg, ch, nc) {
  await pipeline.ensureJetStreamPipeline(nc);
  await pg`UPDATE quota.policies SET current_digest_version = 2 WHERE project = 'prj_c3_alpha'`;

  // 6. ap_new_existing_v2: v2 unexpired control event processed pre-cut.
  const scheduleExisting = fixtures.schedule.ap_new_existing_v2;
  await admitConfirm(
    pg,
    'ap_new_existing_v2',
    scheduleExisting.admitAtMs,
    scheduleExisting.leaseMs,
    scheduleExisting.confirmAtMs,
  );
  const existingPrototype = await processorSafe(
    pg,
    'ap_new_existing_v2',
    scheduleExisting.processAtMs,
  );
  check('ap_new_existing prototype processed', { processed: 1, skipped: 0 }, existingPrototype);
  const existingFixture = fixtures.events.ap_new_existing_v2;
  const existingDelivery = await publishAndConsumeAck(
    nc,
    existingFixture.envelope,
    scheduleExisting.publishAtMs,
  );
  const existingRealProcessor = new processor.EventProcessor(
    new processor.ClickHouseProcessedEventWriter(ch),
    () => scheduleExisting.processAtMs,
  );
  await existingRealProcessor.process(existingDelivery.admitted.envelope, {
    admittedAt: scheduleExisting.admitAtMs,
  });
  existingDelivery.acknowledge();
  await delay(50);

  // 7. ap_new_pending_v2: confirmed and published, but not processed or delivered pre-cut.
  const schedulePending = fixtures.schedule.ap_new_pending_v2;
  await admitConfirm(
    pg,
    'ap_new_pending_v2',
    schedulePending.admitAtMs,
    schedulePending.leaseMs,
    schedulePending.confirmAtMs,
  );

  // 8. ap_hold_publishing: active publishing lease, no broker or ClickHouse row.
  const scheduleHoldPublishing = fixtures.schedule.ap_hold_publishing;
  const holdPublishing = await admitFixture(
    pg,
    'ap_hold_publishing',
    scheduleHoldPublishing.admitAtMs,
    scheduleHoldPublishing.leaseMs,
  );
  check('ap_hold_publishing admitted', 'owner', holdPublishing.status);
  check(
    'ap_hold_publishing candidate preserved',
    scheduleHoldPublishing.admitAtMs,
    holdPublishing.candidate_ms,
  );

  // 9. ap_hold_uncertain_broker: lease takeover leaves sticky uncertainty; broker pending.
  const scheduleHoldBroker = fixtures.schedule.ap_hold_uncertain_broker;
  const brokerFirst = await admitFixture(
    pg,
    'ap_hold_uncertain_broker',
    scheduleHoldBroker.admitAtMs,
    scheduleHoldBroker.leaseMs,
  );
  check('ap_hold_uncertain_broker first attempt owner', 'owner', brokerFirst.status);
  const brokerTakeover = await admitFixture(
    pg,
    'ap_hold_uncertain_broker',
    scheduleHoldBroker.takeoverAtMs,
    scheduleHoldBroker.takeoverLeaseMs,
  );
  check('ap_hold_uncertain_broker takeover owner', 'owner', brokerTakeover.status);
  check('ap_hold_uncertain_broker fence increments', 2, brokerTakeover.fence);
  check(
    'ap_hold_uncertain_broker takeover preserves candidate',
    scheduleHoldBroker.admitAtMs,
    brokerTakeover.candidate_ms,
  );

  // 10. ap_hold_uncertain_absent: takeover then explicit uncertain callback; no stores written.
  const scheduleHoldAbsent = fixtures.schedule.ap_hold_uncertain_absent;
  const absentFirst = await admitFixture(
    pg,
    'ap_hold_uncertain_absent',
    scheduleHoldAbsent.admitAtMs,
    scheduleHoldAbsent.leaseMs,
  );
  check('ap_hold_uncertain_absent first attempt owner', 'owner', absentFirst.status);
  const absentTakeover = await admitFixture(
    pg,
    'ap_hold_uncertain_absent',
    scheduleHoldAbsent.takeoverAtMs,
    scheduleHoldAbsent.takeoverLeaseMs,
  );
  check('ap_hold_uncertain_absent takeover owner', 'owner', absentTakeover.status);
  check('ap_hold_uncertain_absent fence increments', 2, absentTakeover.fence);
  const absentFinish = await finishAttempt(
    pg,
    absentFirst.cycle,
    absentTakeover.fence,
    absentTakeover.token,
    'uncertain',
    scheduleHoldAbsent.finishUncertainAtMs,
  );
  check('ap_hold_uncertain_absent finish remains uncertain', 'uncertain', absentFinish.status);

  // Broker ordering: old replay is delivered and left ack-pending; then two pending messages.
  const sink = new pipeline.JetStreamAdmissionSink(nc, () => C.nowMs - 1_000);
  await sink.append(fixtures.events.ap_old_replay.envelope);
  const source = await pipeline.JetStreamAdmissionSource.create(nc);
  const replayDelivery = await source.next(5_000);
  assert(replayDelivery, 'Expected old replay delivery to become ack-pending');
  check(
    'old replay envelope identity',
    pipeline.createEnvelopeId(fixtures.events.ap_old_replay.envelope),
    replayDelivery.admitted.envelopeId,
  );
  check(
    'old replay carries a new retry admission header',
    C.nowMs - 1_000,
    replayDelivery.admitted.admittedAt,
  );

  const pendingSink = new pipeline.JetStreamAdmissionSink(nc, () => C.nowMs - 5_000);
  await pendingSink.append(fixtures.events.ap_new_pending_v2.envelope);
  const holdBrokerSink = new pipeline.JetStreamAdmissionSink(
    nc,
    () => scheduleHoldBroker.admitAtMs,
  );
  await holdBrokerSink.append(fixtures.events.ap_hold_uncertain_broker.envelope);

  const broker = await captureBroker(nc);
  check('broker stored messages before cut', 3, broker.streamState.messages);
  check('broker pending before cut', 2, broker.consumerState.num_pending);
  check('broker ack-pending before cut', 1, broker.consumerState.num_ack_pending);
  check('broker delivered sequence before cut', 6, broker.consumerState.delivered_stream_seq);
  check('broker ack floor before cut', 5, broker.consumerState.ack_floor_stream_seq);
  evidence.preCutBroker = brokerStateSummary(broker);

  // Apply the authenticated independent recovery policy: all scopes closed and floor set.
  const applied = await pg`
    SELECT quota.apply_recovery_policy(
      ${fixtures.policy.currentPolicy.text}, ${fixtures.policy.currentPolicy.signature},
      ${fixtures.publicDummyKeys.policy}, ${C.minimumTrustedRevision}::bigint
    ) AS revision`;
  check('current recovery policy applied at cut', 2, Number(applied[0].revision));
  const closedScopes = await pg`
    SELECT count(*)::int AS total, (count(*) FILTER (WHERE is_open))::int AS open
    FROM quota.scope_recovery`;
  check('all cut scopes closed before checkpoint', { total: 3, open: 0 }, closedScopes[0]);
  const retiredRows = await pg`
    SELECT project, environment, barrier_revision, reason FROM quota.retired_scopes`;
  check('retired scope barrier recorded', 1, retiredRows.length);
  check('retired scope barrier revision', 2, Number(retiredRows[0].barrier_revision));
  check('retired scope barrier reason', 'scope_retirement', retiredRows[0].reason);

  // Quiesce verification: no consumer changes after policy.
  const finalCapture = await captureBroker(nc);
  check('broker state stable across policy application', 3, finalCapture.streamState.messages);
  check(
    'broker ack-pending stable across policy application',
    1,
    finalCapture.consumerState.num_ack_pending,
  );

  const chRows = await chLogicalRows(ch);
  check('final ClickHouse logical row count', 6, chRows.length);
  const pgRows = await pgScopeRecord(pg, 'prj_c3_alpha', 'production');
  check(
    'final PG alpha counts',
    {
      identities: 7,
      links: 6,
      cycles: 6,
      attempts: 8,
      event_store: 3,
      usageRows: 1,
      retired: 0,
    },
    pgRows.counts,
  );
  const betaRows = await pgScopeRecord(pg, 'prj_c3_beta', 'production');
  check(
    'final PG beta counts',
    {
      identities: 2,
      links: 2,
      cycles: 2,
      attempts: 2,
      event_store: 2,
      usageRows: 1,
      retired: 0,
    },
    betaRows.counts,
  );
  const retiredScopeRows = await pgScopeRecord(pg, 'prj_c3_retired', 'production');
  check(
    'final PG retired counts',
    {
      identities: 1,
      links: 1,
      cycles: 1,
      attempts: 1,
      event_store: 1,
      usageRows: 1,
      retired: 1,
    },
    retiredScopeRows.counts,
  );
  evidence.final = {
    clickHouseLogicalRows: chRows.length,
    alpha: pgRows.counts,
    beta: betaRows.counts,
    retired: retiredScopeRows.counts,
    broker: brokerStateSummary(finalCapture),
  };
}

// ------------------------- Snapshot / manifest data -------------------------

async function sourceSnapshot(pg, ch, nc) {
  const columns = await chStoredColumns(ch);
  const chRows = await chLogicalRows(ch);
  const physicalCount = await chPhysicalCount(ch);
  const scopeManifest = {};
  for (const scope of SCOPE_LIST) {
    const scopeRecord = await pgScopeRecord(pg, scope.project, scope.environment);
    check(`${scope.key} has no scope integrity faults at cut`, [], scopeRecord.faults);
    check(`${scope.key} has no project integrity faults at cut`, [], scopeRecord.projectFaults);
    const chCanonical = await chCanonicalHash(ch, columns, scope.project, scope.environment);
    const chAnchors = chRows
      .filter((row) => row.project_id === scope.project && row.environment === scope.environment)
      .map((row) => ({
        event_id: row.event_id,
        admitted_at_ms: row.admitted_at_ms,
        processed_at_ms: row.processed_at_ms,
      }));
    check(
      `${scope.key} ClickHouse canonical count equals logical rows`,
      chAnchors.length,
      chCanonical.count,
    );
    scopeManifest[scope.key] = {
      project: scope.project,
      environment: scope.environment,
      pgSignature: scopeRecord.signature,
      pgDigest: scopeRecord.digest,
      retired: scopeRecord.retired,
      requiredKeyVersions:
        scopeRecord.scopeRows.length === 1 ? scopeRecord.scopeRows[0].required_key_versions : [],
      counts: scopeRecord.counts,
      identities: scopeRecord.identities.map((identity) => ({
        event_id: identity.event_id,
        digest: identity.digest,
        digest_key_version: identity.digest_key_version,
        epoch: identity.epoch,
        first_ms: identity.first_ms,
        state: identity.state,
        tombstone: identity.tombstone,
        tombstone_ms: identity.tombstone_ms,
      })),
      usage: scopeRecord.usage,
      cycles: scopeRecord.cycles.map((cycle) => ({
        cycle_id: cycle.cycle_id,
        submission_id: cycle.submission_id,
        cycle_seq: cycle.cycle_seq,
        period_start_ms: cycle.period_start_ms,
        candidate_ms: cycle.candidate_ms,
        reserved_events: cycle.reserved_events,
        reserved_bytes: cycle.reserved_bytes,
        state: cycle.state,
        sticky_uncertainty: cycle.sticky_uncertainty,
        fence: cycle.fence,
      })),
      chCanonicalSHA256: chCanonical.hash,
      chCount: chCanonical.count,
      chAnchors,
      brokerMessages: [],
      brokerMessagesSHA256: sha256Json([]),
    };
  }
  const chGlobal = await chCanonicalHash(ch, columns);
  check('ClickHouse canonical global count equals logical rows', chRows.length, chGlobal.count);
  const recoveryState = await pgRecoveryStateSnapshot(pg);
  const alerts = await pgAlertsSnapshot(pg);
  for (const delivery of alerts) {
    check(
      `alert delivery ${delivery.id} lease is not active at cut`,
      null,
      delivery.lease_expires_at_ms,
    );
  }
  const [versionRow] = await pg`SELECT current_setting('server_version') AS version`;
  const migrations = (await pg`SELECT name FROM control_plane_migrations ORDER BY name`).map(
    (row) => row.name,
  );
  const [chVersionRow] = await chQuery(ch, 'SELECT version() AS version');
  const [quotaFunctions] = await pg`
    SELECT count(*)::int AS count
    FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname = 'quota'`;
  const [quotaTables] = await pg`
    SELECT count(*)::int AS count
    FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'quota' AND c.relkind IN ('r', 'p')`;

  // Capture the quiesced broker state and its documented snapshot archive.
  const broker = await captureBroker(nc);
  for (const message of broker.messages) {
    check(`broker message ${message.seq} decodes at cut`, undefined, message.decodeError);
    checkTrue(
      `broker message ${message.seq} has a known scope at cut`,
      SCOPE_KEYS.includes(message.scopeKey),
    );
    const manifestScope = scopeManifest[message.scopeKey];
    manifestScope.brokerMessages.push({
      seq: message.seq,
      messageHash: message.messageHash,
      envelopeId: message.envelopeId,
      admittedAt: message.admittedAt,
      eventIds: message.events.map((event) => event.id),
    });
  }
  for (const scope of SCOPE_LIST) {
    const messages = scopeManifest[scope.key].brokerMessages.toSorted(
      (left, right) => left.seq - right.seq,
    );
    scopeManifest[scope.key].brokerMessages = messages;
    scopeManifest[scope.key].brokerMessagesSHA256 = brokerScopeDigest(messages);
  }
  check('broker stored messages at snapshot', 3, broker.streamState.messages);
  check('broker pending at snapshot', 2, broker.consumerState.num_pending);
  check('broker ack-pending at snapshot', 1, broker.consumerState.num_ack_pending);
  const snapshot = await snapshotStream(nc);
  const varzResponse = await fetch(`http://${env.C3_NATS_MONITOR}/varz`);
  const varz = await varzResponse.json();

  evidence.snapshot = {
    postgresVersion: versionRow.version,
    clickHouseVersion: chVersionRow.version,
    natsVersion: varz.version,
    migrations,
    quotaFunctions: quotaFunctions.count,
    quotaTables: quotaTables.count,
    storedColumns: columns,
    physicalCount,
    finalCount: chRows.length,
    chGlobalSHA256: chGlobal.hash,
  };
  return {
    state: {
      toolVersions: {
        postgres: versionRow.version,
        clickhouse: chVersionRow.version,
        nats: varz.version,
      },
      postgres: {
        migrations,
        quotaFunctions: quotaFunctions.count,
        quotaTables: quotaTables.count,
      },
      clickhouse: {
        storedColumns: columns,
        physicalCount,
        finalCount: chRows.length,
        canonicalGlobalSHA256: chGlobal.hash,
      },
      scopes: scopeManifest,
      recoveryState,
      alerts,
      broker: {
        streamState: broker.streamState,
        consumerState: broker.consumerState,
        pipelineSnapshot: broker.pipelineSnapshot,
        messages: brokerMessageMetadata(broker),
      },
      snapshot: {
        bytes: snapshot.bytes,
        sha256: snapshot.sha256,
        meta: { config: snapshot.config, state: snapshot.state },
      },
    },
    archiveBase64: snapshot.archiveBase64,
  };
}

// ------------------------------ Restore ------------------------------

async function restoreCase(pg, ch, nc, caseName) {
  const manifest = JSON.parse(readFileSync(`${CHECKPOINT_DIR}/manifest.json`, 'utf8'));
  const snapshotFile = env.C3_JETSTREAM_SNAPSHOT_FILE ?? 'jetstream.snapshot';
  const snapshotArchive = readFileSync(`${CHECKPOINT_DIR}/${snapshotFile}`);
  const snapshotMeta = env.C3_JETSTREAM_META_FILE
    ? JSON.parse(readFileSync(`${CHECKPOINT_DIR}/${env.C3_JETSTREAM_META_FILE}`, 'utf8'))
    : manifest.stores.jetstream.snapshotMeta;
  const actualArtifacts = JSON.parse(env.C3_ACTUAL_ARTIFACTS ?? '{}');

  await restoreStream(nc, snapshotArchive, snapshotMeta);
  check('synthetic manifest explicitly records unsigned trust', false, manifest.trust?.signed);
  check('synthetic manifest has no signature field', undefined, manifest.signature);

  const [pgVersionRow] = await pg`SELECT current_setting('server_version') AS version`;
  const [chVersionRow] = await chQuery(ch, 'SELECT version() AS version');
  const varzResponse = await fetch(`http://${env.C3_NATS_MONITOR}/varz`);
  const varz = await varzResponse.json();
  check('restored PostgreSQL version', manifest.toolVersions.postgres, pgVersionRow.version);
  check('restored ClickHouse version', manifest.toolVersions.clickhouse, chVersionRow.version);
  check('restored NATS version', manifest.toolVersions.nats, varz.version);
  evidence.versions = {
    postgres: pgVersionRow.version,
    clickhouse: chVersionRow.version,
    nats: varz.version,
  };

  const [ddlRow] = await chQuery(
    ch,
    "SELECT create_table_query FROM system.tables WHERE database = 'spectro' AND name = 'events_v1'",
  );
  const restoredDDL = String(ddlRow?.create_table_query ?? '').trim();
  check(
    'restored ClickHouse schema matches checkpoint DDL hash',
    manifest.stores.clickhouse.schemaSHA256,
    sha256(restoredDDL),
  );

  const globalFaults = [];
  for (const [name, expected] of Object.entries(manifest.stores)) {
    if (expected.sha256 !== undefined && actualArtifacts[name] !== expected.sha256) {
      globalFaults.push(`artifact_hash_mismatch:${name}`);
    }
  }
  const columns = manifest.stores.clickhouse.storedColumns;
  check('restored ClickHouse stored column set', columns, await chStoredColumns(ch));
  if (
    actualArtifacts.clickhouseSchema !== undefined &&
    actualArtifacts.clickhouseSchema !== manifest.stores.clickhouse.schemaSHA256
  ) {
    globalFaults.push('artifact_hash_mismatch:clickhouseSchema');
  }

  // Independent policy and key checks before opening any restored scope.
  // Only key material provisioned in RESTORE_KEYRING is used here.
  const answers = new Map(fixtures.knownAnswers.map((answer) => [answer.version, answer]));
  for (const version of RESTORE_KEY_VERSIONS) {
    const answer = answers.get(version);
    const keyMaterial = RESTORE_KEYRING.get(version);
    check(
      `restore keyring provides digest key version ${version}`,
      true,
      keyMaterial !== undefined,
    );
    const [okRow] = await pg`
      SELECT quota.check_known_answer(
        ${version}::integer, ${answer.input}, ${answer.tag}, ${keyMaterial}
      ) AS ok`;
    check(`known answer passes for available digest key version ${version}`, true, okRow.ok);
  }
  for (const version of [1, 2]) {
    if (RESTORE_KEY_VERSIONS.includes(version)) continue;
    const answer = answers.get(version);
    check(
      `missing digest key version ${version} is absent from restore keyring`,
      false,
      RESTORE_KEYRING.has(version),
    );
    const [nullAnswer] = await pg`
      SELECT quota.check_known_answer(
        ${version}::integer, ${answer.input}, ${answer.tag}, NULL
      ) AS ok`;
    check(
      `missing digest key version ${version} fails known answer with NULL key`,
      false,
      nullAnswer.ok,
    );
    const [wrongAnswer] = await pg`
      SELECT quota.check_known_answer(
        ${version}::integer, ${answer.input}, ${answer.tag}, 'public-wrong-dummy'
      ) AS ok`;
    check(`missing digest key version ${version} rejects wrong key`, false, wrongAnswer.ok);
    const latestKey = RESTORE_KEYRING.get(Math.max(...RESTORE_KEY_VERSIONS));
    if (latestKey !== undefined) {
      const [fallbackAnswer] = await pg`
        SELECT quota.check_known_answer(
          ${version}::integer, ${answer.input}, ${answer.tag}, ${latestKey}
        ) AS ok`;
      check(
        `missing digest key version ${version} rejects latest-key fallback`,
        false,
        fallbackAnswer.ok,
      );
    }
  }
  const [wrongAnswer] = await pg`
    SELECT quota.check_known_answer(
      1::integer, ${answers.get(1).input}, ${answers.get(1).tag}, 'public-wrong-dummy'
    ) AS ok`;
  check('wrong old key fails version-specific known answer', false, wrongAnswer.ok);
  const [missingAnswer] = await pg`
    SELECT quota.check_known_answer(1::integer, ${answers.get(1).input}, ${answers.get(1).tag}, NULL) AS ok`;
  check('missing old key fails version-specific known answer', false, missingAnswer.ok);

  const recoveryBeforePolicy = await pgRecoveryStateSnapshot(pg);
  let staleRejected = false;
  try {
    await pg`
      SELECT quota.apply_recovery_policy(
        ${fixtures.policy.oldPolicy.text}, ${fixtures.policy.oldPolicy.signature},
        ${fixtures.publicDummyKeys.policy}, ${C.minimumTrustedRevision}::bigint
      )`;
  } catch (error) {
    staleRejected = /stale_policy/.test(String(error?.message ?? error));
  }
  check('independently signed old policy below floor is rejected', true, staleRejected);
  check(
    'stale policy rejection leaves recovery state unchanged',
    recoveryBeforePolicy,
    await pgRecoveryStateSnapshot(pg),
  );

  const tamperedText = fixtures.policy.currentPolicy.text.replace('"revision":2', '"revision":3');
  let tamperedRejected = false;
  try {
    await pg`
      SELECT quota.apply_recovery_policy(
        ${tamperedText}, ${fixtures.policy.currentPolicy.signature},
        ${fixtures.publicDummyKeys.policy}, ${C.minimumTrustedRevision}::bigint
      )`;
  } catch (error) {
    tamperedRejected = /policy_authentication_failed/.test(String(error?.message ?? error));
  }
  check('modified current policy fails authentication', true, tamperedRejected);
  check(
    'tampered policy rejection leaves recovery state unchanged',
    recoveryBeforePolicy,
    await pgRecoveryStateSnapshot(pg),
  );

  const [appliedRow] = await pg`
    SELECT quota.apply_recovery_policy(
      ${fixtures.policy.currentPolicy.text}, ${fixtures.policy.currentPolicy.signature},
      ${fixtures.publicDummyKeys.policy}, ${C.minimumTrustedRevision}::bigint
    ) AS revision`;
  check('restored current policy revision', 2, Number(appliedRow.revision));
  const recoveryAfterPolicy = await pgRecoveryStateSnapshot(pg);
  const retention = recoveryAfterPolicy.retention[0];
  checkTrue(
    'restored recovery floor is at least the independent policy floor',
    retention.recovery_floor_ms >= manifest.policy.recoveryFloorMs,
  );
  check(
    'restored recovery floor matches independent floor',
    manifest.policy.recoveryFloorMs,
    retention.recovery_floor_ms,
  );
  check('restored recovery policy revision', 2, retention.recovery_policy_revision);
  check('restored recovery policy minimum revision', 2, retention.recovery_policy_minimum);
  check(
    'all restored scopes closed before recovery checks',
    0,
    recoveryAfterPolicy.scopes.filter((row) => row.is_open).length,
  );

  // Controlled post-restore mutation fixtures (explicit fail-closed corruption controls).
  const mutations = [];
  if (caseName === 'ch_anchor_mismatch') {
    const target = fixtures.events.ap_new_existing_v2;
    await ch.command({
      query: `ALTER TABLE spectro.events_v1
        UPDATE admitted_at_ms = admitted_at_ms + 1
        WHERE project_id = {project:String} AND environment = {environment:String}
          AND event_id = {eventId:String}`,
      query_params: {
        project: target.project,
        environment: target.environment,
        eventId: target.eventId,
      },
      clickhouse_settings: { mutations_sync: 1 },
    });
    const [row] = await chQuery(
      ch,
      `SELECT admitted_at_ms FROM spectro.events_v1 FINAL
       WHERE project_id = {project:String} AND environment = {environment:String}
         AND event_id = {eventId:String}`,
      { project: target.project, environment: target.environment, eventId: target.eventId },
    );
    check(
      'mutation ch_anchor_mismatch applied',
      fixtures.schedule.ap_new_existing_v2.admitAtMs + 1,
      Number(row.admitted_at_ms),
    );
    mutations.push('ch_anchor_mismatch:admitted_at_ms+1');
  }
  if (caseName === 'incomplete_index_missing_identity') {
    const target = fixtures.events.ap_old_v1;
    await pg.begin(async (tx) => {
      await tx`
        DELETE FROM quota.event_links
        WHERE project = ${target.project} AND environment = ${target.environment}
          AND event_id = ${target.eventId}::uuid`;
      await tx`
        DELETE FROM quota.event_index
        WHERE project = ${target.project} AND environment = ${target.environment}
          AND event_id = ${target.eventId}::uuid`;
    });
    mutations.push('incomplete_index_missing_identity:ap_old_v1_identity_and_link_deleted');
  }
  if (caseName === 'broker_unknown_event') {
    const sink = new pipeline.JetStreamAdmissionSink(nc, () => C.nowMs);
    await sink.append(fixtures.events.ap_unknown_event.envelope);
    mutations.push('broker_unknown_event:pending_unknown_event_published');
  }
  if (caseName === 'broker_digest_conflict') {
    const sink = new pipeline.JetStreamAdmissionSink(nc, () => C.nowMs + 1_000);
    await sink.append(fixtures.events.ap_conflict_event.envelope);
    mutations.push('broker_digest_conflict:conflicting_content_published');
  }
  if (caseName === 'hold_state_tampered') {
    const target = fixtures.events.ap_hold_uncertain_absent;
    await pg.begin(async (tx) => {
      await tx`
        UPDATE quota.cycles
        SET state = 'confirmed', attempt_token = NULL, lease_expires_at = NULL
        WHERE project = ${target.project} AND environment = ${target.environment}
          AND submission_id = ${target.submissionId} AND state = 'uncertain'`;
      await tx`
        UPDATE quota.event_index
        SET state = 'confirmed'
        WHERE project = ${target.project} AND environment = ${target.environment}
          AND event_id = ${target.eventId}::uuid`;
    });
    mutations.push('hold_state_tampered:uncertain_hold_flipped_to_confirmed');
  }
  evidence.mutations = mutations;

  // ------------------ Cross-store integrity analysis ------------------
  const chRows = await chLogicalRows(ch);
  const chPhysical = await chPhysicalCount(ch);
  const broker = await captureBroker(nc);
  check(
    'restored broker message list decodes',
    [],
    broker.messages
      .filter((message) => message.decodeError !== undefined)
      .map((message) => message.seq),
  );

  const scopeRecords = {};
  for (const scope of SCOPE_LIST) {
    scopeRecords[scope.key] = await pgScopeRecord(pg, scope.project, scope.environment);
  }
  const chScopesPresent = new Set(chRows.map((row) => scopeKey(row.project_id, row.environment)));
  for (const key of chScopesPresent) {
    if (!SCOPE_KEYS.includes(key)) globalFaults.push(`ch_unknown_scope:${key}`);
  }
  const allScopeRows = await pg`
    SELECT project, environment FROM quota.scope_recovery ORDER BY project, environment`;
  if (allScopeRows.length !== SCOPE_LIST.length) {
    globalFaults.push(`scope_row_count_mismatch:${allScopeRows.length}`);
  }

  // Broker decoded message structure and attributions.
  const brokerScopes = new Set();
  for (const message of broker.messages) {
    if (message.decodeError !== undefined) {
      globalFaults.push(`broker_malformed:${message.seq}`);
      continue;
    }
    if (message.scopes.length !== 1) {
      globalFaults.push(`broker_mixed_or_empty_scope:${message.seq}`);
      continue;
    }
    const key = message.scopes[0];
    if (!SCOPE_KEYS.includes(key)) {
      globalFaults.push(`broker_unknown_scope:${message.seq}:${key}`);
      continue;
    }
    brokerScopes.add(key);
  }
  const brokerMessagesByScope = Object.fromEntries(SCOPE_KEYS.map((key) => [key, []]));
  for (const message of broker.messages) {
    if (message.scopeKey && SCOPE_KEYS.includes(message.scopeKey)) {
      brokerMessagesByScope[message.scopeKey].push({
        seq: message.seq,
        messageHash: message.messageHash,
      });
    }
  }

  const scopeFaults = Object.fromEntries(SCOPE_KEYS.map((key) => [key, []]));
  const scopeKeyFaults = Object.fromEntries(SCOPE_KEYS.map((key) => [key, []]));
  const chCanonicalByScope = {};
  const restoredState = {
    scopes: {},
    chRows,
    chPhysicalCount: chPhysical,
    broker,
  };

  for (const scope of SCOPE_LIST) {
    const key = scope.key;
    const faults = scopeFaults[key];
    const keyFaults = scopeKeyFaults[key];
    const record = scopeRecords[key];
    const expected = manifest.scopes[key];
    restoredState.scopes[key] = record;
    if (!expected) {
      globalFaults.push(`manifest_missing_scope:${key}`);
      continue;
    }
    for (const fault of record.faults) faults.push(`pg_scope_fault:${fault}`);
    for (const fault of record.projectFaults) faults.push(`pg_project_fault:${fault}`);
    if (record.signature !== expected.pgSignature) faults.push('manifest_pg_mismatch');
    const dependencyVersions = await pg`
      SELECT DISTINCT version FROM (
        SELECT digest_key_version AS version FROM quota.event_index
        WHERE project = ${scope.project} AND environment = ${scope.environment}
        UNION
        SELECT digest_key_version AS version FROM quota.submissions
        WHERE project = ${scope.project} AND environment = ${scope.environment}
      ) AS versions ORDER BY version`;
    for (const row of dependencyVersions) {
      const version = Number(row.version);
      if (!RESTORE_KEYRING.has(version)) keyFaults.push(`key_version_unavailable:${version}`);
    }

    const chCanonical = await chCanonicalHash(ch, columns, scope.project, scope.environment);
    chCanonicalByScope[key] = chCanonical;
    if (chCanonical.hash !== expected.chCanonicalSHA256 || chCanonical.count !== expected.chCount) {
      faults.push('manifest_ch_mismatch');
    }

    const scopeChRows = chRows.filter(
      (row) => row.project_id === scope.project && row.environment === scope.environment,
    );
    const identitiesById = new Map(
      record.identities.map((identity) => [identity.event_id, identity]),
    );
    const storesById = new Map(record.stores.map((store) => [store.event_id, store]));
    const chById = new Map(scopeChRows.map((row) => [row.event_id, row]));

    for (const expectedAnchor of expected.chAnchors) {
      const row = chById.get(expectedAnchor.event_id);
      if (
        row === undefined ||
        row.admitted_at_ms !== expectedAnchor.admitted_at_ms ||
        row.processed_at_ms !== expectedAnchor.processed_at_ms
      ) {
        faults.push(`manifest_ch_anchor_mismatch:${expectedAnchor.event_id}`);
      }
    }
    for (const row of scopeChRows) {
      const identity = identitiesById.get(row.event_id);
      if (identity === undefined) {
        faults.push(`ch_event_without_identity:${row.event_id}`);
      } else if (identity.first_ms !== row.admitted_at_ms) {
        faults.push(`ch_anchor_mismatch:${row.event_id}`);
      }
      const primary = primaryFixtureForEvent(scope.project, scope.environment, row.event_id);
      if (primary === undefined) {
        faults.push(`ch_unknown_event:${row.event_id}`);
      } else {
        const expectedContext = stableStringify(primary.fixture.event.context);
        const expectedPayload = stableStringify(primary.fixture.event.payload);
        let contextMatches = false;
        let payloadMatches = false;
        try {
          contextMatches = stableStringify(JSON.parse(row.context_json)) === expectedContext;
          payloadMatches = stableStringify(JSON.parse(row.payload_json)) === expectedPayload;
        } catch {
          contextMatches = false;
          payloadMatches = false;
        }
        if (!contextMatches || !payloadMatches) {
          faults.push(`ch_event_content_mismatch:${row.event_id}`);
        }
      }
    }
    for (const store of record.stores) {
      const row = chById.get(store.event_id);
      if (row === undefined) {
        faults.push(`ch_store_missing:${store.event_id}`);
      } else {
        if (store.admitted_at_ms !== row.admitted_at_ms) {
          faults.push(`store_ch_anchor_mismatch:${store.event_id}`);
        }
        const identity = identitiesById.get(store.event_id);
        if (identity !== undefined && identity.first_ms !== store.admitted_at_ms) {
          faults.push(`store_identity_anchor_mismatch:${store.event_id}`);
        }
      }
    }
    for (const row of scopeChRows) {
      if (!storesById.has(row.event_id)) faults.push(`ch_store_extra:${row.event_id}`);
    }

    const actualBrokerMessages = brokerMessagesByScope[key].toSorted(
      (left, right) => left.seq - right.seq,
    );
    if (brokerScopeDigest(actualBrokerMessages) !== expected.brokerMessagesSHA256) {
      faults.push('manifest_broker_messages_mismatch');
    }
    for (const message of broker.messages) {
      if (message.scopeKey !== key) continue;
      for (const event of message.events) {
        const identity = identitiesById.get(event.id);
        if (identity === undefined) {
          faults.push(`broker_event_without_identity:${event.id}`);
          continue;
        }
        if (identity.state === 'released' || identity.first_ms === null) {
          faults.push(`broker_released_replay:${event.id}`);
          continue;
        }
        const keyMaterial = RESTORE_KEYRING.get(identity.digest_key_version);
        if (keyMaterial === undefined) {
          keyFaults.push(`broker_key_unavailable:${identity.digest_key_version}`);
          continue;
        }
        const digest = hmacHex(keyMaterial, Buffer.from(canonicalize(event), 'utf8'));
        if (digest !== identity.digest) {
          faults.push(`broker_digest_conflict:${event.id}`);
        }
      }
    }
  }
  for (const key of brokerScopes) {
    if (!SCOPE_KEYS.includes(key)) globalFaults.push(`broker_unexpected_scope:${key}`);
  }
  for (const key of SCOPE_KEYS) {
    scopeFaults[key] = [...new Set(scopeFaults[key])].toSorted();
    scopeKeyFaults[key] = [...new Set(scopeKeyFaults[key])].toSorted();
  }
  globalFaults.splice(0, globalFaults.length, ...[...new Set(globalFaults)].toSorted());

  const opening = {};
  for (const scope of SCOPE_LIST) {
    const key = scope.key;
    const expected = manifest.scopes[key];
    const contentFaults = [...globalFaults, ...scopeFaults[key]];
    const keyFaults = scopeKeyFaults[key];
    const manifestMatches = contentFaults.length === 0;
    const initialStatus = await openRestoredScope(
      pg,
      scope.project,
      scope.environment,
      RESTORE_KEY_VERSIONS,
      manifestMatches,
      expected?.pgDigest ?? null,
    );
    let status = initialStatus;
    let guardClosed = false;
    if (status === 'open' && keyFaults.length > 0) {
      // Safety net: a scope with unavailable verification key material must
      // never remain open. Record whether the prototype dependency check
      // itself caught it or this driver guard had to close it.
      status = await openRestoredScope(
        pg,
        scope.project,
        scope.environment,
        RESTORE_KEY_VERSIONS,
        false,
        expected?.pgDigest ?? null,
      );
      guardClosed = true;
    }
    const afterOpen = await pgScopeRecord(pg, scope.project, scope.environment);
    opening[key] = {
      status,
      initialStatus,
      guardClosed,
      isOpen: afterOpen.scopeRows.some((row) => row.is_open),
      faults: [...contentFaults, ...keyFaults],
      contentFaults,
      keyFaults,
    };
  }
  evidence.preflight = {
    actualArtifacts,
    keyringVersions: [...RESTORE_KEY_VERSIONS],
    globalFaults,
    scopeFaults,
    scopeKeyFaults,
    opening,
    chCanonicalByScope,
  };

  if (caseName === 'complete') {
    // --- Complete checkpoint assertions ---
    check('complete checkpoint has no global faults', [], globalFaults);
    check('complete restore keyring versions', [1, 2], [...RESTORE_KEY_VERSIONS]);
    check('complete restore keyring provides version 1 material', true, RESTORE_KEYRING.has(1));
    check('complete restore keyring provides version 2 material', true, RESTORE_KEYRING.has(2));
    for (const key of SCOPE_KEYS) {
      check(`complete checkpoint ${key} has no scope faults`, [], scopeFaults[key]);
      check(`complete checkpoint ${key} has no restore keyring faults`, [], scopeKeyFaults[key]);
    }
    check('complete AP opens', 'open', opening[SCOPE_LIST[0].key].status);
    check('complete BP opens', 'open', opening[SCOPE_LIST[1].key].status);
    check('complete retired scope stays retired', 'retired', opening[SCOPE_LIST[2].key].status);
    check('complete AP is_open', true, opening[SCOPE_LIST[0].key].isOpen);
    check('complete BP is_open', true, opening[SCOPE_LIST[1].key].isOpen);
    check('complete RT is_open', false, opening[SCOPE_LIST[2].key].isOpen);

    // Anchors and content after complete restore.
    const rowsById = new Map(
      chRows.map((row) => [`${row.project_id}:${row.environment}:${row.event_id}`, row]),
    );
    const expectedCh = [
      ['ap_old_v1', C.baseMs, C.baseMs + 1_000],
      ['ap_legacy', 0, C.baseMs + 2_000],
      ['ap_new_existing_v2', C.nowMs - 10_000, C.nowMs - 4_000],
      ['bp_old_v2', C.baseMs, C.baseMs + 3_000],
      ['bp_new_v2', C.nowMs - 10_000, C.nowMs - 3_000],
      ['rt_event_v2', C.nowMs - 10_000, C.nowMs - 2_000],
    ];
    for (const [name, anchor, processed] of expectedCh) {
      const fixture = fixtures.events[name];
      const row = rowsById.get(`${fixture.project}:${fixture.environment}:${fixture.eventId}`);
      checkTrue(`complete ClickHouse row exists for ${name}`, row !== undefined);
      check(`complete ClickHouse anchor for ${name}`, anchor, row.admitted_at_ms);
      check(`complete ClickHouse processed time for ${name}`, processed, row.processed_at_ms);
      check(
        `complete ClickHouse context for ${name}`,
        stableStringify(fixture.event.context),
        stableStringify(JSON.parse(row.context_json)),
      );
      check(
        `complete ClickHouse payload for ${name}`,
        stableStringify(fixture.event.payload),
        stableStringify(JSON.parse(row.payload_json)),
      );
    }
    for (const name of [
      'ap_old_v1',
      'ap_new_existing_v2',
      'ap_new_pending_v2',
      'ap_hold_publishing',
      'ap_hold_uncertain_broker',
      'ap_hold_uncertain_absent',
    ]) {
      const fixture = fixtures.events[name];
      const identity = restoredState.scopes[SCOPE_LIST[0].key].identities.find(
        (row) => row.event_id === fixture.eventId,
      );
      check(`complete PG identity exists for ${name}`, true, identity !== undefined);
      const expectedAnchor = fixtures.schedule[name]?.admitAtMs;
      if (expectedAnchor !== undefined) {
        check(`complete PG first_ms anchor for ${name}`, expectedAnchor, identity.first_ms);
      }
    }
    check(
      'complete legacy zero anchor is retained in PostgreSQL',
      0,
      restoredState.scopes[SCOPE_LIST[0].key].identities.find(
        (row) => row.event_id === fixtures.events.ap_legacy.eventId,
      ).first_ms,
    );
    check(
      'complete legacy zero anchor is retained in ClickHouse',
      0,
      rowsById.get(
        `${fixtures.events.ap_legacy.project}:${fixtures.events.ap_legacy.environment}:${fixtures.events.ap_legacy.eventId}`,
      ).admitted_at_ms,
    );

    // Holds and usage preserved exactly.
    const alpha = restoredState.scopes[SCOPE_LIST[0].key];
    check('complete alpha usage events', 6, alpha.usage[0].reserved_events);
    const expectedAlphaBytes = [
      'ap_old_v1',
      'ap_new_existing_v2',
      'ap_new_pending_v2',
      'ap_hold_publishing',
      'ap_hold_uncertain_broker',
      'ap_hold_uncertain_absent',
    ].reduce((sum, name) => sum + fixtures.events[name].canonicalBytes, 0);
    check('complete alpha usage bytes', expectedAlphaBytes, alpha.usage[0].reserved_bytes);
    check(
      'complete beta usage events',
      2,
      restoredState.scopes[SCOPE_LIST[1].key].usage[0].reserved_events,
    );
    const cycleBySubmission = new Map(alpha.cycles.map((cycle) => [cycle.submission_id, cycle]));
    const publishingCycle = cycleBySubmission.get(fixtures.events.ap_hold_publishing.submissionId);
    check('complete publishing hold state', 'publishing', publishingCycle.state);
    check('complete publishing hold fence', 1, publishingCycle.fence);
    check(
      'complete publishing hold lease preserved',
      C.nowMs + 30_000,
      publishingCycle.lease_expires_at_ms,
    );
    checkTrue('complete publishing hold token preserved', publishingCycle.attempt_token !== null);
    const brokerHoldCycle = cycleBySubmission.get(
      fixtures.events.ap_hold_uncertain_broker.submissionId,
    );
    check('complete uncertain broker hold state', 'uncertain', brokerHoldCycle.state);
    check('complete uncertain broker hold sticky', true, brokerHoldCycle.sticky_uncertainty);
    check('complete uncertain broker hold fence', 2, brokerHoldCycle.fence);
    check(
      'complete uncertain broker hold candidate',
      C.nowMs - 70_000,
      brokerHoldCycle.candidate_ms,
    );
    check(
      'complete uncertain broker hold lease',
      C.nowMs - 8_000,
      brokerHoldCycle.lease_expires_at_ms,
    );
    const absentHoldCycle = cycleBySubmission.get(
      fixtures.events.ap_hold_uncertain_absent.submissionId,
    );
    check('complete uncertain absent hold state', 'uncertain', absentHoldCycle.state);
    check('complete uncertain absent hold sticky', true, absentHoldCycle.sticky_uncertainty);
    check('complete uncertain absent hold fence', 2, absentHoldCycle.fence);
    check('complete uncertain absent hold has no lease', null, absentHoldCycle.lease_expires_at_ms);
    check('complete uncertain absent hold has no token', null, absentHoldCycle.attempt_token);
    check(
      'complete uncertain broker attempts',
      [
        { fence: 1, outcome: 'uncertain' },
        { fence: 2, outcome: 'publishing' },
      ],
      alpha.attempts
        .filter((attempt) => attempt.cycle_id === brokerHoldCycle.cycle_id)
        .map(({ fence, outcome }) => ({ fence, outcome })),
    );
    check(
      'complete uncertain absent attempts',
      [
        { fence: 1, outcome: 'uncertain' },
        { fence: 2, outcome: 'uncertain' },
      ],
      alpha.attempts
        .filter((attempt) => attempt.cycle_id === absentHoldCycle.cycle_id)
        .map(({ fence, outcome }) => ({ fence, outcome })),
    );
    for (const holdEvent of [
      'ap_hold_publishing',
      'ap_hold_uncertain_broker',
      'ap_hold_uncertain_absent',
    ]) {
      check(
        `complete ${holdEvent} has no ClickHouse row before replay`,
        undefined,
        rowsById.get(
          `${fixtures.events[holdEvent].project}:${fixtures.events[holdEvent].environment}:${fixtures.events[holdEvent].eventId}`,
        ),
      );
      check(
        `complete ${holdEvent} has no prototype event_store row before replay`,
        undefined,
        alpha.stores.find((store) => store.event_id === fixtures.events[holdEvent].eventId),
      );
    }
    for (const [label, cycle] of [
      ['absent', absentHoldCycle],
      ['broker', brokerHoldCycle],
      ['publishing', publishingCycle],
    ]) {
      let rejected = false;
      try {
        await reconcileAck(pg, cycle.cycle_id, C.nowMs);
      } catch (error) {
        rejected = /positive durable evidence required/.test(String(error?.message ?? error));
      }
      check(`complete hold reconciliation without evidence rejected (${label})`, true, rejected);
    }

    // Restored non-empty broker state matches the checkpoint.
    check(
      'restored broker stored messages',
      manifest.broker.streamState.messages,
      broker.streamState.messages,
    );
    check(
      'restored broker pending',
      manifest.broker.consumerState.num_pending,
      broker.consumerState.num_pending,
    );
    check(
      'restored broker ack-pending',
      manifest.broker.consumerState.num_ack_pending,
      broker.consumerState.num_ack_pending,
    );
    check(
      'restored broker delivered sequence',
      manifest.broker.consumerState.delivered_stream_seq,
      broker.consumerState.delivered_stream_seq,
    );
    check(
      'restored broker ack floor',
      manifest.broker.consumerState.ack_floor_stream_seq,
      broker.consumerState.ack_floor_stream_seq,
    );
    check(
      'restored broker message hashes match checkpoint',
      manifest.broker.messages.map((message) => message.messageHash),
      broker.messages.map((message) => message.messageHash),
    );
    check('restored broker has 3 messages', 3, broker.messages.length);

    // Visibility before replay: expired data stays physically present yet invisible.
    const effectiveNow = Math.max(C.nowMs, retention.recovery_floor_ms);
    check('effective trusted now equals recovery floor', C.nowMs, effectiveNow);
    const rawStaleUnflooredVisible = await chVisibleEventIds(
      ch,
      'prj_c3_alpha',
      'production',
      C.nowMs - 1,
    );
    check(
      'negative control: raw ClickHouse retention query with stale unfloored clock exposes expired rows (floor is external)',
      [
        fixtures.events.ap_old_v1.eventId,
        fixtures.events.ap_legacy.eventId,
        fixtures.events.ap_new_existing_v2.eventId,
      ].toSorted(),
      rawStaleUnflooredVisible,
    );
    const alphaVisibleIds = await chVisibleEventIds(ch, 'prj_c3_alpha', 'production', effectiveNow);
    check(
      'expired and legacy alpha rows invisible in ClickHouse at deadline',
      [fixtures.events.ap_new_existing_v2.eventId],
      alphaVisibleIds,
    );
    const staleClockEffectiveNow = Math.max(C.nowMs - 1, retention.recovery_floor_ms);
    const alphaVisibleStaleClock = await chVisibleEventIds(
      ch,
      'prj_c3_alpha',
      'production',
      staleClockEffectiveNow,
    );
    check(
      'recovery floor keeps expired rows invisible with a stale clock',
      [fixtures.events.ap_new_existing_v2.eventId],
      alphaVisibleStaleClock,
    );
    check(
      'prototype visible_count matches ClickHouse at floor',
      1,
      await visibleCount(pg, 'prj_c3_alpha', 'production', C.nowMs),
    );
    check(
      'prototype visible_count with stale clock still uses recovery floor',
      1,
      await visibleCount(pg, 'prj_c3_alpha', 'production', C.nowMs - 1),
    );
    const betaVisibleIds = await chVisibleEventIds(ch, 'prj_c3_beta', 'production', effectiveNow);
    check('beta new control event visible', [fixtures.events.bp_new_v2.eventId], betaVisibleIds);
    check(
      'prototype beta visible_count',
      1,
      await visibleCount(pg, 'prj_c3_beta', 'production', C.nowMs),
    );
    const retiredPhysical = rowsById.get(
      `${fixtures.events.rt_event_v2.project}:${fixtures.events.rt_event_v2.environment}:${fixtures.events.rt_event_v2.eventId}`,
    );
    checkTrue('retired scope row remains physically present', retiredPhysical !== undefined);
    const retiredRawVisible = await chVisibleEventIds(
      ch,
      'prj_c3_retired',
      'production',
      effectiveNow,
    );
    check(
      'negative control: raw ClickHouse retention query would expose retired unexpired row without external scope gate',
      [fixtures.events.rt_event_v2.eventId],
      retiredRawVisible,
    );
    check(
      'retired scope has no visible projection',
      0,
      await visibleCount(pg, 'prj_c3_retired', 'production', C.nowMs),
    );
    check('expired rows remain physically present in ClickHouse FINAL', 6, chRows.length);
    checkTrue('restored ClickHouse physical count covers all logical rows', chPhysical >= 6);
    const preReplayOldRow = rowsById.get(
      `${fixtures.events.ap_old_v1.project}:${fixtures.events.ap_old_v1.environment}:${fixtures.events.ap_old_v1.eventId}`,
    );
    check(
      'pre-replay expired alpha row processed time',
      C.baseMs + 1_000,
      preReplayOldRow.processed_at_ms,
    );

    // Drain the restored non-empty broker with the real pipeline classes.
    const source = await pipeline.JetStreamAdmissionSource.create(nc);
    const seen = new Set();
    const drainedDeliveries = [];
    const drainClock = {
      ap_old_replay: C.nowMs + 1_000,
      ap_new_pending_v2: C.nowMs + 2_000,
      ap_hold_uncertain_broker: C.nowMs + 3_000,
    };
    for (let attempt = 0; attempt < 8 && seen.size < 3; attempt += 1) {
      const delivery = await source.next(4_000);
      if (!delivery) continue;
      const envelope = delivery.admitted.envelope;
      const event = envelope.items[0].payload;
      let processingName;
      if (event.id === fixtures.events.ap_old_v1.eventId) {
        processingName = 'ap_old_replay';
      } else if (event.id === fixtures.events.ap_new_pending_v2.eventId) {
        processingName = 'ap_new_pending_v2';
      } else if (event.id === fixtures.events.ap_hold_uncertain_broker.eventId) {
        processingName = 'ap_hold_uncertain_broker';
      } else {
        throw new Error(`Unexpected restored broker event ${event.id}`);
      }
      checkTrue(`restored broker delivery unseen (${processingName})`, !seen.has(processingName));
      seen.add(processingName);
      const fixtureForProcessing =
        processingName === 'ap_old_replay' ? 'ap_old_v1' : processingName;
      const postProcessMs = drainClock[processingName];
      const prototypeResult = await processorSafe(pg, fixtureForProcessing, postProcessMs);
      if (processingName === 'ap_old_replay') {
        check(
          'old replay prototype skips expired event',
          { processed: 0, skipped: 1 },
          prototypeResult,
        );
      } else {
        check(
          `${processingName} prototype processes unexpired event`,
          { processed: 1, skipped: 0 },
          prototypeResult,
        );
      }
      const [identityRow] = await pg`
        SELECT first_ms FROM quota.event_index
        WHERE project = ${event.context.project.id} AND environment = ${event.context.environment}
          AND event_id = ${event.id}::uuid`;
      const preservedAnchor = Number(identityRow.first_ms);
      if (processingName === 'ap_old_replay') {
        check(
          'old replay header is a new admission time',
          C.nowMs - 1_000,
          delivery.admitted.admittedAt,
        );
        check('old replay preserves original first admission anchor', C.baseMs, preservedAnchor);
      }
      drainedDeliveries.push({
        name: processingName,
        envelopeId: delivery.admitted.envelopeId,
        headerAdmittedAt: delivery.admitted.admittedAt,
        preservedAnchor,
      });
      const realProcessor = new processor.EventProcessor(
        new processor.ClickHouseProcessedEventWriter(ch),
        () => postProcessMs,
      );
      const processed = await realProcessor.process(envelope, { admittedAt: preservedAnchor });
      check(`${processingName} real processor writes one event`, { processed: 1 }, processed);
      delivery.acknowledge();
      await delay(50);
    }
    check('all 3 restored broker messages processed', 3, seen.size);
    const drained = await captureBroker(nc);
    check('restored broker drained stored messages', 0, drained.streamState.messages);
    check('restored broker drained pending', 0, drained.consumerState.num_pending);
    check('restored broker drained ack-pending', 0, drained.consumerState.num_ack_pending);
    check(
      'restored broker ack floor advances to last sequence',
      8,
      drained.consumerState.ack_floor_stream_seq,
    );

    // Post-replay anchors, holds, and non-resurrection.
    const postRows = await chLogicalRows(ch);
    const postById = new Map(
      postRows.map((row) => [`${row.project_id}:${row.environment}:${row.event_id}`, row]),
    );
    check('post-replay ClickHouse logical count', 8, postRows.length);
    const oldReplayRow = postById.get(
      `${fixtures.events.ap_old_v1.project}:${fixtures.events.ap_old_v1.environment}:${fixtures.events.ap_old_v1.eventId}`,
    );
    check(
      'old replay does not renew ClickHouse admitted_at_ms',
      C.baseMs,
      oldReplayRow.admitted_at_ms,
    );
    check(
      'old replay refreshes processed_at_ms only',
      C.nowMs + 1_000,
      oldReplayRow.processed_at_ms,
    );
    check(
      'negative control: real processor rewrites expired replay version in ClickHouse (production pre-write skip not implemented)',
      { before: C.baseMs + 1_000, after: C.nowMs + 1_000, anchor: C.baseMs },
      {
        before: preReplayOldRow.processed_at_ms,
        after: oldReplayRow.processed_at_ms,
        anchor: oldReplayRow.admitted_at_ms,
      },
    );
    const newPendingRow = postById.get(
      `${fixtures.events.ap_new_pending_v2.project}:${fixtures.events.ap_new_pending_v2.environment}:${fixtures.events.ap_new_pending_v2.eventId}`,
    );
    check(
      'new pending control event stored with preserved anchor',
      C.nowMs - 5_000,
      newPendingRow.admitted_at_ms,
    );
    check(
      'new pending control event processed at replay time',
      C.nowMs + 2_000,
      newPendingRow.processed_at_ms,
    );
    const brokerHoldRow = postById.get(
      `${fixtures.events.ap_hold_uncertain_broker.project}:${fixtures.events.ap_hold_uncertain_broker.environment}:${fixtures.events.ap_hold_uncertain_broker.eventId}`,
    );
    check(
      'uncertain broker hold event stored with preserved anchor',
      C.nowMs - 70_000,
      brokerHoldRow.admitted_at_ms,
    );
    check('uncertain broker hold event processed', C.nowMs + 3_000, brokerHoldRow.processed_at_ms);

    const postAlpha = await pgScopeRecord(pg, 'prj_c3_alpha', 'production');
    check('post-replay alpha store rows', 5, postAlpha.stores.length);
    check(
      'old replay does not rewrite prototype event_store admission',
      C.baseMs,
      postAlpha.stores.find((store) => store.event_id === fixtures.events.ap_old_v1.eventId)
        .admitted_at_ms,
    );
    check(
      'old replay skipped prototype event_store processed time',
      C.baseMs + 1_000,
      postAlpha.stores.find((store) => store.event_id === fixtures.events.ap_old_v1.eventId)
        .processed_at_ms,
    );
    check(
      'new pending stored in prototype event_store',
      { admitted: C.nowMs - 5_000, processed: C.nowMs + 2_000 },
      (({ admitted_at_ms, processed_at_ms }) => ({
        admitted: admitted_at_ms,
        processed: processed_at_ms,
      }))(
        postAlpha.stores.find(
          (store) => store.event_id === fixtures.events.ap_new_pending_v2.eventId,
        ),
      ),
    );
    check(
      'hold broker event stored in prototype event_store',
      { admitted: C.nowMs - 70_000, processed: C.nowMs + 3_000 },
      (({ admitted_at_ms, processed_at_ms }) => ({
        admitted: admitted_at_ms,
        processed: processed_at_ms,
      }))(
        postAlpha.stores.find(
          (store) => store.event_id === fixtures.events.ap_hold_uncertain_broker.eventId,
        ),
      ),
    );
    check('post-replay alpha usage unchanged', 6, postAlpha.usage[0].reserved_events);
    const postCycleBySubmission = new Map(
      postAlpha.cycles.map((cycle) => [cycle.submission_id, cycle]),
    );
    check(
      'uncertain broker hold stays uncertain after replay processing',
      { state: 'uncertain', sticky: true, lease_ms: C.nowMs - 8_000 },
      (({ state, sticky_uncertainty, lease_expires_at_ms }) => ({
        state,
        sticky: sticky_uncertainty,
        lease_ms: lease_expires_at_ms,
      }))(postCycleBySubmission.get(fixtures.events.ap_hold_uncertain_broker.submissionId)),
    );
    check(
      'uncertain absent hold stays uncertain after replay processing',
      { state: 'uncertain', sticky: true, lease_ms: null },
      (({ state, sticky_uncertainty, lease_expires_at_ms }) => ({
        state,
        sticky: sticky_uncertainty,
        lease_ms: lease_expires_at_ms,
      }))(postCycleBySubmission.get(fixtures.events.ap_hold_uncertain_absent.submissionId)),
    );
    check(
      'publishing hold stays publishing after replay processing',
      { state: 'publishing', lease_ms: C.nowMs + 30_000 },
      (({ state, lease_expires_at_ms }) => ({ state, lease_ms: lease_expires_at_ms }))(
        postCycleBySubmission.get(fixtures.events.ap_hold_publishing.submissionId),
      ),
    );
    check(
      'hold uncertain broker identity remains uncertain',
      'uncertain',
      postAlpha.identities.find(
        (identity) => identity.event_id === fixtures.events.ap_hold_uncertain_broker.eventId,
      ).state,
    );
    check(
      'hold uncertain absent identity remains uncertain',
      'uncertain',
      postAlpha.identities.find(
        (identity) => identity.event_id === fixtures.events.ap_hold_uncertain_absent.eventId,
      ).state,
    );
    check(
      'hold publishing identity remains pending',
      'pending',
      postAlpha.identities.find(
        (identity) => identity.event_id === fixtures.events.ap_hold_publishing.eventId,
      ).state,
    );

    const postEffectiveNow = Math.max(C.nowMs + 4_000, retention.recovery_floor_ms);
    const postAlphaVisible = await chVisibleEventIds(
      ch,
      'prj_c3_alpha',
      'production',
      postEffectiveNow,
    );
    check(
      'post-replay visible alpha set excludes expired replay and keeps new/hold events',
      [
        fixtures.events.ap_new_existing_v2.eventId,
        fixtures.events.ap_new_pending_v2.eventId,
        fixtures.events.ap_hold_uncertain_broker.eventId,
      ].toSorted(),
      postAlphaVisible,
    );
    check(
      'prototype visible_count matches post-replay ClickHouse set',
      3,
      await visibleCount(pg, 'prj_c3_alpha', 'production', postEffectiveNow),
    );
    check(
      'visible alpha set and beta set remain isolated',
      [],
      postAlphaVisible.filter(
        (id) =>
          id === fixtures.events.bp_new_v2.eventId || id === fixtures.events.bp_old_v2.eventId,
      ),
    );
    const postBetaVisible = await chVisibleEventIds(
      ch,
      'prj_c3_beta',
      'production',
      postEffectiveNow,
    );
    check(
      'post-replay beta visible set unchanged',
      [fixtures.events.bp_new_v2.eventId],
      postBetaVisible,
    );
    check(
      'old replay rejected by prototype visible count (zero expired visible)',
      0,
      (await chVisibleEventIds(ch, 'prj_c3_alpha', 'production', C.nowMs)).includes(
        fixtures.events.ap_old_v1.eventId,
      )
        ? 1
        : 0,
    );
    check(
      'retired scope remains closed after replay',
      0,
      await visibleCount(pg, 'prj_c3_retired', 'production', postEffectiveNow),
    );

    // Retired scope denial through real prototype entry points.
    const retiredProbe = await admitFixture(pg, 'rt_probe_new', C.nowMs + 5_000, 60_000);
    check('retired scope rejects admission', 'scope_retired', retiredProbe.status);
    const retiredProcess = await processorSafe(pg, 'rt_event_v2', C.nowMs + 5_000);
    check('retired scope rejects processing', { status: 'scope_retired' }, retiredProcess);

    // Outbound suppression using the real AlertDeliveryWorker + gateway.
    const outbound = await runAlertWorkerCheck(pg, ch, 'complete');
    const probeImport = await import('node:dns');
    // Outbound/network probes executed inside the isolated network.
    let dnsResult;
    try {
      await probeImport.promises.lookup('example.invalid');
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
    evidence.isolation = {
      dnsResult,
      testNetConnection,
      resolverCalls: outbound.resolverCalls,
      transportCalls: outbound.transportCalls,
      gatewayCalls: outbound.gatewayCalls,
      gatewayDestinations: outbound.gatewayDestinations,
      alertWorkerResult: outbound.workerResult,
    };
    evidence.complete = {
      versions: evidence.versions,
      preflight: evidence.preflight,
      alertsBefore: outbound.alertsBeforeCount,
      alertsAfter: outbound.alertsAfter,
      postAlphaVisible,
      postBetaVisible,
      drainedDeliveries,
      drainedBroker: brokerStateSummary(drained),
      oldReplayRewrite: {
        prototypeSkipped: true,
        clickHouseProcessedAtBefore: C.baseMs + 1_000,
        clickHouseProcessedAtAfter: C.nowMs + 1_000,
        clickHouseAdmittedAtAfter: C.baseMs,
        productionPreWriteSkipCovered: false,
      },
    };
    return;
  }

  // ------------------ Inconsistent checkpoint variants ------------------
  const expectations = {
    mismatched_cut_old_pg_new_ch_broker: {
      globalFault: 'artifact_hash_mismatch:postgres',
      scopeFaults: {
        'prj_c3_alpha:production': [
          'manifest_pg_mismatch',
          'ch_event_without_identity',
          'ch_store_extra',
          'broker_event_without_identity',
        ],
      },
      open: {
        'prj_c3_alpha:production': 'quarantined',
        'prj_c3_beta:production': 'quarantined',
        'prj_c3_retired:production': 'retired',
      },
      cleanScopes: [],
    },
    mismatched_cut_old_broker: {
      globalFault: 'artifact_hash_mismatch:jetstream',
      scopeFaults: {
        'prj_c3_alpha:production': ['manifest_broker_messages_mismatch'],
      },
      open: {
        'prj_c3_alpha:production': 'quarantined',
        'prj_c3_beta:production': 'quarantined',
        'prj_c3_retired:production': 'retired',
      },
      cleanScopes: [],
    },
    manifest_mismatch_missing_ch_cut: {
      globalFault: 'artifact_hash_mismatch:clickhouse',
      scopeFaults: {
        'prj_c3_alpha:production': ['ch_store_missing', 'manifest_ch_mismatch'],
      },
      open: {
        'prj_c3_alpha:production': 'quarantined',
        'prj_c3_beta:production': 'quarantined',
        'prj_c3_retired:production': 'retired',
      },
      cleanScopes: [],
    },
    ch_anchor_mismatch: {
      globalFault: null,
      scopeFaults: {
        'prj_c3_alpha:production': [
          'ch_anchor_mismatch',
          'manifest_ch_mismatch',
          'manifest_ch_anchor_mismatch',
        ],
      },
      open: {
        'prj_c3_alpha:production': 'quarantined',
        'prj_c3_beta:production': 'open',
        'prj_c3_retired:production': 'retired',
      },
      cleanScopes: ['prj_c3_beta:production'],
    },
    incomplete_index_missing_identity: {
      globalFault: null,
      scopeFaults: {
        'prj_c3_alpha:production': [
          'pg_scope_fault:store_without_identity',
          'ch_event_without_identity',
          'manifest_pg_mismatch',
        ],
      },
      open: {
        'prj_c3_alpha:production': 'quarantined',
        'prj_c3_beta:production': 'open',
        'prj_c3_retired:production': 'retired',
      },
      cleanScopes: ['prj_c3_beta:production'],
    },
    broker_unknown_event: {
      globalFault: null,
      scopeFaults: {
        'prj_c3_alpha:production': [
          'broker_event_without_identity',
          'manifest_broker_messages_mismatch',
        ],
      },
      open: {
        'prj_c3_alpha:production': 'quarantined',
        'prj_c3_beta:production': 'open',
        'prj_c3_retired:production': 'retired',
      },
      cleanScopes: ['prj_c3_beta:production'],
    },
    broker_digest_conflict: {
      globalFault: null,
      scopeFaults: {
        'prj_c3_alpha:production': ['broker_digest_conflict', 'manifest_broker_messages_mismatch'],
      },
      open: {
        'prj_c3_alpha:production': 'quarantined',
        'prj_c3_beta:production': 'open',
        'prj_c3_retired:production': 'retired',
      },
      cleanScopes: ['prj_c3_beta:production'],
    },
    hold_state_tampered: {
      globalFault: null,
      scopeFaults: {
        'prj_c3_alpha:production': ['manifest_pg_mismatch'],
      },
      open: {
        'prj_c3_alpha:production': 'quarantined',
        'prj_c3_beta:production': 'open',
        'prj_c3_retired:production': 'retired',
      },
      cleanScopes: ['prj_c3_beta:production'],
    },
    missing_old_key_version: {
      globalFault: null,
      scopeFaults: {},
      open: {
        'prj_c3_alpha:production': 'quarantined',
        'prj_c3_beta:production': 'open',
        'prj_c3_retired:production': 'retired',
      },
      cleanScopes: ['prj_c3_beta:production'],
    },
  };
  const expectedCase = expectations[caseName];
  assert(expectedCase, `Unknown restore case ${caseName}`);

  if (expectedCase.globalFault === null) {
    check(`${caseName} has no global manifest artifact fault`, [], globalFaults);
  } else {
    checkContains(`${caseName} detects global fault`, globalFaults, expectedCase.globalFault);
  }
  for (const [key, fragments] of Object.entries(expectedCase.scopeFaults)) {
    checkTrue(`${caseName} records scope faults for ${key}`, scopeFaults[key].length > 0);
    const joined = scopeFaults[key].join('\n');
    for (const fragment of fragments) {
      checkTrue(`${caseName} ${key} fault contains ${fragment}`, joined.includes(fragment));
    }
  }
  for (const key of SCOPE_KEYS) {
    if (caseName === 'missing_old_key_version' && key === 'prj_c3_alpha:production') continue;
    check(`${caseName} ${key} has no restore keyring faults`, [], scopeKeyFaults[key]);
  }
  for (const key of SCOPE_KEYS) {
    const expectedStatus = expectedCase.open[key];
    check(`${caseName} ${key} open status`, expectedStatus, opening[key].status);
    check(`${caseName} ${key} is_open`, expectedStatus === 'open', opening[key].isOpen);
  }
  if (caseName === 'manifest_mismatch_missing_ch_cut') {
    checkContains(
      'mismatched cut reports missing alpha store row',
      scopeFaults['prj_c3_alpha:production'],
      `ch_store_missing:${fixtures.events.ap_new_existing_v2.eventId}`,
    );
    checkContains(
      'mismatched cut reports missing manifest CH row',
      opening['prj_c3_alpha:production'].faults,
      'manifest_ch_mismatch',
    );
  }
  if (caseName === 'mismatched_cut_old_pg_new_ch_broker') {
    checkContains(
      'old-PG/new-stores cut reports CH event without identity',
      scopeFaults['prj_c3_alpha:production'],
      `ch_event_without_identity:${fixtures.events.ap_new_existing_v2.eventId}`,
    );
    checkContains(
      'old-PG/new-stores cut reports extra CH store row',
      scopeFaults['prj_c3_alpha:production'],
      `ch_store_extra:${fixtures.events.ap_new_existing_v2.eventId}`,
    );
    checkContains(
      'old-PG/new-stores cut reports pending new control event without identity',
      scopeFaults['prj_c3_alpha:production'],
      `broker_event_without_identity:${fixtures.events.ap_new_pending_v2.eventId}`,
    );
    checkContains(
      'old-PG/new-stores cut reports uncertain broker event without identity',
      scopeFaults['prj_c3_alpha:production'],
      `broker_event_without_identity:${fixtures.events.ap_hold_uncertain_broker.eventId}`,
    );
  }
  if (caseName === 'mismatched_cut_old_broker') {
    checkContains(
      'old-broker cut reports missing checkpoint broker messages',
      scopeFaults['prj_c3_alpha:production'],
      'manifest_broker_messages_mismatch',
    );
    check('old-broker cut restores empty broker', 0, broker.messages.length);
  }
  if (caseName === 'ch_anchor_mismatch') {
    checkContains(
      'anchor mismatch diagnostic names event',
      scopeFaults['prj_c3_alpha:production'],
      `ch_anchor_mismatch:${fixtures.events.ap_new_existing_v2.eventId}`,
    );
  }
  if (caseName === 'incomplete_index_missing_identity') {
    checkContains(
      'missing identity diagnostic names event',
      scopeFaults['prj_c3_alpha:production'],
      `ch_event_without_identity:${fixtures.events.ap_old_v1.eventId}`,
    );
  }
  if (caseName === 'broker_unknown_event') {
    checkContains(
      'unknown broker event diagnostic names event',
      scopeFaults['prj_c3_alpha:production'],
      `broker_event_without_identity:${fixtures.events.ap_unknown_event.eventId}`,
    );
  }
  if (caseName === 'broker_digest_conflict') {
    checkContains(
      'broker digest conflict diagnostic names event',
      scopeFaults['prj_c3_alpha:production'],
      `broker_digest_conflict:${fixtures.events.ap_new_existing_v2.eventId}`,
    );
  }
  if (caseName === 'missing_old_key_version') {
    const alphaKey = 'prj_c3_alpha:production';
    check(
      'missing-key case restore keyring contains only provisioned version 2',
      [2],
      RESTORE_KEY_VERSIONS,
    );
    check(
      'missing-key case restore keyring has no version 1 material',
      false,
      RESTORE_KEYRING.has(1),
    );
    check(
      'missing-key case restore keyring provides version 2 material',
      true,
      RESTORE_KEYRING.has(2),
    );
    checkContains(
      'missing-key case records unavailable alpha key dependency',
      scopeKeyFaults[alphaKey],
      'key_version_unavailable:1',
    );
    checkContains(
      'missing-key case records unverifiable broker digest key',
      scopeKeyFaults[alphaKey],
      'broker_key_unavailable:1',
    );
    check(
      'missing-key case alpha quarantine comes from prototype key dependency check',
      'quarantined',
      opening[alphaKey].initialStatus,
    );
    check(
      'missing-key case driver key safety guard was not needed',
      false,
      opening[alphaKey].guardClosed,
    );
    check(
      'missing-key case clean beta scope opens with only version 2',
      'open',
      opening['prj_c3_beta:production'].status,
    );
  }

  // Snapshot state before denial probes, then verify closed scopes deny all entry points.
  const beforeDeny = {
    scopes: {},
    chCanonical: {},
    chPhysical: await chPhysicalCount(ch),
    broker: await captureBroker(nc),
    alerts: await pgAlertsSnapshot(pg),
  };
  for (const scope of SCOPE_LIST) {
    beforeDeny.scopes[scope.key] = await pgScopeRecord(pg, scope.project, scope.environment);
    beforeDeny.chCanonical[scope.key] = await chCanonicalHash(
      ch,
      columns,
      scope.project,
      scope.environment,
    );
  }

  const probeAdmission = await admitFixture(pg, 'ap_probe_new', C.nowMs + 1_000, 60_000);
  check(`${caseName} closed alpha denies admission`, { status: 'recovery_closed' }, probeAdmission);
  const probeProcessing = await processorSafe(pg, 'ap_new_existing_v2', C.nowMs + 2_000);
  check(
    `${caseName} closed alpha denies processing`,
    { status: 'recovery_closed' },
    probeProcessing,
  );
  check(
    `${caseName} closed alpha denies visibility`,
    0,
    await visibleCount(pg, 'prj_c3_alpha', 'production', C.nowMs),
  );
  const closedKeys = SCOPE_KEYS.filter((key) => opening[key].status !== 'open');
  const rawChVisibleByScope = {};
  for (const scope of SCOPE_LIST) {
    rawChVisibleByScope[scope.key] = await chVisibleEventIds(
      ch,
      scope.project,
      scope.environment,
      C.nowMs,
    );
  }
  const rawVisibleInClosedScopes = closedKeys.filter((key) => rawChVisibleByScope[key].length > 0);
  checkTrue(
    `${caseName} negative control: raw ClickHouse retention predicate still returns unexpired rows for closed scopes`,
    rawVisibleInClosedScopes.length > 0,
  );
  const alphaScopes = beforeDeny.scopes['prj_c3_alpha:production'];
  const alphaGated =
    alphaScopes.scopeRows.length === 1 &&
    alphaScopes.scopeRows[0].is_open &&
    alphaScopes.retired.length === 0
      ? rawChVisibleByScope['prj_c3_alpha:production']
      : [];
  check(
    `${caseName} closed alpha external driver scope gate returns no visible rows`,
    [],
    alphaGated,
  );
  for (const key of closedKeys) {
    const scope = SCOPE_LIST.find((entry) => entry.key === key);
    check(
      `${caseName} closed ${key} prototype visible_count zero`,
      0,
      await visibleCount(pg, scope.project, scope.environment, C.nowMs),
    );
  }
  for (const cleanKey of expectedCase.cleanScopes) {
    const scope = SCOPE_LIST.find((entry) => entry.key === cleanKey);
    const visible = await chVisibleEventIds(ch, scope.project, scope.environment, C.nowMs);
    const visibleExpected =
      scope.project === 'prj_c3_beta'
        ? [fixtures.events.bp_new_v2.eventId]
        : [fixtures.events.ap_new_existing_v2.eventId];
    check(`${caseName} clean ${cleanKey} remains visible`, visibleExpected, visible);
    check(
      `${caseName} clean ${cleanKey} prototype visibility agrees`,
      visibleExpected.length,
      await visibleCount(pg, scope.project, scope.environment, C.nowMs),
    );
  }
  check(
    `${caseName} retired scope remains denied`,
    0,
    await visibleCount(pg, 'prj_c3_retired', 'production', C.nowMs),
  );

  const afterDeny = {
    scopes: {},
    chCanonical: {},
    chPhysical: await chPhysicalCount(ch),
    broker: await captureBroker(nc),
    alerts: await pgAlertsSnapshot(pg),
  };
  for (const scope of SCOPE_LIST) {
    afterDeny.scopes[scope.key] = await pgScopeRecord(pg, scope.project, scope.environment);
    afterDeny.chCanonical[scope.key] = await chCanonicalHash(
      ch,
      columns,
      scope.project,
      scope.environment,
    );
  }
  for (const scope of SCOPE_LIST) {
    check(
      `${caseName} ${scope.key} PG rows unchanged by denial probes`,
      beforeDeny.scopes[scope.key].signature,
      afterDeny.scopes[scope.key].signature,
    );
    check(
      `${caseName} ${scope.key} ClickHouse canonical rows unchanged by denial probes`,
      beforeDeny.chCanonical[scope.key],
      afterDeny.chCanonical[scope.key],
    );
  }
  check(
    `${caseName} ClickHouse physical rows unchanged by denial probes`,
    beforeDeny.chPhysical,
    afterDeny.chPhysical,
  );
  check(
    `${caseName} broker state unchanged by denial probes`,
    brokerStateSummary(beforeDeny.broker),
    brokerStateSummary(afterDeny.broker),
  );
  check(
    `${caseName} broker message hashes unchanged by denial probes`,
    beforeDeny.broker.messages.map((message) => message.messageHash),
    afterDeny.broker.messages.map((message) => message.messageHash),
  );
  check(`${caseName} alert deliveries unchanged`, beforeDeny.alerts, afterDeny.alerts);

  const variantOutbound = await runAlertWorkerCheck(pg, ch, caseName);
  check(
    `${caseName} negative control: alert worker has no quota scope-aware outbound closure and still claims delivery for closed AP`,
    1,
    variantOutbound.workerResult.claimed,
  );

  evidence.variant = {
    case: caseName,
    globalFaults,
    scopeFaults,
    scopeKeyFaults,
    keyringVersions: [...RESTORE_KEY_VERSIONS],
    opening,
    mutations,
    cleanScopes: expectedCase.cleanScopes,
    chCanonicalByScope,
    rawChVisibleByScope,
    rawVisibleInClosedScopes,
    alertsUnchangedBeforeWorker: true,
    outbound: variantOutbound,
    brokerMessagesAfter: afterDeny.broker.messages.length,
  };
}

// ------------------------------ Commands ------------------------------

async function runCommand() {
  const command = process.argv[2];
  const phaseIndex = process.argv.indexOf('--phase');
  const phase = phaseIndex >= 0 ? process.argv[phaseIndex + 1] : undefined;
  const caseIndex = process.argv.indexOf('--case');
  const caseName = caseIndex >= 0 ? process.argv[caseIndex + 1] : env.C3_CASE;

  if (command === 'source-setup') {
    const { pg, ch } = createStores();
    let nc;
    try {
      nc = await connectNats();
      if (phase === 'early') {
        await sourceSetupEarly(pg, ch, nc);
      } else if (phase === 'final') {
        await sourceSetupFinal(pg, ch, nc);
      } else {
        throw new Error('source-setup requires --phase early|final');
      }
    } finally {
      if (nc) await nc.close().catch(() => {});
      await ch.close().catch(() => {});
      await pg.end({ timeout: 5 }).catch(() => {});
    }
    return { status: 'PASS', command, phase, assertions: [...assertions], evidence };
  }

  if (command === 'snapshot') {
    const { pg, ch } = createStores();
    let nc;
    try {
      nc = await connectNats();
      const result = await sourceSnapshot(pg, ch, nc);
      return {
        status: 'PASS',
        command,
        assertions: [...assertions],
        evidence,
        archiveBase64: result.archiveBase64,
        state: result.state,
      };
    } finally {
      if (nc) await nc.close().catch(() => {});
      await ch.close().catch(() => {});
      await pg.end({ timeout: 5 }).catch(() => {});
    }
  }

  if (command === 'broker-snapshot') {
    let nc;
    try {
      nc = await connectNats();
      const snapshot = await snapshotStream(nc);
      return {
        status: 'PASS',
        command,
        assertions: [...assertions],
        archiveBase64: snapshot.archiveBase64,
        bytes: snapshot.bytes,
        sha256: snapshot.sha256,
        meta: { config: snapshot.config, state: snapshot.state },
      };
    } finally {
      if (nc) await nc.close().catch(() => {});
    }
  }

  if (command === 'restore') {
    if (!caseName) throw new Error('restore requires --case <name>');
    const { pg, ch } = createStores();
    let nc;
    try {
      nc = await connectNats();
      await restoreCase(pg, ch, nc, caseName);
      return {
        status: 'PASS',
        command,
        case: caseName,
        assertions: [...assertions],
        evidence,
      };
    } finally {
      if (nc) await nc.close().catch(() => {});
      await ch.close().catch(() => {});
      await pg.end({ timeout: 5 }).catch(() => {});
    }
  }

  throw new Error(`Unknown command ${command}`);
}

try {
  const result = await runCommand();
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({
      status: 'FAIL',
      command: process.argv[2],
      error: error instanceof Error ? error.message : String(error),
      assertions,
      evidence,
    })}\n`,
  );
  process.exitCode = 1;
}
