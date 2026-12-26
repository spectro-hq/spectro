import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  MAX_ENVELOPE_BYTES,
  MAX_EVENT_BYTES,
  serializedByteLength,
  validateEnvelope,
  validateEvent,
} from '../../packages/protocol/dist/src/index.js';

const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
const DEFAULT_SEED = 20261226;
const CLIENTS = 4;
const WARMUP_OPS_PER_CLIENT = 5;
const WARMUP_LOOKUPS_PER_CLIENT = 5;
const PENDING_LEASE_MS = 7 * 24 * 60 * 60 * 1000;
const TOMBSTONE_OFFSET_MS = 10 * 24 * 60 * 60 * 1000;
// Public deterministic test vectors only; these strings are not credentials or KMS material.
const DIGEST_KEYS = new Map([
  [1, 'quota-prototype-public-dummy-v1'],
  [2, 'quota-prototype-public-dummy-v2'],
]);

const TENANTS = {
  alpha: {
    project: 'prj_capacity_alpha',
    environment: 'production',
    keyId: 'key_cap_alpha',
  },
  beta: {
    project: 'prj_capacity_beta',
    environment: 'production',
    keyId: 'key_cap_beta',
  },
  gamma: {
    project: 'prj_capacity_gamma',
    environment: 'production',
    keyId: 'key_cap_gamma',
  },
};

const PROFILES = {
  full: {
    alphaBase: 1000,
    betaBase: 200,
    betaOverlap: 20,
    gammaBase: 50,
    gammaSmall: 20,
    gammaPending: 2,
    gammaUncertain1: 1,
    gammaUncertain2: 1,
    gammaUncertain3: 1,
    gammaReleaseRetry: 4,
    duplicateAlpha: 20,
    duplicateBeta: 10,
    duplicateGamma: 10,
    targetBytes100: 131072,
    targetBytesSmall: 16384,
    smallItems: 10,
    overlapOldItems: 50,
    churnAlpha: 3000,
    churnBeta: 1500,
    churnGamma: 500,
  },
  smoke: {
    alphaBase: 12,
    betaBase: 8,
    betaOverlap: 2,
    gammaBase: 6,
    gammaSmall: 4,
    gammaPending: 2,
    gammaUncertain1: 1,
    gammaUncertain2: 1,
    gammaUncertain3: 1,
    gammaReleaseRetry: 2,
    duplicateAlpha: 2,
    duplicateBeta: 1,
    duplicateGamma: 1,
    targetBytes100: 131072,
    targetBytesSmall: 16384,
    smallItems: 10,
    overlapOldItems: 5,
    churnAlpha: 10,
    churnBeta: 5,
    churnGamma: 5,
  },
};

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const name = arg.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--'))
      throw new Error(`missing value for --${name}`);
    args[name] = value;
    index += 1;
  }
  return args;
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(items, random) {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    [result[index], result[swapIndex]] = [result[swapIndex], result[index]];
  }
  return result;
}

function selectEvenly(total, count) {
  assert(count >= 0 && count <= total, `cannot select ${count} of ${total}`);
  if (count === 0) return [];
  return Array.from({ length: count }, (_, index) => Math.floor((index * total) / count));
}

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

function uuidFrom(number) {
  return `019c0000-0000-7000-8000-${number.toString(16).padStart(12, '0')}`;
}

function submissionId(project, environment, eventIds) {
  const projectBytes = Buffer.from(project, 'utf8');
  const environmentBytes = Buffer.from(environment, 'utf8');
  const chunks = [Buffer.from('spectro-submission-v1\0', 'utf8')];
  for (const bytes of [projectBytes, environmentBytes]) {
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(bytes.length);
    chunks.push(length, bytes);
  }
  const count = Buffer.allocUnsafe(4);
  count.writeUInt32BE(eventIds.length);
  chunks.push(count);
  for (const eventId of eventIds) {
    chunks.push(Buffer.from(eventId.replaceAll('-', ''), 'hex'));
  }
  return createHash('sha256').update(Buffer.concat(chunks)).digest('hex');
}

function describeEnvelope({ project, environment, events, targetBytes, padChar }) {
  const envelope = {
    version: 1,
    sentAt: BASE_MS,
    items: events.map((payload) => ({ type: 'event', payload })),
  };
  if (targetBytes !== null) {
    const baseBytes = Buffer.byteLength(canonicalize(envelope), 'utf8');
    const extra = targetBytes - baseBytes;
    assert(extra >= 0, `deterministic padding underflow for ${project}`);
    const slots = events.length * 6;
    for (const [eventIndex, event] of events.entries()) {
      for (let property = 0; property < 6; property += 1) {
        const slot = eventIndex * 6 + property;
        event.payload.properties[`p${property}`] = padChar.repeat(
          Math.floor(extra / slots) + Number(slot < extra % slots),
        );
      }
    }
  }
  for (const event of events) {
    const validation = validateEvent(event);
    assert(validation.success, `invalid event: ${JSON.stringify(validation)}`);
    assert(serializedByteLength(event) <= MAX_EVENT_BYTES, 'event exceeds protocol byte bound');
  }
  const validation = validateEnvelope(envelope);
  assert(validation.success, `invalid envelope: ${JSON.stringify(validation)}`);
  const canonicalEnvelope = canonicalize(envelope);
  const canonicalBytes = Buffer.byteLength(canonicalEnvelope, 'utf8');
  assert(canonicalBytes <= MAX_ENVELOPE_BYTES, 'envelope exceeds canonical byte bound');
  assert(serializedByteLength(envelope) <= MAX_ENVELOPE_BYTES, 'wire envelope too large');
  if (targetBytes !== null) assert.equal(canonicalBytes, targetBytes);

  const canonicalEvents = events.map((event) => Buffer.from(canonicalize(event), 'utf8'));
  const batchChunks = [Buffer.from('spectro-event-batch-v1\0', 'utf8')];
  for (const bytes of canonicalEvents) {
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(bytes.length);
    batchChunks.push(length, bytes);
  }
  const batchBytes = Buffer.concat(batchChunks);
  return {
    submissionId: submissionId(
      project,
      environment,
      events.map((event) => event.id),
    ),
    canonicalBytes,
    batchDigestV1: hmacHex(1, batchBytes),
    batchDigestV2: hmacHex(2, batchBytes),
    events: events.map((event, index) => ({
      id: event.id,
      digestV1: hmacHex(1, canonicalEvents[index]),
      digestV2: hmacHex(2, canonicalEvents[index]),
    })),
  };
}

