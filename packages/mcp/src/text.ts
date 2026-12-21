import { ToolError } from './errors.js';
import { isRecord } from './bounds.js';
import { MAX_OUTPUT_BYTES, MAX_OUTPUT_TOKENS, measureUtf8 } from './tokenizer.js';

const COMMON_KEYS = new Set([
  'contractVersion',
  'tool',
  'scope',
  'window',
  'evidenceTrust',
  'budget',
  'truncation',
  'links',
]);

const RECORD_NAMES: Record<string, string> = {
  issues: 'issue',
  occurrences: 'occurrence',
  lifecycleHistory: 'history',
  events: 'event',
  releases: 'release',
  groups: 'group',
};

const BARE_STRING = /^[A-Za-z0-9_./:@+-]+$/u;

function encodeAtom(value: unknown): string {
  if (typeof value === 'string') {
    return BARE_STRING.test(value) ? value : JSON.stringify(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return String(value);
  }
  return JSON.stringify(value);
}

function recordLine(recordName: string, item: Record<string, unknown>): string {
  const parts: string[] = [recordName];
  for (const [key, value] of Object.entries(item)) {
    if (key === 'links' && Array.isArray(value)) {
      for (const link of value) {
        if (isRecord(link) && typeof link.rel === 'string' && typeof link.url === 'string') {
          parts.push(`link.${link.rel}=${encodeAtom(link.url)}`);
        }
      }
      continue;
    }
    if (key === 'health' && isRecord(value)) {
      for (const [healthKey, healthValue] of Object.entries(value)) {
        parts.push(`health.${healthKey}=${encodeAtom(healthValue)}`);
      }
      continue;
    }
    parts.push(`${key}=${encodeAtom(value)}`);
  }
  return parts.join(' ');
}

export function renderCompactText(doc: Record<string, unknown>): string {
  const scope = isRecord(doc.scope) ? doc.scope : {};
  const window = isRecord(doc.window) ? doc.window : {};
  const truncation = isRecord(doc.truncation) ? doc.truncation : {};
  const lines: string[] = [];
  lines.push(
    [
      String(doc.contractVersion ?? 'spectro-mcp/v1'),
      String(doc.tool ?? 'unknown'),
      `project=${String(scope.projectId ?? '')}`,
      `environment=${String(scope.environment ?? '')}`,
      `window=${String(window.from ?? '')}-${String(window.to ?? '')}`,
      `truncated=${truncation.truncated === true ? 'true' : 'false'}`,
    ].join(' '),
  );

  for (const [key, value] of Object.entries(doc)) {
    if (COMMON_KEYS.has(key)) continue;
    if (
      key === 'nextCursor' ||
      key === 'nextOlderCursor' ||
      key === 'nextOccurrenceCursor' ||
      key === 'links' ||
      key === 'observedReleases' ||
      key === 'lifecycleHistory' ||
      key === 'events' ||
      key === 'occurrences' ||
      key === 'issues' ||
      key === 'groups' ||
      key === 'releases'
    ) {
      continue;
    }
    if (Array.isArray(value)) continue;
    if (isRecord(value)) {
      for (const [nestedKey, nestedValue] of Object.entries(value)) {
        if (key === 'scan' && nestedKey === 'nextCursor') continue;
        lines.push(`field ${key}.${nestedKey}=${encodeAtom(nestedValue)}`);
      }
      continue;
    }
    lines.push(`field ${key}=${encodeAtom(value)}`);
  }

  for (const [key, value] of Object.entries(doc)) {
    if (!Array.isArray(value)) continue;
    if (key === 'observedReleases') {
      for (const entry of value) {
        lines.push(`observed.${String(entry)}=true`);
      }
      continue;
    }
    const recordName = RECORD_NAMES[key];
    if (recordName === undefined) continue;
    for (const entry of value) {
      if (isRecord(entry)) lines.push(recordLine(recordName, entry));
    }
  }

  if (Array.isArray(doc.links)) {
    for (const link of doc.links) {
      if (isRecord(link) && typeof link.rel === 'string' && typeof link.url === 'string') {
        lines.push(`link.${link.rel}=${encodeAtom(link.url)}`);
      }
    }
  }

  if (Array.isArray(truncation.reasons)) {
    for (const reason of truncation.reasons) {
      lines.push(`reason.${String(reason)}=true`);
    }
  }
  if (isRecord(truncation.omitted)) {
    for (const [kind, count] of Object.entries(truncation.omitted)) {
      lines.push(`omitted.${kind}=${String(count)}`);
    }
  }
  if (isRecord(truncation.hint) && typeof truncation.hint.code === 'string') {
    lines.push(`hint=${truncation.hint.code}`);
  }

  if (typeof doc.nextCursor === 'string') lines.push(`cursor.next=${encodeAtom(doc.nextCursor)}`);
  if (typeof doc.nextOlderCursor === 'string') {
    lines.push(`cursor.nextOlder=${encodeAtom(doc.nextOlderCursor)}`);
  }
  if (typeof doc.nextOccurrenceCursor === 'string') {
    lines.push(`cursor.nextOccurrence=${encodeAtom(doc.nextOccurrenceCursor)}`);
  }
  const scan = isRecord(doc.scan) ? doc.scan : undefined;
  if (scan !== undefined && typeof scan.nextCursor === 'string') {
    lines.push(`cursor.scan=${encodeAtom(scan.nextCursor)}`);
  }

  const text = `${lines.join('\n')}\n`;
  const measurement = measureUtf8(text);
  if (measurement.bytes > MAX_OUTPUT_BYTES || measurement.tokens > MAX_OUTPUT_TOKENS) {
    throw new ToolError(
      'output_budget_exceeded',
      'The compact text output exceeds the output budget.',
    );
  }
  return text;
}
