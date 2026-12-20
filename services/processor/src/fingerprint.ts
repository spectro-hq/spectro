import { createHash } from 'node:crypto';

import type { SymbolicatedStackFrame } from '@spectro/artifacts';
import type { ErrorPayload, StackFrame } from '@spectro/protocol';

const FINGERPRINT_VERSION_V1 = 1 as const;
const FINGERPRINT_VERSION_V2 = 2 as const;
const MAX_GROUPING_FRAMES = 5;
const UUID_PATTERN =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/giu;
const HEX_PATTERN = /\b0x[0-9a-f]+\b/giu;
const NUMBER_PATTERN = /\b\d+\b/gu;

function normalizeVolatileText(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(UUID_PATTERN, '<uuid>')
    .replace(HEX_PATTERN, '<hex>')
    .replace(NUMBER_PATTERN, '<number>')
    .replace(/\s+/gu, ' ');
}

function normalizeFilename(value: string): string {
  const withoutQuery = value.split(/[?#]/u, 1)[0] ?? value;
  return normalizeVolatileText(withoutQuery);
}

export function selectGroupingFrames(frames: readonly StackFrame[]): readonly StackFrame[] {
  const inAppFrames = frames.filter((frame) => frame.inApp === true);
  return (inAppFrames.length > 0 ? inAppFrames : frames).slice(0, MAX_GROUPING_FRAMES);
}

export function selectGroupingFrameIndices(frames: readonly StackFrame[]): readonly number[] {
  const inAppIndices: number[] = [];
  for (let index = 0; index < frames.length; index += 1) {
    if (frames[index]?.inApp === true) inAppIndices.push(index);
  }
  if (inAppIndices.length > 0) return inAppIndices.slice(0, MAX_GROUPING_FRAMES);
  const count = Math.min(frames.length, MAX_GROUPING_FRAMES);
  return Array.from({ length: count }, (_value, index) => index);
}

function frameGroupingKey(frame: StackFrame): string {
  const filename = frame.filename === undefined ? '' : normalizeFilename(frame.filename);
  const functionName = frame.function === undefined ? '' : normalizeVolatileText(frame.function);
  return `${filename}:${functionName}`;
}

function symbolicatedFrameGroupingKey(frame: SymbolicatedStackFrame): string {
  const filename =
    frame.originalFilename === undefined ? '' : normalizeFilename(frame.originalFilename);
  const functionName =
    frame.originalFunction === undefined ? '' : normalizeVolatileText(frame.originalFunction);
  return `${filename}:${functionName}`;
}

export function createErrorFingerprint(payload: ErrorPayload): string {
  const hintKey = payload.fingerprint?.map(normalizeVolatileText).join('|');
  const groupingKey =
    hintKey === undefined || hintKey.length === 0
      ? [
          normalizeVolatileText(payload.name ?? 'error'),
          normalizeVolatileText(payload.message),
          ...selectGroupingFrames(payload.stack ?? []).map(frameGroupingKey),
        ].join('|')
      : `hint|${hintKey}`;

  return createHash('sha256')
    .update(`spectro-error-v${FINGERPRINT_VERSION_V1}|${groupingKey}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Computes a version-2 error fingerprint from deterministically symbolicated
 * original stack frames. Preserves explicit client fingerprint hint precedence.
 */
export function createSymbolicatedErrorFingerprint(
  payload: ErrorPayload,
  mappedFrames: readonly SymbolicatedStackFrame[],
): string {
  const hintKey = payload.fingerprint?.map(normalizeVolatileText).join('|');
  const groupingIndices = selectGroupingFrameIndices(payload.stack ?? []);
  const groupingKey =
    hintKey === undefined || hintKey.length === 0
      ? [
          normalizeVolatileText(payload.name ?? 'error'),
          normalizeVolatileText(payload.message),
          ...groupingIndices.map((index) => {
            const frame = mappedFrames[index];
            return frame === undefined ? ':' : symbolicatedFrameGroupingKey(frame);
          }),
        ].join('|')
      : `hint|${hintKey}`;

  return createHash('sha256')
    .update(`spectro-error-v${FINGERPRINT_VERSION_V2}|${groupingKey}`)
    .digest('hex')
    .slice(0, 32);
}