function makeEvent(id, project, environment, index, paddingKeys) {
  const properties = { case: 'capacity_probe', index };
  if (paddingKeys) {
    for (let property = 0; property < 6; property += 1) properties[`p${property}`] = '';
  }
  return {
    id,
    type: 'custom',
    name: 'capacity_probe',
    version: 1,
    timestamp: BASE_MS + (index % 86_400_000),
    context: {
      sdk: { name: 'spectro-quota-capacity', version: '0.0.0' },
      project: { id: project },
      environment,
    },
    payload: { properties },
  };
}

const args = parseArgs(process.argv.slice(2));
const profileName = args.profile ?? process.env.QUOTA_CAPACITY_PROFILE ?? 'full';
const profile = PROFILES[profileName];
if (!profile) throw new Error(`unknown profile: ${profileName}`);
const outDir = args.out;
if (!outDir) {
  throw new Error('usage: generate-workload.mjs --out <dir> [--profile full|smoke] [--seed N]');
}
const seed = args.seed === undefined ? DEFAULT_SEED : Number.parseInt(args.seed, 10);
assert(Number.isSafeInteger(seed) && seed >= 0, 'seed must be a non-negative integer');
const random = mulberry32(seed);
const padChars = ['x', 'y', 'z', 'q', 'w', 'v', 'u', 't'];

let nextEventNumber = 1000;
const SHARED_ID = uuidFrom(1);

const requests = [];
const requestByKey = new Map();
let nextRequestId = 1;

function addRequest(key, tenantName, category, rawEvents, options = {}) {
  const tenant = TENANTS[tenantName];
  const events = rawEvents.map((item) =>
    item && item.event ? item : { event: item, role: 'new', sourceRequestId: 0 },
  );
  const described = describeEnvelope({
    project: tenant.project,
    environment: tenant.environment,
    events: events.map((item) => item.event),
    targetBytes: options.targetBytes ?? null,
    padChar: padChars[(seed + nextRequestId) % padChars.length],
  });
  const request = {
    requestId: nextRequestId,
    key,
    tenant: tenantName,
    project: tenant.project,
    environment: tenant.environment,
    keyId: tenant.keyId,
    submissionId: described.submissionId,
    batchDigestV1: described.batchDigestV1,
    batchDigestV2: described.batchDigestV2,
    canonicalBytes: described.canonicalBytes,
    itemCount: events.length,
    leaseMs: options.leaseMs ?? 60000,
    category,
    events: described.events.map((event, index) => ({
      ...event,
      role: events[index].role,
      sourceRequestId: events[index].sourceRequestId,
    })),
  };
  nextRequestId += 1;
  requests.push(request);
  requestByKey.set(key, request);
  return request;
}

function newEventId() {
  return uuidFrom(nextEventNumber++);
}

function makeBatchEvents(tenantName, count, { sharedFirst = false, paddingKeys = true } = {}) {
  const tenant = TENANTS[tenantName];
  return Array.from({ length: count }, (_, index) => {
    const id = sharedFirst && index === 0 ? SHARED_ID : newEventId();
    return makeEvent(id, tenant.project, tenant.environment, nextEventNumber, paddingKeys);
  });
}

// Base workload generation -------------------------------------------------
const alphaBaseRequests = [];
for (let index = 0; index < profile.alphaBase; index += 1) {
  const events = makeBatchEvents('alpha', 100, { sharedFirst: index === 0 });
  alphaBaseRequests.push(
    addRequest(`alpha_base_${String(index).padStart(4, '0')}`, 'alpha', 'base', events, {
      targetBytes: profile.targetBytes100,
    }),
  );
}

const betaBaseRequests = [];
const betaSourceEvents = new Map();
for (let index = 0; index < profile.betaBase; index += 1) {
  const events = makeBatchEvents('beta', 100, { sharedFirst: index === 0 });
  const request = addRequest(
    `beta_base_${String(index).padStart(4, '0')}`,
    'beta',
    'base',
    events,
    { targetBytes: profile.targetBytes100 },
  );
  betaBaseRequests.push(request);
  if (index < profile.betaOverlap) betaSourceEvents.set(request.requestId, events);
}

