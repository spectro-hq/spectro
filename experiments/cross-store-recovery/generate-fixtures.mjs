import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';

import {
  MAX_ENVELOPE_BYTES,
  MAX_EVENT_BYTES,
  serializedByteLength,
  validateEnvelope,
  validateEvent,
} from '../../packages/protocol/dist/src/index.js';

import { canonicalize, fixtureEventId, hmacHex, submissionId } from './lib.mjs';

const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const NOW_MS = BASE_MS + RETENTION_MS;
const LEGACY_CUTOVER_MS = BASE_MS;
const RECOVERY_FLOOR_MS = NOW_MS;
const MINIMUM_TRUSTED_REVISION = 2;

// Public deterministic test vectors only; not credentials or KMS material.
const DIGEST_KEYS = new Map([
  [1, 'spectro-c3-offline-public-dummy-v1'],
  [2, 'spectro-c3-offline-public-dummy-v2'],
]);
const POLICY_KEY = 'spectro-c3-offline-public-policy-dummy';
const ALERT_SECRET_KEY_HEX = '63'.repeat(32);

const AP = { project: 'prj_c3_alpha', environment: 'production', keyId: 'key_c3_alpha_prod' };
const BP = { project: 'prj_c3_beta', environment: 'production', keyId: 'key_c3_beta_prod' };
const RT = { project: 'prj_c3_retired', environment: 'production', keyId: 'key_c3_retired_prod' };

function makeEvent(idNumber, name, scope, timestampMs) {
  return {
    id: fixtureEventId(idNumber),
    type: 'custom',
    name: 'c3_probe',
    version: 1,
    timestamp: timestampMs,
    context: {
      sdk: { name: 'spectro-c3-offline-fixture', version: '0.0.0' },
      project: { id: scope.project },
      environment: scope.environment,
    },
    payload: { properties: { event: name, synthetic: true, id: idNumber } },
  };
}

function batchDigestsFor(events) {
  const batchChunks = [Buffer.from('spectro-event-batch-v1\0', 'utf8')];
  for (const event of events) {
    const eventBytes = Buffer.from(canonicalize(event), 'utf8');
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(eventBytes.length);
    batchChunks.push(length, eventBytes);
  }
  const batchBytes = Buffer.concat(batchChunks);
  return Object.fromEntries(
    [1, 2].map((version) => [version, hmacHex(DIGEST_KEYS.get(version), batchBytes)]),
  );
}

function describeFixture({ name, scope, event, sentAt }) {
  const envelope = { version: 1, sentAt, items: [{ type: 'event', payload: event }] };
  const eventValidation = validateEvent(event);
  assert(eventValidation.success, `${name}: invalid event: ${JSON.stringify(eventValidation)}`);
  assert(serializedByteLength(event) <= MAX_EVENT_BYTES, `${name}: event exceeds protocol bound`);
  const envelopeValidation = validateEnvelope(envelope);
  assert(
    envelopeValidation.success,
    `${name}: invalid envelope: ${JSON.stringify(envelopeValidation)}`,
  );
  const canonicalEnvelope = canonicalize(envelope);
  const canonicalBytes = Buffer.byteLength(canonicalEnvelope, 'utf8');
  assert(canonicalBytes <= MAX_ENVELOPE_BYTES, `${name}: envelope exceeds protocol bound`);
  assert(
    serializedByteLength(envelope) <= MAX_ENVELOPE_BYTES,
    `${name}: wire envelope exceeds protocol bound`,
  );
  const eventBytes = Buffer.from(canonicalize(event), 'utf8');
  return {
    name,
    keyId: scope.keyId,
    project: scope.project,
    environment: scope.environment,
    eventId: event.id,
    event,
    envelope,
    submissionId: submissionId(scope.project, scope.environment, [event]),
    canonicalBytes,
    batchDigests: batchDigestsFor([event]),
    eventDigests: Object.fromEntries(
      [1, 2].map((version) => [version, hmacHex(DIGEST_KEYS.get(version), eventBytes)]),
    ),
  };
}

