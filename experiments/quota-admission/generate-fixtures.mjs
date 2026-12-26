import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';

import {
  MAX_ENVELOPE_BYTES,
  MAX_EVENT_BYTES,
  serializedByteLength,
  validateEnvelope,
  validateEvent,
} from '../../packages/protocol/dist/src/index.js';

const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const EXPIRED_NOW_MS = BASE_MS + RETENTION_MS;
// Public deterministic test vectors only; these strings are not credentials or KMS material.
const DIGEST_KEYS = new Map([
  [1, 'quota-prototype-public-dummy-v1'],
  [2, 'quota-prototype-public-dummy-v2'],
]);
const POLICY_KEY = 'quota-prototype-public-policy-dummy';
let nextEventNumber = 1;

function canonicalize(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    assert(Number.isSafeInteger(value), 'synthetic JCS fixtures use safe integers only');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  assert(typeof value === 'object', 'fixture values must be JSON values');
  return `{${Object.keys(value)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`)
    .join(',')}}`;
}

function hmacHex(keyVersion, bytes) {
  const key = DIGEST_KEYS.get(keyVersion);
  assert(key, `unknown synthetic digest key ${keyVersion}`);
  return createHmac('sha256', key).update(bytes).digest('hex');
}

function eventId(number) {
  return `019c0000-0000-7000-8000-${number.toString(16).padStart(12, '0')}`;
}

function makeEvent(name, index, project, environment, forcedId) {
  const id = forcedId ?? eventId(nextEventNumber++);
  return {
    id,
    type: 'custom',
    name: 'quota_probe',
    version: 1,
    timestamp: BASE_MS + index,
    context: {
      sdk: { name: 'spectro-quota-prototype', version: '0.0.0' },
      project: { id: project },
      environment,
    },
    payload: { properties: { case: name, index } },
  };
}

function submissionId(project, environment, events) {
  const projectBytes = Buffer.from(project, 'utf8');
  const environmentBytes = Buffer.from(environment, 'utf8');
  const chunks = [Buffer.from('spectro-submission-v1\0', 'utf8')];
  for (const bytes of [projectBytes, environmentBytes]) {
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(bytes.length);
    chunks.push(length, bytes);
  }
  const count = Buffer.allocUnsafe(4);
  count.writeUInt32BE(events.length);
  chunks.push(count);
  for (const event of events) {
    chunks.push(Buffer.from(event.id.replaceAll('-', ''), 'hex'));
  }
  return createHash('sha256').update(Buffer.concat(chunks)).digest('hex');
}

function describeFixture(name, project, environment, events, sentAt = BASE_MS) {
  const envelope = {
    version: 1,
    sentAt,
    items: events.map((payload) => ({ type: 'event', payload })),
  };
  for (const event of events) {
    const validation = validateEvent(event);
    assert(validation.success, `${name}: invalid event: ${JSON.stringify(validation)}`);
    assert(serializedByteLength(event) <= MAX_EVENT_BYTES, `${name}: event too large`);
  }
  const validation = validateEnvelope(envelope);
  assert(validation.success, `${name}: invalid envelope: ${JSON.stringify(validation)}`);
  const canonicalEnvelope = canonicalize(envelope);
  const canonicalBytes = Buffer.byteLength(canonicalEnvelope, 'utf8');
  assert(canonicalBytes <= MAX_ENVELOPE_BYTES, `${name}: envelope too large`);
  assert(serializedByteLength(envelope) <= MAX_ENVELOPE_BYTES, `${name}: wire envelope too large`);

  const canonicalEvents = events.map((event) => Buffer.from(canonicalize(event), 'utf8'));
  const batchChunks = [Buffer.from('spectro-event-batch-v1\0', 'utf8')];
  for (const bytes of canonicalEvents) {
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(bytes.length);
    batchChunks.push(length, bytes);
  }
  const batchBytes = Buffer.concat(batchChunks);

  return {
    name,
    project,
    environment,
    submissionId: submissionId(project, environment, events),
    canonicalBytes,
    batchDigests: Object.fromEntries(
      [1, 2].map((version) => [version, hmacHex(version, batchBytes)]),
    ),
    events: events.map((event, index) => ({
      id: event.id,
      digests: Object.fromEntries(
        [1, 2].map((version) => [version, hmacHex(version, canonicalEvents[index])]),
      ),
    })),
    envelope,
  };
}

function fixture(name, project = `prj_${name}`, environment = 'production', count = 1) {
  return describeFixture(
    name,
    project,
    environment,
    Array.from({ length: count }, (_, index) => makeEvent(name, index, project, environment)),
  );
}

function maximumFixture(name, project) {
  const events = Array.from({ length: 100 }, (_, index) => {
    const event = makeEvent(name, index, project, 'test');
    event.payload.properties = Object.fromEntries(
      Array.from({ length: 6 }, (_item, property) => [`p${property}`, '']),
    );
    return event;
  });
  const envelope = {
    version: 1,
    sentAt: BASE_MS,
    items: events.map((payload) => ({ type: 'event', payload })),
  };
  const extra = MAX_ENVELOPE_BYTES - Buffer.byteLength(canonicalize(envelope), 'utf8');
  assert(extra >= 0, `${name}: deterministic padding underflow`);
  for (const [eventIndex, event] of events.entries()) {
    for (let property = 0; property < 6; property += 1) {
      const slot = eventIndex * 6 + property;
      event.payload.properties[`p${property}`] = 'x'.repeat(
        Math.floor(extra / 600) + Number(slot < extra % 600),
      );
    }
  }
  return describeFixture(name, project, 'test', events);
}

const fixtures = [];
const sameRace = fixture('same_race', 'prj_race');
fixtures.push(sameRace);
const sameConflict = structuredClone(sameRace);
sameConflict.name = 'same_conflict';
sameConflict.envelope.sentAt = BASE_MS + 1;
sameConflict.envelope.items[0].payload.payload.properties.case = 'same_conflict';
fixtures.push(
  describeFixture(
    sameConflict.name,
    sameConflict.project,
    sameConflict.environment,
    sameConflict.envelope.items.map((item) => item.payload),
    sameConflict.envelope.sentAt,
  ),
);

for (let index = 0; index < 8; index += 1) {
  fixtures.push(fixture(`atomic_${index}`, 'prj_atomic'));
}
fixtures.push(fixture('shared_prod', 'prj_shared'));
fixtures.push(fixture('shared_test', 'prj_shared', 'test'));
fixtures.push(fixture('month_before', 'prj_month'));
fixtures.push(fixture('month_after', 'prj_month'));

const tenantAlpha = fixture('tenant_alpha', 'prj_tenant_alpha');
const sharedTenantId = tenantAlpha.envelope.items[0].payload.id;
fixtures.push(tenantAlpha);
fixtures.push(
  describeFixture('tenant_beta', 'prj_tenant_beta', 'production', [
    makeEvent('tenant_beta', 0, 'prj_tenant_beta', 'production', sharedTenantId),
  ]),
);

fixtures.push(fixture('byte_first', 'prj_bytes'));
fixtures.push(fixture('byte_second', 'prj_bytes'));
fixtures.push(fixture('atomic_two', 'prj_limits', 'production', 2));
fixtures.push(fixture('auth', 'prj_auth'));
fixtures.push(fixture('fence', 'prj_fence'));
fixtures.push(fixture('reconcile', 'prj_reconcile'));
fixtures.push(fixture('release', 'prj_release'));

const historyOld = fixture('history_old', 'prj_history');
fixtures.push(historyOld);
const historyMixed = describeFixture('history_mixed', 'prj_history', 'production', [
  structuredClone(historyOld.envelope.items[0].payload),
  makeEvent('history_new', 1, 'prj_history', 'production'),
]);
fixtures.push(historyMixed);
fixtures.push(
  describeFixture('history_reordered', 'prj_history', 'production', [
    structuredClone(historyMixed.envelope.items[1].payload),
    structuredClone(historyMixed.envelope.items[0].payload),
  ]),
);
fixtures.push(fixture('legacy', 'prj_history'));
fixtures.push(fixture('retire', 'prj_retire'));
fixtures.push(fixture('v2', 'prj_v2'));

// Four scopes across two projects and two environments. The first item shares
// one UUID across all scopes to prove per-scope identity independence; the
// second item is unique per scope so cross-tenant references are unambiguous.
const mappingSharedId = eventId(9001);
const mappingScopes = [
  ['mapping_alpha_prod', 'prj_mapping_alpha', 'production'],
  ['mapping_alpha_test', 'prj_mapping_alpha', 'test'],
  ['mapping_beta_prod', 'prj_mapping_beta', 'production'],
  ['mapping_beta_test', 'prj_mapping_beta', 'test'],
];
for (const [name, project, environment] of mappingScopes) {
  fixtures.push(
    describeFixture(name, project, environment, [
      makeEvent(`${name}_shared`, 0, project, environment, mappingSharedId),
      makeEvent(`${name}_unique`, 1, project, environment),
    ]),
  );
}
assert.equal(
  new Set(
    fixtures.filter((item) => item.name.startsWith('mapping_')).map((item) => item.events[0].id),
  ).size,
  1,
  'mapping fixtures must share one UUID across scopes',
);
assert.equal(
  new Set(
    fixtures.filter((item) => item.name.startsWith('mapping_')).map((item) => item.events[1].id),
  ).size,
  4,
  'mapping fixtures must have distinct second event UUIDs',
);

// Protocol-valid envelopes that repeat one event UUID inside one batch. The
// envelope schema bounds item count and size but does not require unique IDs;
// the isolated quota prototype rejects repeated IDs deterministically.
const duplicateEvent = makeEvent('duplicate_identical', 0, 'prj_shared', 'production');
const duplicateIdentical = describeFixture('duplicate_identical', 'prj_shared', 'production', [
  duplicateEvent,
  structuredClone(duplicateEvent),
]);
assert.equal(duplicateIdentical.events[0].id, duplicateIdentical.events[1].id);
assert.deepEqual(duplicateIdentical.events[0].digests, duplicateIdentical.events[1].digests);
assert(validateEnvelope(duplicateIdentical.envelope).success);
fixtures.push(duplicateIdentical);
const duplicateConflictEvent = makeEvent('duplicate_conflict', 0, 'prj_shared', 'test');
const duplicateConflictVariant = structuredClone(duplicateConflictEvent);
duplicateConflictVariant.payload.properties.case = 'duplicate_conflict_variant';
const duplicateConflict = describeFixture('duplicate_conflict', 'prj_shared', 'test', [
  duplicateConflictEvent,
  duplicateConflictVariant,
]);
assert.equal(duplicateConflict.events[0].id, duplicateConflict.events[1].id);
assert.notDeepEqual(duplicateConflict.events[0].digests, duplicateConflict.events[1].digests);
assert(validateEnvelope(duplicateConflict.envelope).success);
fixtures.push(duplicateConflict);
fixtures.push(maximumFixture('max_full', 'prj_max_full'));
fixtures.push(maximumFixture('max_refill', 'prj_max_refill'));

assert.equal(fixtures.at(-1).canonicalBytes, MAX_ENVELOPE_BYTES);
assert(validateEnvelope(fixtures.at(-1).envelope).success);
const oversized = structuredClone(fixtures.at(-1).envelope);
oversized.items[0].payload.payload.properties.p0 += 'x';
assert(validateEnvelope(oversized).success);
assert(serializedByteLength(oversized) > MAX_ENVELOPE_BYTES);
const tooMany = structuredClone(fixtures.at(-1).envelope);
tooMany.items.push(tooMany.items[0]);
assert(!validateEnvelope(tooMany).success);

const knownAnswers = [1, 2].map((version) => {
  const input = `spectro-quota-known-answer-v${version}`;
  return { version, input, tag: hmacHex(version, Buffer.from(input, 'utf8')) };
});
function signedPolicy(policy) {
  const text = JSON.stringify(policy);
  return {
    text,
    signature: createHmac('sha256', POLICY_KEY).update(text, 'utf8').digest('hex'),
  };
}

const oldPolicy = signedPolicy({
  recoveryFloorMs: 0,
  requiredKeyVersions: [1],
  retired: [],
  revision: 1,
});
const currentPolicy = signedPolicy({
  recoveryFloorMs: EXPIRED_NOW_MS,
  requiredKeyVersions: [1, 2],
  retired: [['prj_retire', 'production']],
  revision: 2,
});

process.stdout.write(
  JSON.stringify({
    format: 1,
    approvedEvaluationInputs: {
      monthlyEvents: 100_000,
      monthlyBytes: 250 * 1024 * 1024,
      retentionDays: 30,
    },
    baseMs: BASE_MS,
    expiredNowMs: EXPIRED_NOW_MS,
    fixtures,
    knownAnswers,
    oldPolicy,
    currentPolicy,
    protocolControls: {
      maximumEnvelopeBytes: fixtures.at(-1).canonicalBytes,
      oversizedEnvelopePassesSchema: true,
      oneHundredOneItemsFailsSchema: true,
    },
  }),
);