const betaOverlapRequests = [];
for (let index = 0; index < profile.betaOverlap; index += 1) {
  const sourceRequest = betaBaseRequests[index];
  const sourceEvents = betaSourceEvents.get(sourceRequest.requestId);
  assert(sourceEvents, `missing beta overlap source ${index}`);
  const tenant = TENANTS.beta;
  const oldEvents = sourceEvents.slice(0, profile.overlapOldItems).map((event) => ({
    event: structuredClone(event),
    role: 'old',
    sourceRequestId: sourceRequest.requestId,
  }));
  const newEvents = Array.from({ length: 100 - profile.overlapOldItems }, () => ({
    event: makeEvent(newEventId(), tenant.project, tenant.environment, nextEventNumber, false),
    role: 'new',
    sourceRequestId: 0,
  }));
  const request = addRequest(`beta_overlap_${String(index).padStart(4, '0')}`, 'beta', 'overlap', [
    ...oldEvents,
    ...newEvents,
  ]);
  for (let eventIndex = 0; eventIndex < profile.overlapOldItems; eventIndex += 1) {
    assert.equal(
      request.events[eventIndex].digestV1,
      sourceRequest.events[eventIndex].digestV1,
      'overlap old event digest must match source base event',
    );
    assert.equal(request.events[eventIndex].digestV2, sourceRequest.events[eventIndex].digestV2);
  }
  betaOverlapRequests.push(request);
}

const gammaBaseRequests = [];
for (let index = 0; index < profile.gammaBase; index += 1) {
  const events = makeBatchEvents('gamma', 100, { sharedFirst: index === 0 });
  gammaBaseRequests.push(
    addRequest(`gamma_base_${String(index).padStart(4, '0')}`, 'gamma', 'base', events, {
      targetBytes: profile.targetBytes100,
    }),
  );
}

const gammaSmallRequests = [];
for (let index = 0; index < profile.gammaSmall; index += 1) {
  const events = makeBatchEvents('gamma', profile.smallItems);
  gammaSmallRequests.push(
    addRequest(`gamma_small_${String(index).padStart(4, '0')}`, 'gamma', 'small', events, {
      targetBytes: profile.targetBytesSmall,
    }),
  );
}

const gammaPendingRequests = [];
for (let index = 0; index < profile.gammaPending; index += 1) {
  gammaPendingRequests.push(
    addRequest(
      `gamma_pending_${String(index).padStart(4, '0')}`,
      'gamma',
      'pending',
      makeBatchEvents('gamma', 100),
      { targetBytes: profile.targetBytes100, leaseMs: PENDING_LEASE_MS },
    ),
  );
}

function uncertainRequests(count, category, leaseMs, prefix) {
  return Array.from({ length: count }, (_, index) =>
    addRequest(
      `${prefix}_${String(index).padStart(4, '0')}`,
      'gamma',
      category,
      makeBatchEvents('gamma', 100),
      { targetBytes: profile.targetBytes100, leaseMs },
    ),
  );
}

const gammaUncertain1 = uncertainRequests(
  profile.gammaUncertain1,
  'uncertain1',
  60000,
  'gamma_uncertain1',
);
const gammaUncertain2 = uncertainRequests(
  profile.gammaUncertain2,
  'uncertain2',
  5000,
  'gamma_uncertain2',
);
const gammaUncertain3 = uncertainRequests(
  profile.gammaUncertain3,
  'uncertain3',
  1000,
  'gamma_uncertain3',
);

const gammaReleaseRetryRequests = [];
for (let index = 0; index < profile.gammaReleaseRetry; index += 1) {
  gammaReleaseRetryRequests.push(
    addRequest(
      `gamma_release_retry_${String(index).padStart(4, '0')}`,
      'gamma',
      'release_retry',
      makeBatchEvents('gamma', 100),
      { targetBytes: profile.targetBytes100 },
    ),
  );
}

// Duplicate selection and operation plan -----------------------------------
const duplicateAlphaKeys = new Set(
  selectEvenly(profile.alphaBase, profile.duplicateAlpha).map(
    (index) => alphaBaseRequests[index].key,
  ),
);
const betaDuplicatePool = betaBaseRequests.slice(profile.betaOverlap);
const duplicateBetaKeys = new Set(
  selectEvenly(betaDuplicatePool.length, profile.duplicateBeta).map(
    (index) => betaDuplicatePool[index].key,
  ),
);
const gammaDuplicatePool = [...gammaBaseRequests, ...gammaSmallRequests];
const duplicateGammaKeys = new Set(
  selectEvenly(gammaDuplicatePool.length, profile.duplicateGamma).map(
    (index) => gammaDuplicatePool[index].key,
  ),
);

let chainClock = BASE_MS + 100_000;
function nextChainBase() {
  const value = chainClock;
  chainClock += 10_000;
  return value;
}

const bundles = [];

function op(kind, fields) {
  return {
    opKind: kind,
    requestId: fields.requestId ?? 0,
    targetRequestId: fields.targetRequestId ?? 0,
    nowMs: fields.nowMs,
    expectedStatus: fields.expectedStatus,
    project: fields.project,
    environment: fields.environment,
    tenant: fields.tenant,
  };
}

function registerConfirmed(request) {
  return request.requestId;
}