function eventRecord(name, idNumber, scope, timestampMs, sentAt = timestampMs) {
  return describeFixture({
    name,
    scope,
    event: makeEvent(idNumber, name, scope, timestampMs),
    sentAt,
  });
}

const events = {};
const add = (record) => {
  events[record.name] = record;
  return record;
};

const apOld = add(eventRecord('ap_old_v1', 101, AP, BASE_MS));
add(eventRecord('ap_legacy', 102, AP, BASE_MS));
const apNewExisting = add(eventRecord('ap_new_existing_v2', 103, AP, NOW_MS - 10_000));
const apNewPending = add(eventRecord('ap_new_pending_v2', 104, AP, NOW_MS - 5_000));
add(eventRecord('ap_hold_publishing', 105, AP, NOW_MS - 30_000));
add(eventRecord('ap_hold_uncertain_broker', 106, AP, NOW_MS - 70_000));
add(eventRecord('ap_hold_uncertain_absent', 107, AP, NOW_MS - 40_000));
const apOldReplay = describeFixture({
  name: 'ap_old_replay',
  scope: AP,
  event: structuredClone(apOld.event),
  sentAt: NOW_MS - 1_000,
});
events.ap_old_replay = apOldReplay;
add(eventRecord('bp_old_v2', 201, BP, BASE_MS));
add(eventRecord('bp_new_v2', 202, BP, NOW_MS - 10_000));
add(eventRecord('rt_event_v2', 301, RT, NOW_MS - 10_000));
add(eventRecord('ap_probe_new', 108, AP, NOW_MS, NOW_MS + 2_000));
add(eventRecord('ap_unknown_event', 199, AP, NOW_MS, NOW_MS));
add(eventRecord('rt_probe_new', 399, RT, NOW_MS, NOW_MS + 3_000));

const conflictEvent = structuredClone(apNewExisting.event);
conflictEvent.payload = {
  properties: { event: 'ap_conflict_variant', synthetic: true, conflict: true },
};
events.ap_conflict_event = describeFixture({
  name: 'ap_conflict_event',
  scope: AP,
  event: conflictEvent,
  sentAt: NOW_MS + 1_000,
});
assert.equal(events.ap_conflict_event.eventId, apNewExisting.eventId);
assert.notEqual(
  events.ap_conflict_event.eventDigests[2],
  apNewExisting.eventDigests[2],
  'conflict variant must change the content digest',
);

function signedPolicy(policy) {
  const text = JSON.stringify(policy);
  return {
    text,
    signature: hmacHex(POLICY_KEY, Buffer.from(text, 'utf8')),
  };
}

const oldPolicy = signedPolicy({
  recoveryFloorMs: 0,
  requiredKeyVersions: [1],
  retired: [],
  revision: 1,
});
const currentPolicy = signedPolicy({
  recoveryFloorMs: RECOVERY_FLOOR_MS,
  requiredKeyVersions: [1, 2],
  retired: [[RT.project, RT.environment]],
  revision: 2,
});

const knownAnswers = [1, 2].map((version) => {
  const input = `spectro-c3-known-answer-v${version}`;
  return {
    version,
    input,
    tag: hmacHex(DIGEST_KEYS.get(version), Buffer.from(input, 'utf8')),
  };
});

function encryptChannelSecret(channelId, projectId, environment, revision, plaintext) {
  // Synthetic fixture vector with a distinct per-channel deterministic nonce
  // and a public dummy key. No production confidentiality is claimed or used.
  const nonce = createHash('sha256')
    .update(`spectro-c3-offline-nonce:${channelId}`)
    .digest()
    .subarray(0, 12);
  const associatedData = `notification-channel:${channelId}:${projectId}:${environment}:${revision}`;
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(ALERT_SECRET_KEY_HEX, 'hex'), nonce);
  cipher.setAAD(Buffer.from(associatedData, 'utf8'), { plaintextLength: 0 });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    ciphertextHex: ciphertext.toString('hex'),
    nonceHex: nonce.toString('hex'),
    authenticationTagHex: cipher.getAuthTag().toString('hex'),
  };
}

