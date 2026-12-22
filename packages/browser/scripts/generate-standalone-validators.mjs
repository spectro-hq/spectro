import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Ajv2020 } from 'ajv/dist/2020.js';
import standaloneCode from 'ajv/dist/standalone/index.js';
import * as protocol from '@spectro/protocol';

const schemaDirectory = new URL('../../protocol/schemas/', import.meta.url);
const schemaNames = [
  'common',
  'custom',
  'error',
  'performance',
  'network',
  'interaction',
  'session',
  'page',
  'event',
  'envelope',
];
const schemas = Object.fromEntries(
  schemaNames.map((name) => [
    name,
    JSON.parse(readFileSync(new URL(`${name}.schema.json`, schemaDirectory), 'utf8')),
  ]),
);
const ajv = new Ajv2020({
  allErrors: true,
  strict: true,
  code: { source: true, esm: true, lines: true },
});
for (const schema of Object.values(schemas)) ajv.addSchema(schema);

const generatedValidators = standaloneCode(ajv, {
  validateEventSchema: schemas.event.$id,
  validateEnvelopeSchema: schemas.envelope.$id,
}).replace(/const (\w+) = require\("([^"]+)"\)\.default;/gu, (_statement, name, specifier) => {
  const resolved = createRequire(import.meta.url).resolve(specifier);
  return `import ${name}Module from ${JSON.stringify(pathToFileURL(resolved).href)};\nconst ${name} = ${name}Module.default;`;
});
assert.doesNotMatch(generatedValidators, /\brequire\s*\(/u);
const constants = `
export const EVENT_VERSION = ${JSON.stringify(protocol.EVENT_VERSION)};
export const ENVELOPE_VERSION = ${JSON.stringify(protocol.ENVELOPE_VERSION)};
export const MAX_EVENT_BYTES = ${JSON.stringify(protocol.MAX_EVENT_BYTES)};
export const MAX_ENVELOPE_BYTES = ${JSON.stringify(protocol.MAX_ENVELOPE_BYTES)};
export const MAX_JSON_DEPTH = ${JSON.stringify(protocol.MAX_JSON_DEPTH)};
export const MAX_ENVELOPE_STRUCTURE_DEPTH = ${JSON.stringify(protocol.MAX_ENVELOPE_STRUCTURE_DEPTH)};
`;
const source = `// Generated from the original protocol JSON Schemas. Do not edit.
${generatedValidators}
export const EVENT_NAME_PATTERN = new RegExp(${JSON.stringify(protocol.EVENT_NAME_PATTERN.source)}, ${JSON.stringify(protocol.EVENT_NAME_PATTERN.flags)});
${constants}

function toIssues(errors) {
  return (errors ?? []).map((error) => ({
    path: error.instancePath || '/',
    keyword: error.keyword,
    message: error.message ?? 'is invalid',
  }));
}
function runValidation(validator, input) {
  if (validator(input)) return { success: true, data: input };
  return { success: false, issues: toIssues(validator.errors) };
}
function maxDepthIssue(message) {
  return { success: false, issues: [{ path: '/', keyword: 'maxDepth', message }] };
}
function recursiveJsonFieldsAreBounded(event) {
  if (event.context.user?.traits && !isJsonDepthWithin(event.context.user.traits, MAX_JSON_DEPTH)) return false;
  if (event.type === 'custom' && !isJsonDepthWithin(event.payload.properties, MAX_JSON_DEPTH)) return false;
  if (event.type === 'performance' && event.payload.attribution && !isJsonDepthWithin(event.payload.attribution, MAX_JSON_DEPTH)) return false;
  return true;
}
export function validateEvent(input) {
  if (!isJsonDepthWithin(input, MAX_ENVELOPE_STRUCTURE_DEPTH)) return maxDepthIssue('exceeds the maximum structural depth');
  const result = runValidation(validateEventSchema, input);
  if (result.success && !recursiveJsonFieldsAreBounded(result.data)) return maxDepthIssue(\`contains a recursive JSON field deeper than \${MAX_JSON_DEPTH}\`);
  return result;
}
export function validateEnvelope(input) {
  if (!isJsonDepthWithin(input, MAX_ENVELOPE_STRUCTURE_DEPTH)) return maxDepthIssue('exceeds the maximum structural depth');
  const result = runValidation(validateEnvelopeSchema, input);
  if (result.success && result.data.items.some((item) => !recursiveJsonFieldsAreBounded(item.payload))) return maxDepthIssue(\`contains a recursive JSON field deeper than \${MAX_JSON_DEPTH}\`);
  return result;
}
export function serializedByteLength(value) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}
export function isJsonDepthWithin(value, maxDepth, depth = 0) {
  const pending = [{ depth, value }];
  const seen = new WeakSet();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || current.value === null || typeof current.value !== 'object') continue;
    if (seen.has(current.value)) return false;
    seen.add(current.value);
    const children = Object.values(current.value);
    if (current.depth >= maxDepth && children.length > 0) return false;
    for (const child of children) pending.push({ depth: current.depth + 1, value: child });
  }
  return true;
}
`;
assert.doesNotMatch(source, /\bnew\s+Function\b|\beval\s*\(/u);
const output = new URL('../../../.local/standalone-validators/protocol.mjs', import.meta.url);
mkdirSync(dirname(fileURLToPath(output)), { recursive: true });
writeFileSync(output, source);

const generated = await import(output.href);
const validComponentEvent = JSON.parse(
  readFileSync(
    new URL('../../protocol/tests/fixtures/react-component-stack.valid.json', import.meta.url),
    'utf8',
  ),
);
const validEvents = [
  { ...validComponentEvent, type: 'session', name: 'session_start', payload: { action: 'start' } },
  { ...validComponentEvent, type: 'page', name: 'page_view', payload: { action: 'view' } },
  validComponentEvent,
  {
    ...validComponentEvent,
    type: 'performance',
    name: 'web_vital_lcp',
    payload: { metric: 'lcp', value: 1, unit: 'ms' },
  },
  {
    ...validComponentEvent,
    type: 'network',
    name: 'fetch_request',
    payload: {
      request: { method: 'GET', url: 'https://api.example/orders' },
      timing: { start: 1, duration: 1 },
      initiator: 'fetch',
      success: true,
    },
  },
  {
    ...validComponentEvent,
    type: 'interaction',
    name: 'element_click',
    payload: { target: { monitorId: 'checkout' } },
  },
  {
    ...validComponentEvent,
    type: 'custom',
    name: 'checkout_started',
    payload: { properties: { safe: true } },
  },
];
for (const event of validEvents) {
  assert.deepEqual(generated.validateEvent(event), protocol.validateEvent(event));
}
const invalidEvents = [
  { ...validComponentEvent, payload: { ...validComponentEvent.payload, unknown: true } },
  {
    ...validComponentEvent,
    payload: { ...validComponentEvent.payload, componentStack: ['CheckoutForm\n'] },
  },
  {
    ...validComponentEvent,
    payload: { ...validComponentEvent.payload, componentStack: ['CheckoutForm\u2028'] },
  },
  {
    ...validComponentEvent,
    payload: {
      ...validComponentEvent.payload,
      componentStack: Array.from({ length: 17 }, () => 'Panel'),
    },
  },
  {
    ...validComponentEvent,
    type: 'custom',
    payload: { properties: { a: { b: { c: { d: { e: { f: true } } } } } } },
  },
];
for (const event of invalidEvents) {
  assert.deepEqual(generated.validateEvent(event), protocol.validateEvent(event));
}
const deeplyNested = {};
let cursor = deeplyNested;
for (let depth = 0; depth < 100; depth += 1) {
  cursor.next = {};
  cursor = cursor.next;
}
assert.deepEqual(generated.validateEnvelope(deeplyNested), protocol.validateEnvelope(deeplyNested));
for (const items of [
  [],
  Array.from({ length: 101 }, () => ({ type: 'event', payload: validComponentEvent })),
]) {
  const envelope = { version: 1, sentAt: validComponentEvent.timestamp, items };
  assert.deepEqual(generated.validateEnvelope(envelope), protocol.validateEnvelope(envelope));
}
const atomicEnvelope = {
  version: 1,
  sentAt: validComponentEvent.timestamp,
  items: [
    { type: 'event', payload: validComponentEvent },
    { type: 'event', payload: invalidEvents[0] },
  ],
};
assert.deepEqual(
  generated.validateEnvelope(atomicEnvelope),
  protocol.validateEnvelope(atomicEnvelope),
);
console.log(
  `Generated and parity-checked CSP-safe standalone validators: ${fileURLToPath(output)}`,
);