function addSimpleBundle(request, t, { duplicate = false, extraOps = [] } = {}) {
  const ops = [
    op('admit', {
      requestId: request.requestId,
      nowMs: t,
      expectedStatus: 'owner',
      project: request.project,
      environment: request.environment,
      tenant: request.tenant,
    }),
    op('finish_ack', {
      targetRequestId: request.requestId,
      nowMs: t + 1000,
      expectedStatus: 'confirmed',
      project: request.project,
      environment: request.environment,
      tenant: request.tenant,
    }),
  ];
  if (duplicate) {
    ops.push(
      op('duplicate_ack', {
        requestId: request.requestId,
        nowMs: t + 2000,
        expectedStatus: 'duplicate_success',
        project: request.project,
        environment: request.environment,
        tenant: request.tenant,
      }),
    );
  }
  ops.push(...extraOps);
  bundles.push({
    tenant: request.tenant,
    project: request.project,
    ops,
    confirmedRequests: [registerConfirmed(request)],
  });
}

for (const request of alphaBaseRequests) {
  addSimpleBundle(request, nextChainBase(), {
    duplicate: duplicateAlphaKeys.has(request.key),
  });
}

for (const [index, request] of betaBaseRequests.entries()) {
  const t = nextChainBase();
  const extraOps = [];
  const confirmedRequests = [registerConfirmed(request)];
  if (index < profile.betaOverlap) {
    const overlap = betaOverlapRequests[index];
    extraOps.push(
      op('admit', {
        requestId: overlap.requestId,
        nowMs: t + 5000,
        expectedStatus: 'owner',
        project: overlap.project,
        environment: overlap.environment,
        tenant: overlap.tenant,
      }),
      op('finish_ack', {
        targetRequestId: overlap.requestId,
        nowMs: t + 6000,
        expectedStatus: 'confirmed',
        project: overlap.project,
        environment: overlap.environment,
        tenant: overlap.tenant,
      }),
    );
    confirmedRequests.push(registerConfirmed(overlap));
  }
  addSimpleBundle(request, t, {
    duplicate: duplicateBetaKeys.has(request.key),
    extraOps,
  });
  bundles.at(-1).confirmedRequests = confirmedRequests;
}

for (const request of gammaBaseRequests) {
  addSimpleBundle(request, nextChainBase(), {
    duplicate: duplicateGammaKeys.has(request.key),
  });
}
for (const request of gammaSmallRequests) {
  addSimpleBundle(request, nextChainBase(), {
    duplicate: duplicateGammaKeys.has(request.key),
  });
}

for (const request of gammaPendingRequests) {
  bundles.push({
    tenant: request.tenant,
    project: request.project,
    ops: [
      op('admit', {
        requestId: request.requestId,
        nowMs: nextChainBase(),
        expectedStatus: 'owner',
        project: request.project,
        environment: request.environment,
        tenant: request.tenant,
      }),
    ],
    confirmedRequests: [],
  });
}

for (const request of gammaUncertain1) {
  const t = nextChainBase();
  bundles.push({
    tenant: request.tenant,
    project: request.project,
    ops: [
      op('admit', {
        requestId: request.requestId,
        nowMs: t,
        expectedStatus: 'owner',
        project: request.project,
        environment: request.environment,
        tenant: request.tenant,
      }),
      op('finish_uncertain', {
        targetRequestId: request.requestId,
        nowMs: t + 1000,
        expectedStatus: 'uncertain',
        project: request.project,
        environment: request.environment,
        tenant: request.tenant,
      }),
    ],
    confirmedRequests: [],
  });
}

for (const request of gammaUncertain2) {
  const t = nextChainBase();
  bundles.push({
    tenant: request.tenant,
    project: request.project,
    ops: [
      op('admit', {
        requestId: request.requestId,
        nowMs: t,
        expectedStatus: 'owner',
        project: request.project,
        environment: request.environment,
        tenant: request.tenant,
      }),
      op('takeover', {
        requestId: request.requestId,
        nowMs: t + 6000,
        expectedStatus: 'owner',
        project: request.project,
        environment: request.environment,
        tenant: request.tenant,
      }),
      op('finish_refused', {
        targetRequestId: request.requestId,
        nowMs: t + 7000,
        expectedStatus: 'uncertain',
        project: request.project,
        environment: request.environment,
        tenant: request.tenant,
      }),
    ],
    confirmedRequests: [],
  });
}

for (const request of gammaUncertain3) {
  const t = nextChainBase();
  bundles.push({
    tenant: request.tenant,
    project: request.project,
    ops: [
      op('admit', {
        requestId: request.requestId,
        nowMs: t,
        expectedStatus: 'owner',
        project: request.project,
        environment: request.environment,
        tenant: request.tenant,
      }),
      op('expired_ack', {
        targetRequestId: request.requestId,
        nowMs: t + 2000,
        expectedStatus: 'uncertain',
        project: request.project,
        environment: request.environment,
        tenant: request.tenant,
      }),
    ],
    confirmedRequests: [],
  });
}