const organizationId = 'org_c3_offline';
const userId = 'usr_c3_offline';
const fingerprintDisabled = 'a'.repeat(32);
const fingerprintPrivate = 'b'.repeat(32);
const payload = (deliveryId, ruleId, fingerprint, sourceEventId, admittedAt) => ({
  deliveryId,
  ruleId,
  ruleRevision: 1,
  ruleType: 'new_issue',
  projectId: AP.project,
  environment: AP.environment,
  fingerprint,
  sourceEventId,
  admittedAt,
  evidencePath: `/app/issues?project=${AP.project}&environment=${AP.environment}&source=live&fingerprint=${fingerprint}`,
});
const channels = [
  {
    id: 'nch_c3_disabled',
    organizationId,
    projectId: AP.project,
    environment: AP.environment,
    type: 'webhook',
    label: 'Synthetic disabled webhook',
    destinationHint: 'disabled.example.invalid',
    enabled: false,
    revision: 1,
    createdBy: userId,
    ...encryptChannelSecret(
      'nch_c3_disabled',
      AP.project,
      AP.environment,
      1,
      JSON.stringify({
        type: 'webhook',
        url: 'https://disabled.example.invalid/hook',
        signingSecret: 'synthetic-disabled-signing-secret-0001',
      }),
    ),
  },
  {
    id: 'nch_c3_private',
    organizationId,
    projectId: AP.project,
    environment: AP.environment,
    type: 'webhook',
    label: 'Synthetic private-address webhook',
    destinationHint: '10.20.30.40',
    enabled: true,
    revision: 1,
    createdBy: userId,
    ...encryptChannelSecret(
      'nch_c3_private',
      AP.project,
      AP.environment,
      1,
      JSON.stringify({
        type: 'webhook',
        url: 'https://10.20.30.40/hook',
        signingSecret: 'synthetic-private-signing-secret-0002',
      }),
    ),
  },
];
const rules = [
  {
    id: 'alr_c3_disabled',
    organizationId,
    projectId: AP.project,
    environment: AP.environment,
    type: 'new_issue',
    label: 'Synthetic disabled alert',
    config: { cooldownSeconds: 60 },
    enabled: true,
    revision: 1,
    createdBy: userId,
  },
  {
    id: 'alr_c3_private',
    organizationId,
    projectId: AP.project,
    environment: AP.environment,
    type: 'new_issue',
    label: 'Synthetic private-address alert',
    config: { cooldownSeconds: 60 },
    enabled: true,
    revision: 1,
    createdBy: userId,
  },
];
const deliveries = [
  {
    id: 'dlv_c3_disabled_queued',
    organizationId,
    projectId: AP.project,
    environment: AP.environment,
    ruleId: 'alr_c3_disabled',
    ruleRevision: 1,
    channelId: 'nch_c3_disabled',
    idempotencyKey: 'c3:disabled:queued',
    ruleType: 'new_issue',
    sourceEventId: apNewExisting.eventId,
    fingerprint: fingerprintDisabled,
    payload: payload(
      'dlv_c3_disabled_queued',
      'alr_c3_disabled',
      fingerprintDisabled,
      apNewExisting.eventId,
      NOW_MS - 10_000,
    ),
    state: 'queued',
    attemptCount: 0,
    nextAttemptAt: '2026-01-01T00:00:00.000Z',
    deliveredAt: null,
    lastErrorCode: null,
  },
  {
    id: 'dlv_c3_private_queued',
    organizationId,
    projectId: AP.project,
    environment: AP.environment,
    ruleId: 'alr_c3_private',
    ruleRevision: 1,
    channelId: 'nch_c3_private',
    idempotencyKey: 'c3:private:queued',
    ruleType: 'new_issue',
    sourceEventId: apNewPending.eventId,
    fingerprint: fingerprintPrivate,
    payload: payload(
      'dlv_c3_private_queued',
      'alr_c3_private',
      fingerprintPrivate,
      apNewPending.eventId,
      NOW_MS - 5_000,
    ),
    state: 'queued',
    attemptCount: 0,
    nextAttemptAt: '2026-01-01T00:00:00.000Z',
    deliveredAt: null,
    lastErrorCode: null,
  },
  {
    id: 'dlv_c3_delivered_history',
    organizationId,
    projectId: AP.project,
    environment: AP.environment,
    ruleId: 'alr_c3_disabled',
    ruleRevision: 1,
    channelId: 'nch_c3_disabled',
    idempotencyKey: 'c3:disabled:delivered-history',
    ruleType: 'new_issue',
    sourceEventId: apOld.eventId,
    fingerprint: fingerprintDisabled,
    payload: payload(
      'dlv_c3_delivered_history',
      'alr_c3_disabled',
      fingerprintDisabled,
      apOld.eventId,
      BASE_MS,
    ),
    state: 'delivered',
    attemptCount: 3,
    nextAttemptAt: '2026-01-02T00:00:00.000Z',
    deliveredAt: '2026-01-02T00:00:00.000Z',
    lastErrorCode: null,
  },
  {
    id: 'dlv_c3_suppressed_history',
    organizationId,
    projectId: AP.project,
    environment: AP.environment,
    ruleId: 'alr_c3_disabled',
    ruleRevision: 1,
    channelId: 'nch_c3_disabled',
    idempotencyKey: 'c3:disabled:suppressed-history',
    ruleType: 'new_issue',
    sourceEventId: apNewExisting.eventId,
    fingerprint: fingerprintDisabled,
    payload: payload(
      'dlv_c3_suppressed_history',
      'alr_c3_disabled',
      fingerprintDisabled,
      apNewExisting.eventId,
      NOW_MS - 10_000,
    ),
    state: 'suppressed',
    attemptCount: 0,
    nextAttemptAt: '2026-01-01T00:00:00.000Z',
    deliveredAt: null,
    lastErrorCode: 'destination_disabled',
  },
];

