import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';

// Shared synthetic fixture helpers. All keys are public deterministic test
// vectors for offline evaluation; they are not credentials or production keys.

export function canonicalize(value) {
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

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  return `{${Object.keys(value)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(',')}}`;
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function sha256Json(value) {
  return sha256(stableStringify(value));
}

export function hmacHex(key, bytes) {
  return createHmac('sha256', key).update(bytes).digest('hex');
}

export function fixtureEventId(number) {
  return `019c0000-0000-7000-8000-${number.toString(16).padStart(12, '0')}`;
}

export function submissionId(project, environment, events) {
  const chunks = [Buffer.from('spectro-submission-v1\0', 'utf8')];
  for (const text of [project, environment]) {
    const bytes = Buffer.from(text, 'utf8');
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
  return sha256(Buffer.concat(chunks));
}

export function hmacBytes(key, bytes) {
  return createHmac('sha256', key).update(bytes).digest('hex');
}