for (const request of gammaReleaseRetryRequests) {
  const t = nextChainBase();
  bundles.push({
    tenant: request.tenant,
    project: request.project,
    ops: [
      op('admit', {
        requestId: request.requestId,
        nowMs: t,
        expectedStatus: 'owner',
        project: request.project,
        environment: request.environment,
        tenant: request.tenant,
      }),
      op('finish_refused', {
        targetRequestId: request.requestId,
        nowMs: t + 1000,
        expectedStatus: 'released',
        project: request.project,
        environment: request.environment,
        tenant: request.tenant,
      }),
      op('admit', {
        requestId: request.requestId,
        nowMs: t + 5000,
        expectedStatus: 'owner',
        project: request.project,
        environment: request.environment,
        tenant: request.tenant,
      }),
      op('finish_ack', {
        targetRequestId: request.requestId,
        nowMs: t + 6000,
        expectedStatus: 'confirmed',
        project: request.project,
        environment: request.environment,
        tenant: request.tenant,
      }),
    ],
    confirmedRequests: [registerConfirmed(request)],
  });
}

const randomizedBundles = shuffled(bundles, random);
const clientOps = Array.from({ length: CLIENTS }, () => []);
const clientConfirmed = Array.from({ length: CLIENTS }, () => []);
const clientClock = Array.from({ length: CLIENTS }, () => BASE_MS + 100_000);

for (const bundle of randomizedBundles) {
  let client = 0;
  for (let candidate = 1; candidate < CLIENTS; candidate += 1) {
    if (clientOps[candidate].length < clientOps[client].length) client = candidate;
  }
  clientOps[client].push(...bundle.ops);
  clientConfirmed[client].push(...bundle.confirmedRequests);
  for (const item of bundle.ops) {
    if (item.nowMs > clientClock[client]) clientClock[client] = item.nowMs;
  }
}

const maxOpsPerClient = Math.max(...clientOps.map((ops) => ops.length));
assert(maxOpsPerClient > WARMUP_OPS_PER_CLIENT, 'not enough admission operations for warm-up');
for (let client = 0; client < CLIENTS; client += 1) {
  assert(clientConfirmed[client].length > 0, `client ${client} has no confirmed request`);
  let padIndex = 0;
  while (clientOps[client].length < maxOpsPerClient) {
    const confirmedId = clientConfirmed[client][padIndex % clientConfirmed[client].length];
    const request = requests.find((item) => item.requestId === confirmedId);
    clientClock[client] += 1000;
    clientOps[client].push(
      op('duplicate_ack', {
        requestId: confirmedId,
        nowMs: clientClock[client],
        expectedStatus: 'duplicate_success',
        project: request.project,
        environment: request.environment,
        tenant: request.tenant,
      }),
    );
    padIndex += 1;
  }
  assert.equal(clientOps[client].length, maxOpsPerClient);
}

const operations = [];
for (let client = 0; client < CLIENTS; client += 1) {
  clientOps[client].forEach((item, seq) => {
    operations.push({
      clientId: client,
      seq,
      opKind: item.opKind,
      requestId: item.requestId,
      targetRequestId: item.targetRequestId,
      nowMs: item.nowMs,
      expectedStatus: item.expectedStatus,
      isWarmup: seq < WARMUP_OPS_PER_CLIENT,
      project: item.project,
      environment: item.environment,
    });
  });
}

// Lookup plan: every admission request is looked up once, balanced across clients.
const lookupSources = Array.from({ length: CLIENTS }, () => []);
requests.forEach((request, index) => {
  lookupSources[index % CLIENTS].push(request);
});
const maxLookupsPerClient = Math.max(...lookupSources.map((list) => list.length));
assert(maxLookupsPerClient > WARMUP_LOOKUPS_PER_CLIENT, 'not enough lookups for warm-up');
for (let client = 0; client < CLIENTS; client += 1) {
  let padIndex = 0;
  while (lookupSources[client].length < maxLookupsPerClient) {
    lookupSources[client].push(lookupSources[client][padIndex % lookupSources[client].length]);
    padIndex += 1;
  }
  assert.equal(lookupSources[client].length, maxLookupsPerClient);
}
const lookups = [];
for (let client = 0; client < CLIENTS; client += 1) {
  lookupSources[client].forEach((request, seq) => {
    lookups.push({
      clientId: client,
      seq,
      sourceRequestId: request.requestId,
      isWarmup: seq < WARMUP_LOOKUPS_PER_CLIENT,
      project: request.project,
      environment: request.environment,
    });
  });
}

// Expected state derived from the deterministic workload plan --------------
function zeroMap(keys) {
  return Object.fromEntries(keys.map((key) => [key, 0]));
}

function emptyProject() {
  return {
    submissions: 0,
    cycles_total: 0,
    cycles_by_state: zeroMap(['confirmed', 'publishing', 'uncertain', 'released']),
    cycles_positive_evidence: 0,
    cycles_sticky_uncertainty: 0,
    attempts_total: 0,
    attempts_by_outcome: zeroMap([
      'ack',
      'refused',
      'uncertain',
      'stale_ack',
      'stale_refused',
      'stale_uncertain',
      'publishing',
    ]),
    attempts_positive_evidence: 0,
    identities_total: 0,
    identities_by_state: zeroMap(['confirmed', 'pending', 'uncertain', 'released']),
    identities_tombstone: 0,
    links_total: 0,
    links_by_state: zeroMap(['active', 'released']),
    submissions_latest_state: zeroMap(['confirmed', 'publishing', 'uncertain', 'released']),
    usage_events: 0,
    usage_bytes: 0,
    usage_rows: 1,
  };
}

const projectsExpected = {};
for (const tenantName of Object.keys(TENANTS)) {
  projectsExpected[TENANTS[tenantName].project] = emptyProject();
}