const schedule = {
  ap_old_v1: {
    admitAtMs: BASE_MS,
    leaseMs: 60_000,
    confirmAtMs: BASE_MS + 1_000,
    processAtMs: BASE_MS + 1_000,
    digestVersion: 1,
    publishAtMs: BASE_MS,
    ackDelivery: true,
  },
  ap_legacy: {
    processAtMs: BASE_MS + 2_000,
    digestVersion: 1,
    legacy: true,
  },
  bp_old_v2: {
    admitAtMs: BASE_MS,
    leaseMs: 60_000,
    confirmAtMs: BASE_MS + 1_000,
    processAtMs: BASE_MS + 3_000,
    digestVersion: 2,
    publishAtMs: BASE_MS,
    ackDelivery: true,
  },
  bp_new_v2: {
    admitAtMs: NOW_MS - 10_000,
    leaseMs: 60_000,
    confirmAtMs: NOW_MS - 9_000,
    processAtMs: NOW_MS - 3_000,
    digestVersion: 2,
    publishAtMs: NOW_MS - 10_000,
    ackDelivery: true,
  },
  rt_event_v2: {
    admitAtMs: NOW_MS - 10_000,
    leaseMs: 60_000,
    confirmAtMs: NOW_MS - 9_000,
    processAtMs: NOW_MS - 2_000,
    digestVersion: 2,
    publishAtMs: NOW_MS - 10_000,
    ackDelivery: true,
  },
  ap_new_existing_v2: {
    admitAtMs: NOW_MS - 10_000,
    leaseMs: 60_000,
    confirmAtMs: NOW_MS - 9_000,
    processAtMs: NOW_MS - 4_000,
    digestVersion: 2,
    publishAtMs: NOW_MS - 10_000,
    ackDelivery: true,
  },
  ap_new_pending_v2: {
    admitAtMs: NOW_MS - 5_000,
    leaseMs: 60_000,
    confirmAtMs: NOW_MS - 4_000,
    digestVersion: 2,
    publishAtMs: NOW_MS - 5_000,
    pending: true,
  },
  ap_hold_publishing: {
    admitAtMs: NOW_MS - 30_000,
    leaseMs: 60_000,
    digestVersion: 2,
    hold: 'publishing',
  },
  ap_hold_uncertain_broker: {
    admitAtMs: NOW_MS - 70_000,
    leaseMs: 1_000,
    takeoverAtMs: NOW_MS - 68_000,
    takeoverLeaseMs: 60_000,
    digestVersion: 2,
    hold: 'uncertain_broker',
    publishAtMs: NOW_MS - 70_000,
    pending: true,
  },
  ap_hold_uncertain_absent: {
    admitAtMs: NOW_MS - 40_000,
    leaseMs: 1_000,
    takeoverAtMs: NOW_MS - 38_000,
    takeoverLeaseMs: 60_000,
    finishUncertainAtMs: NOW_MS - 37_000,
    digestVersion: 2,
    hold: 'uncertain_absent',
  },
  ap_old_replay: {
    publishAtMs: NOW_MS - 1_000,
    ackPending: true,
  },
};