function addCycle(projectExpected, state, { positive = false, sticky = false } = {}) {
  projectExpected.cycles_total += 1;
  projectExpected.cycles_by_state[state] += 1;
  if (positive) projectExpected.cycles_positive_evidence += 1;
  if (sticky) projectExpected.cycles_sticky_uncertainty += 1;
}

function addAttempt(projectExpected, outcome, { positive = false } = {}) {
  projectExpected.attempts_total += 1;
  projectExpected.attempts_by_outcome[outcome] += 1;
  if (positive) projectExpected.attempts_positive_evidence += 1;
}

function addConfirmedRequest(projectExpected, request, identityCount) {
  addCycle(projectExpected, 'confirmed', { positive: true });
  addAttempt(projectExpected, 'ack', { positive: true });
  projectExpected.identities_total += identityCount;
  projectExpected.identities_by_state.confirmed += identityCount;
  projectExpected.links_total += request.itemCount;
  projectExpected.links_by_state.active += request.itemCount;
  projectExpected.usage_events += request.itemCount;
  projectExpected.usage_bytes += request.canonicalBytes;
  projectExpected.submissions_latest_state.confirmed += 1;
}

for (const request of requests) {
  const projectExpected = projectsExpected[request.project];
  assert(projectExpected, `unknown project ${request.project}`);
  projectExpected.submissions += 1;
  switch (request.category) {
    case 'base':
    case 'small': {
      addConfirmedRequest(projectExpected, request, request.itemCount);
      break;
    }
    case 'overlap': {
      const newCount = request.events.filter((event) => event.role === 'new').length;
      addConfirmedRequest(projectExpected, request, newCount);
      break;
    }
    case 'pending': {
      addCycle(projectExpected, 'publishing');
      addAttempt(projectExpected, 'publishing');
      projectExpected.identities_total += request.itemCount;
      projectExpected.identities_by_state.pending += request.itemCount;
      projectExpected.links_total += request.itemCount;
      projectExpected.links_by_state.active += request.itemCount;
      projectExpected.usage_events += request.itemCount;
      projectExpected.usage_bytes += request.canonicalBytes;
      projectExpected.submissions_latest_state.publishing += 1;
      break;
    }
    case 'uncertain1': {
      addCycle(projectExpected, 'uncertain', { sticky: true });
      addAttempt(projectExpected, 'uncertain');
      projectExpected.identities_total += request.itemCount;
      projectExpected.identities_by_state.uncertain += request.itemCount;
      projectExpected.links_total += request.itemCount;
      projectExpected.links_by_state.active += request.itemCount;
      projectExpected.usage_events += request.itemCount;
      projectExpected.usage_bytes += request.canonicalBytes;
      projectExpected.submissions_latest_state.uncertain += 1;
      break;
    }
    case 'uncertain2': {
      addCycle(projectExpected, 'uncertain', { sticky: true });
      addAttempt(projectExpected, 'uncertain');
      addAttempt(projectExpected, 'refused');
      projectExpected.identities_total += request.itemCount;
      projectExpected.identities_by_state.uncertain += request.itemCount;
      projectExpected.links_total += request.itemCount;
      projectExpected.links_by_state.active += request.itemCount;
      projectExpected.usage_events += request.itemCount;
      projectExpected.usage_bytes += request.canonicalBytes;
      projectExpected.submissions_latest_state.uncertain += 1;
      break;
    }
    case 'uncertain3': {
      addCycle(projectExpected, 'uncertain', { sticky: true });
      addAttempt(projectExpected, 'stale_ack', { positive: true });
      projectExpected.identities_total += request.itemCount;
      projectExpected.identities_by_state.uncertain += request.itemCount;
      projectExpected.links_total += request.itemCount;
      projectExpected.links_by_state.active += request.itemCount;
      projectExpected.usage_events += request.itemCount;
      projectExpected.usage_bytes += request.canonicalBytes;
      projectExpected.submissions_latest_state.uncertain += 1;
      break;
    }
    case 'release_retry': {
      addCycle(projectExpected, 'released');
      addAttempt(projectExpected, 'refused');
      addCycle(projectExpected, 'confirmed', { positive: true });
      addAttempt(projectExpected, 'ack', { positive: true });
      projectExpected.identities_total += request.itemCount;
      projectExpected.identities_by_state.confirmed += request.itemCount;
      projectExpected.links_total += 2 * request.itemCount;
      projectExpected.links_by_state.released += request.itemCount;
      projectExpected.links_by_state.active += request.itemCount;
      projectExpected.usage_events += request.itemCount;
      projectExpected.usage_bytes += request.canonicalBytes;
      projectExpected.submissions_latest_state.confirmed += 1;
      break;
    }
    default:
      throw new Error(`unknown request category ${request.category}`);
  }
}