function observationEnvelope(name, scope, envelopeEvents, sentAt) {
  const envelope = {
    version: 1,
    sentAt,
    items: envelopeEvents.map((event) => ({ type: 'event', payload: event })),
  };
  for (const event of envelopeEvents) {
    const eventValidation = validateEvent(event);
    assert(eventValidation.success, `${name}: invalid event: ${JSON.stringify(eventValidation)}`);
    assert(serializedByteLength(event) <= MAX_EVENT_BYTES, `${name}: event exceeds protocol bound`);
  }
  const envelopeValidation = validateEnvelope(envelope);
  assert(
    envelopeValidation.success,
    `${name}: invalid envelope: ${JSON.stringify(envelopeValidation)}`,
  );
  const canonicalEnvelope = canonicalize(envelope);
  const canonicalBytes = Buffer.byteLength(canonicalEnvelope, 'utf8');
  assert(canonicalBytes <= MAX_ENVELOPE_BYTES, `${name}: envelope exceeds protocol bound`);
  assert(
    serializedByteLength(envelope) <= MAX_ENVELOPE_BYTES,
    `${name}: wire envelope exceeds protocol bound`,
  );
  return {
    name,
    keyId: scope.keyId,
    project: scope.project,
    environment: scope.environment,
    sentAt,
    envelope,
    canonicalBytes,
    eventIds: envelopeEvents.map((event) => event.id),
    submissionId: submissionId(scope.project, scope.environment, envelopeEvents),
    batchDigests: batchDigestsFor(envelopeEvents),
  };
}

// Observational fixtures for the real JetStream consumer + real EventProcessor
// scenarios. They are synthetic, protocol-validated, and separate from the
// checkpoint/restore fixture set above.
const obsExpiredOriginal = eventRecord('obs_expired_original', 401, AP, BASE_MS);
const obsExpiredReplay = eventRecord('obs_expired_replay', 402, AP, BASE_MS);
const obsMixedOld = eventRecord('obs_mixed_old', 411, AP, BASE_MS);
const obsMixedNew = eventRecord('obs_mixed_new', 412, AP, NOW_MS - 1_000);
const obsDuplicate = eventRecord('obs_duplicate', 421, AP, NOW_MS - 10_000);
const obsMissingIdentity = eventRecord('obs_missing_identity', 431, AP, NOW_MS - 1_000);
const obsMissingIdentityControl = eventRecord(
  'obs_missing_identity_control',
  432,
  AP,
  NOW_MS - 10_000,
);
const observations = {
  scope: AP,
  events: {
    expired_original: obsExpiredOriginal,
    expired_replay: {
      ...obsExpiredReplay,
      replayEnvelope: observationEnvelope(
        'obs_expired_replay_replay',
        AP,
        [obsExpiredReplay.event],
        NOW_MS - 1_000,
      ),
    },
    mixed_old: obsMixedOld,
    mixed_new: obsMixedNew,
    mixed_envelope: observationEnvelope(
      'obs_mixed_envelope',
      AP,
      [obsMixedOld.event, obsMixedNew.event],
      NOW_MS - 1_000,
    ),
    duplicate: {
      ...obsDuplicate,
      reenvelope: observationEnvelope(
        'obs_duplicate_reenvelope',
        AP,
        [obsDuplicate.event],
        NOW_MS - 1_000,
      ),
    },
    missing_identity: obsMissingIdentity,
    missing_identity_control: obsMissingIdentityControl,
  },
  schedule: {
    expired_original: {
      admitAtMs: BASE_MS,
      confirmAtMs: BASE_MS + 1_000,
      publishAtMs: BASE_MS,
      consumeAtMs: NOW_MS + 1_000,
    },
    expired_replay: {
      admitAtMs: BASE_MS,
      confirmAtMs: BASE_MS + 1_000,
      initialPublishAtMs: BASE_MS,
      initialProcessAtMs: BASE_MS + 1_000,
      replayPublishAtMs: NOW_MS - 1_000,
      replayProcessAtMs: NOW_MS + 2_000,
    },
    mixed: {
      oldAdmitAtMs: BASE_MS,
      oldConfirmAtMs: BASE_MS + 1_000,
      oldPublishAtMs: BASE_MS,
      oldProcessAtMs: BASE_MS + 1_000,
      envelopeAdmitAtMs: NOW_MS - 1_000,
      envelopeConfirmAtMs: NOW_MS - 1_000,
      envelopeProcessAtMs: NOW_MS + 3_000,
    },
    duplicate: {
      admitAtMs: NOW_MS - 10_000,
      confirmAtMs: NOW_MS - 9_000,
      firstPublishAtMs: NOW_MS - 10_000,
      firstProcessAtMs: NOW_MS + 1_000,
      retryPublishAtMs: NOW_MS - 10_000,
      secondPublishAtMs: NOW_MS - 1_000,
      secondProcessAtMs: NOW_MS + 2_000,
    },
    missing_identity: {
      controlAdmitAtMs: NOW_MS - 10_000,
      controlConfirmAtMs: NOW_MS - 9_000,
      publishAtMs: NOW_MS - 1_000,
      processAtMs: NOW_MS + 1_000,
    },
  },
};

const output = {
  format: 1,
  constants: {
    baseMs: BASE_MS,
    retentionMs: RETENTION_MS,
    nowMs: NOW_MS,
    legacyCutoverMs: LEGACY_CUTOVER_MS,
    recoveryFloorMs: RECOVERY_FLOOR_MS,
    candidateIntervalMs: 2_592_000_000,
    minimumTrustedRevision: MINIMUM_TRUSTED_REVISION,
    protocolMaximumEnvelopeBytes: MAX_ENVELOPE_BYTES,
  },
  publicDummyKeys: {
    digest: Object.fromEntries(DIGEST_KEYS),
    policy: POLICY_KEY,
    alertSecretKeyHex: ALERT_SECRET_KEY_HEX,
    note: 'Public deterministic synthetic test vectors only; not credentials or KMS material.',
  },
  policy: {
    minimumTrustedRevision: MINIMUM_TRUSTED_REVISION,
    requiredKeyVersions: [1, 2],
    retired: [[RT.project, RT.environment]],
    currentPolicy,
    oldPolicy,
  },
  knownAnswers,
  scopes: {
    ap: { ...AP, retired: false },
    bp: { ...BP, retired: false },
    rt: { ...RT, retired: true },
  },
  alerts: {
    organizationId,
    userId,
    secretKeyHex: ALERT_SECRET_KEY_HEX,
    keyVersion: 1,
    channels,
    rules,
    ruleChannels: [
      {
        ruleId: 'alr_c3_disabled',
        channelId: 'nch_c3_disabled',
        projectId: AP.project,
        environment: AP.environment,
      },
      {
        ruleId: 'alr_c3_private',
        channelId: 'nch_c3_private',
        projectId: AP.project,
        environment: AP.environment,
      },
    ],
    deliveries,
  },
  schedule,
  events,
  observations,
};
process.stdout.write(`${JSON.stringify(output)}\n`);