const totalsExpected = emptyProject();
for (const projectExpected of Object.values(projectsExpected)) {
  totalsExpected.submissions += projectExpected.submissions;
  totalsExpected.cycles_total += projectExpected.cycles_total;
  for (const key of Object.keys(totalsExpected.cycles_by_state)) {
    totalsExpected.cycles_by_state[key] += projectExpected.cycles_by_state[key];
  }
  totalsExpected.cycles_positive_evidence += projectExpected.cycles_positive_evidence;
  totalsExpected.cycles_sticky_uncertainty += projectExpected.cycles_sticky_uncertainty;
  totalsExpected.attempts_total += projectExpected.attempts_total;
  for (const key of Object.keys(totalsExpected.attempts_by_outcome)) {
    totalsExpected.attempts_by_outcome[key] += projectExpected.attempts_by_outcome[key];
  }
  totalsExpected.attempts_positive_evidence += projectExpected.attempts_positive_evidence;
  totalsExpected.identities_total += projectExpected.identities_total;
  for (const key of Object.keys(totalsExpected.identities_by_state)) {
    totalsExpected.identities_by_state[key] += projectExpected.identities_by_state[key];
  }
  totalsExpected.identities_tombstone += projectExpected.identities_tombstone;
  totalsExpected.links_total += projectExpected.links_total;
  for (const key of Object.keys(totalsExpected.links_by_state)) {
    totalsExpected.links_by_state[key] += projectExpected.links_by_state[key];
  }
  for (const key of Object.keys(totalsExpected.submissions_latest_state)) {
    totalsExpected.submissions_latest_state[key] += projectExpected.submissions_latest_state[key];
  }
  totalsExpected.usage_events += projectExpected.usage_events;
  totalsExpected.usage_bytes += projectExpected.usage_bytes;
  totalsExpected.usage_rows = 3;
}

const countsExpected = {
  write_keys: 3,
  policies: 3,
  project_usage: 3,
  rate_buckets: 12,
  submissions: totalsExpected.submissions,
  cycles: totalsExpected.cycles_total,
  attempts: totalsExpected.attempts_total,
  event_index: totalsExpected.identities_total,
  event_links: totalsExpected.links_total,
  event_store: 0,
  retired_scopes: 0,
  scope_recovery: 3,
  retention_state: 1,
};

const sharedRequests = [
  requestByKey.get('alpha_base_0000'),
  requestByKey.get('beta_base_0000'),
  requestByKey.get('gamma_base_0000'),
];
for (const request of sharedRequests) {
  assert.equal(request.events[0].id, SHARED_ID);
}
const sharedDigests = new Set(sharedRequests.map((request) => request.events[0].digestV1));
assert.equal(sharedDigests.size, 3, 'shared UUID must have distinct tenant digests');

const operationKindCounts = {};
const operationStatusCounts = {};
const operationKindStatusCounts = {};
for (const item of operations) {
  operationKindCounts[item.opKind] = (operationKindCounts[item.opKind] ?? 0) + 1;
  operationStatusCounts[item.expectedStatus] =
    (operationStatusCounts[item.expectedStatus] ?? 0) + 1;
  const key = `${item.opKind}/${item.expectedStatus}`;
  operationKindStatusCounts[key] = (operationKindStatusCounts[key] ?? 0) + 1;
}

const categoryCounts = {};
for (const request of requests) {
  categoryCounts[request.category] = (categoryCounts[request.category] ?? 0) + 1;
}

const churn = {
  alpha: profile.churnAlpha,
  beta: profile.churnBeta,
  gamma: profile.churnGamma,
  total: profile.churnAlpha + profile.churnBeta + profile.churnGamma,
  tombstone_ms: BASE_MS + TOMBSTONE_OFFSET_MS,
};
assert(churn.alpha <= projectsExpected['prj_capacity_alpha'].identities_by_state.confirmed);
assert(churn.beta <= projectsExpected['prj_capacity_beta'].identities_by_state.confirmed);
assert(churn.gamma <= projectsExpected['prj_capacity_gamma'].identities_by_state.confirmed);

const overlapOldEvents = profile.betaOverlap * profile.overlapOldItems;
const overlapNewEvents = profile.betaOverlap * (100 - profile.overlapOldItems);
const releaseRetryEvents = profile.gammaReleaseRetry * 100;
const duplicateSuccessOps = operationStatusCounts.duplicate_success ?? 0;

const expectations = {
  seed,
  profile: profileName,
  base_ms: BASE_MS,
  clients: CLIENTS,
  warmup_ops_per_client: WARMUP_OPS_PER_CLIENT,
  warmup_lookups_per_client: WARMUP_LOOKUPS_PER_CLIENT,
  category_counts: categoryCounts,
  counts: countsExpected,
  projects: projectsExpected,
  totals: totalsExpected,
  admission: {
    clients: CLIENTS,
    ops_per_client: maxOpsPerClient,
    total_ops: operations.length,
    warmup_ops_per_client: WARMUP_OPS_PER_CLIENT,
    warmup_total: CLIENTS * WARMUP_OPS_PER_CLIENT,
    measured_total: operations.length - CLIENTS * WARMUP_OPS_PER_CLIENT,
    kind_counts: operationKindCounts,
    status_counts: operationStatusCounts,
    kind_status_counts: operationKindStatusCounts,
  },
  lookup: {
    clients: CLIENTS,
    ops_per_client: maxLookupsPerClient,
    total_ops: lookups.length,
    warmup_ops_per_client: WARMUP_LOOKUPS_PER_CLIENT,
    warmup_total: CLIENTS * WARMUP_LOOKUPS_PER_CLIENT,
    measured_total: lookups.length - CLIENTS * WARMUP_LOOKUPS_PER_CLIENT,
  },
  shared: {
    event_id: SHARED_ID,
    identity_rows: 3,
    linked_rows: 3 + (profile.betaOverlap > 0 ? 1 : 0),
    distinct_digests: 3,
    scopes: 3,
  },
  overlap: {
    requests: profile.betaOverlap,
    old_events: overlapOldEvents,
    new_events: overlapNewEvents,
    old_active_links_each: 2,
    new_active_links_each: 1,
  },
  release_retry: {
    requests: profile.gammaReleaseRetry,
    events: releaseRetryEvents,
    released_links: releaseRetryEvents,
    retry_active_links: releaseRetryEvents,
    released_cycles: profile.gammaReleaseRetry,
    retry_cycles: profile.gammaReleaseRetry,
  },
  duplicates: {
    duplicate_success_ops: duplicateSuccessOps,
    selected_alpha: profile.duplicateAlpha,
    selected_beta: profile.duplicateBeta,
    selected_gamma: profile.duplicateGamma,
  },
  churn,
};

// Write deterministic workload files ----------------------------------------
mkdirSync(outDir, { recursive: true });
const files = {};

function writeTsv(name, rows) {
  const text = `${rows.map((row) => row.join('\t')).join('\n')}\n`;
  writeFileSync(join(outDir, name), text);
  files[name] = createHash('sha256').update(text, 'utf8').digest('hex');
}

writeTsv(
  'requests.tsv',
  requests.map((request) => [
    request.requestId,
    request.key,
    request.tenant,
    request.project,
    request.environment,
    request.keyId,
    request.submissionId,
    request.batchDigestV1,
    request.batchDigestV2,
    request.canonicalBytes,
    request.itemCount,
    request.leaseMs,
    request.category,
  ]),
);

writeTsv(
  'request_events.tsv',
  requests.flatMap((request) =>
    request.events.map((event, index) => [
      request.requestId,
      index + 1,
      event.id,
      event.digestV1,
      event.digestV2,
      event.role,
      event.sourceRequestId,
    ]),
  ),
);

writeTsv(
  'operations.tsv',
  operations.map((item) => [
    item.clientId,
    item.seq,
    item.opKind,
    item.requestId,
    item.targetRequestId,
    item.nowMs,
    item.expectedStatus,
    item.isWarmup ? 'true' : 'false',
    item.project,
    item.environment,
  ]),
);

writeTsv(
  'lookups.tsv',
  lookups.map((item) => [
    item.clientId,
    item.seq,
    item.sourceRequestId,
    item.isWarmup ? 'true' : 'false',
    item.project,
    item.environment,
  ]),
);

writeTsv(
  'expectations.tsv',
  Object.entries(expectations).map(([name, value]) => [name, JSON.stringify(value)]),
);

const columns = {
  requests: [
    'request_id',
    'request_key',
    'tenant',
    'project',
    'environment',
    'key_id',
    'submission_id',
    'batch_digest_v1',
    'batch_digest_v2',
    'canonical_bytes',
    'item_count',
    'lease_ms',
    'category',
  ],
  request_events: [
    'request_id',
    'ordinal',
    'event_id',
    'digest_v1',
    'digest_v2',
    'event_role',
    'source_request_id',
  ],
  operations: [
    'client_id',
    'seq',
    'op_kind',
    'request_id',
    'target_request_id',
    'now_ms',
    'expected_status',
    'is_warmup',
    'project',
    'environment',
  ],
  lookups: ['client_id', 'seq', 'source_request_id', 'is_warmup', 'project', 'environment'],
  expectations: ['name', 'value'],
};

const meta = {
  format: 1,
  generator: 'experiments/quota-capacity/generate-workload.mjs',
  seed,
  profile: profileName,
  baseMs: BASE_MS,
  clients: CLIENTS,
  warmupOpsPerClient: WARMUP_OPS_PER_CLIENT,
  warmupLookupsPerClient: WARMUP_LOOKUPS_PER_CLIENT,
  tenants: TENANTS,
  profileParameters: profile,
  composition: {
    requests: requests.length,
    requestEvents: requests.reduce((sum, request) => sum + request.itemCount, 0),
    uniqueEventIds: new Set(requests.flatMap((request) => request.events.map((e) => e.id))).size,
    categories: categoryCounts,
    canonicalBytesByProject: Object.fromEntries(
      Object.entries(projectsExpected).map(([project]) => [
        project,
        requests
          .filter((request) => request.project === project)
          .reduce((sum, request) => sum + request.canonicalBytes, 0),
      ]),
    ),
    maxEnvelopeBytes: Math.max(...requests.map((request) => request.canonicalBytes)),
    minEnvelopeBytes: Math.min(...requests.map((request) => request.canonicalBytes)),
    operations: operations.length,
    lookups: lookups.length,
    sharedEventId: SHARED_ID,
  },
  workloadColumns: columns,
  files,
};

const metaText = `${JSON.stringify(meta, null, 2)}\n`;
writeFileSync(join(outDir, 'meta.json'), metaText);
files['meta.json'] = createHash('sha256').update(metaText, 'utf8').digest('hex');
writeFileSync(
  join(outDir, 'manifest.sha256'),
  Object.entries(files)
    .map(([name, hash]) => `${hash}  ${name}`)
    .join('\n') + '\n',
);

process.stderr.write(
  `generated ${requests.length} requests, ${operations.length} admission operations, ${lookups.length} lookups in ${outDir}\n`,
);
