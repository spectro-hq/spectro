import type { EventContext, StackFrame } from '@spectro/protocol';

import type { EventProcessingDto, SymbolicatedFrameDto } from './api-dto.js';
import {
  boundText,
  codePointCompare,
  type ItemTruncation,
  type ProjectionContext,
} from './bounds.js';
import { assertSafeIdentity } from './credentials.js';

const TAG_KEY_OUTPUT_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/;

export function projectProcessingSummary(
  processing: EventProcessingDto,
  ctx: ProjectionContext,
  item: ItemTruncation,
  path = '/processing',
): Record<string, unknown> {
  const output: Record<string, unknown> = {
    version: processing.version,
    envelopeSentAt: processing.envelopeSentAt,
  };
  if (processing.admittedAt !== undefined) output.admittedAt = processing.admittedAt;
  output.processedAt = processing.processedAt;
  if (processing.errorFingerprint !== undefined) {
    assertSafeIdentity(processing.errorFingerprint, ctx.token);
    output.errorFingerprint = boundText(
      processing.errorFingerprint,
      256,
      ctx,
      item,
      `${path}/errorFingerprint`,
    );
  }
  if (processing.fingerprintVersion !== undefined) {
    output.fingerprintVersion = processing.fingerprintVersion;
  }
  if (processing.symbolication !== undefined) {
    const symbolication: Record<string, unknown> = {
      status: processing.symbolication.status,
    };
    if (processing.symbolication.artifactId !== undefined) {
      assertSafeIdentity(processing.symbolication.artifactId, ctx.token);
      symbolication.artifactId = boundText(
        processing.symbolication.artifactId,
        128,
        ctx,
        item,
        `${path}/artifactId`,
      );
    }
    output.symbolication = symbolication;
  }
  return output;
}

export function projectContext(
  context: EventContext,
  ctx: ProjectionContext,
  item: ItemTruncation,
): Record<string, unknown> {
  const output: Record<string, unknown> = {
    sdk: {
      name: boundText(context.sdk.name, 128, ctx, item, '/context/sdk'),
      version: boundText(context.sdk.version, 64, ctx, item, '/context/sdk'),
    },
  };
  const session: Record<string, unknown> = {};
  if (context.session !== undefined) {
    assertSafeIdentity(context.session.id, ctx.token);
    session.id = boundText(context.session.id, 128, ctx, item, '/context/session/id');
    if (context.session.startedAt !== undefined) session.startedAt = context.session.startedAt;
    if (Object.keys(session).length > 0) output.session = session;
  }
  const user: Record<string, unknown> = {};
  if (context.user !== undefined) {
    if (context.user.id !== undefined) {
      assertSafeIdentity(context.user.id, ctx.token);
      user.id = boundText(context.user.id, 256, ctx, item, '/context/user/id');
    }
    assertSafeIdentity(context.user.anonymousId, ctx.token);
    user.anonymousId = boundText(
      context.user.anonymousId,
      256,
      ctx,
      item,
      '/context/user/anonymousId',
    );
    if (Object.keys(user).length > 0) output.user = user;
  }
  const page: Record<string, unknown> = {};
  if (context.page !== undefined) {
    assertSafeIdentity(context.page.id, ctx.token);
    page.id = boundText(context.page.id, 128, ctx, item, '/context/page/id');
    page.path = boundText(context.page.path, 512, ctx, item, '/context/page/path');
    if (Object.keys(page).length > 0) output.page = page;
  }
  if (context.release !== undefined) {
    output.release = boundText(context.release.version, 128, ctx, item, '/context/release');
  }
  const trace: Record<string, unknown> = {};
  if (context.trace !== undefined) {
    if (context.trace.traceId !== undefined) {
      assertSafeIdentity(context.trace.traceId, ctx.token);
      trace.traceId = boundText(context.trace.traceId, 64, ctx, item, '/context/trace');
    }
    if (context.trace.spanId !== undefined) {
      assertSafeIdentity(context.trace.spanId, ctx.token);
      trace.spanId = boundText(context.trace.spanId, 32, ctx, item, '/context/trace');
    }
    if (context.trace.parentSpanId !== undefined) {
      assertSafeIdentity(context.trace.parentSpanId, ctx.token);
      trace.parentSpanId = boundText(context.trace.parentSpanId, 32, ctx, item, '/context/trace');
    }
    if (Object.keys(trace).length > 0) output.trace = trace;
  }
  const browser: Record<string, unknown> = {};
  if (context.browser !== undefined) {
    if (context.browser.name !== undefined) {
      browser.name = boundText(context.browser.name, 128, ctx, item, '/context/browser');
    }
    if (context.browser.version !== undefined) {
      browser.version = boundText(context.browser.version, 64, ctx, item, '/context/browser');
    }
    if (Object.keys(browser).length > 0) output.browser = browser;
  }
  const os: Record<string, unknown> = {};
  if (context.os !== undefined) {
    if (context.os.name !== undefined) {
      os.name = boundText(context.os.name, 128, ctx, item, '/context/os');
    }
    if (context.os.version !== undefined) {
      os.version = boundText(context.os.version, 64, ctx, item, '/context/os');
    }
    if (Object.keys(os).length > 0) output.os = os;
  }
  const device: Record<string, unknown> = {};
  if (context.device !== undefined) {
    if (context.device.type !== undefined) device.type = context.device.type;
    if (context.device.model !== undefined) {
      device.model = boundText(context.device.model, 128, ctx, item, '/context/device');
    }
    if (Object.keys(device).length > 0) output.device = device;
  }
  if (context.tags !== undefined) {
    const tags: Record<string, string> = {};
    // oxlint-disable-next-line unicorn/no-array-sort -- the configured TypeScript lib predates toSorted.
    const keys = Object.keys(context.tags).sort(codePointCompare);
    let changed = false;
    for (const key of keys) {
      assertSafeIdentity(key, ctx.token);
      if (Object.keys(tags).length >= 4) {
        changed = true;
        continue;
      }
      if (!TAG_KEY_OUTPUT_PATTERN.test(key)) {
        changed = true;
        continue;
      }
      const rawValue = context.tags[key];
      if (rawValue === undefined) continue;
      const bounded = boundText(rawValue, 96, ctx, item, '/context/tags');
      if (bounded !== rawValue) changed = true;
      tags[key] = bounded;
    }
    if (Object.keys(tags).length > 0) output.tags = tags;
    if (keys.length > Object.keys(tags).length) changed = true;
    if (changed) item.field('/context/tags', 'text_limit');
  }
  return output;
}

function optionalNonNegativeSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function buildMinifiedLocation(
  frame: StackFrame,
  ctx: ProjectionContext,
  item: ItemTruncation,
  path: string,
): Record<string, unknown> {
  const location: Record<string, unknown> = {};
  if (frame.filename !== undefined) {
    location.filename = boundText(frame.filename, 512, ctx, item, `${path}/frames`);
  }
  if (frame.function !== undefined) {
    location.function = boundText(frame.function, 256, ctx, item, `${path}/frames`);
  }
  const line = optionalNonNegativeSafeInteger(frame.line);
  if (line !== undefined) location.line = line;
  const column = optionalNonNegativeSafeInteger(frame.column);
  if (column !== undefined) location.column = column;
  if (frame.inApp !== undefined) location.inApp = frame.inApp;
  return location;
}

function buildOriginalLocation(
  frame: SymbolicatedFrameDto,
  ctx: ProjectionContext,
  item: ItemTruncation,
  path: string,
): Record<string, unknown> {
  const location: Record<string, unknown> = {};
  if (frame.originalFilename !== undefined) {
    location.filename = boundText(frame.originalFilename, 512, ctx, item, `${path}/frames`);
  }
  if (frame.originalFunction !== undefined) {
    location.function = boundText(frame.originalFunction, 256, ctx, item, `${path}/frames`);
  }
  if (frame.originalLineno !== undefined) location.line = frame.originalLineno;
  if (frame.originalColno !== undefined) location.column = frame.originalColno;
  if (frame.inApp !== undefined) location.inApp = frame.inApp;
  return location;
}

export interface ProjectedStack {
  readonly frames: readonly Record<string, unknown>[];
  readonly totalFrames: number;
  readonly truncated: boolean;
  readonly omittedFrames?: number;
}

export function projectStack(input: {
  readonly rawFrames: readonly StackFrame[] | undefined;
  readonly symbolicatedFrames: readonly SymbolicatedFrameDto[] | undefined;
  readonly maxFrames: number;
  readonly maxBytes: number;
  readonly ctx: ProjectionContext;
  readonly item: ItemTruncation;
  readonly path: string;
}): ProjectedStack {
  const rawFrames = input.rawFrames ?? [];
  const totalFrames = rawFrames.length;
  const keptByLimit = Math.min(totalFrames, input.maxFrames);
  const frames: Record<string, unknown>[] = [];
  for (let index = 0; index < keptByLimit; index += 1) {
    const rawFrame = rawFrames[index];
    if (rawFrame === undefined) continue;
    const originalFrame = input.symbolicatedFrames?.[index];
    const mapped = originalFrame?.mapped === true;
    const minified = buildMinifiedLocation(rawFrame, input.ctx, input.item, input.path);
    const frame: Record<string, unknown> = { mapped, minified };
    if (originalFrame !== undefined && mapped) {
      frame.original = buildOriginalLocation(originalFrame, input.ctx, input.item, input.path);
    }
    frames.push(frame);
  }

  const makeStack = (frameList: readonly Record<string, unknown>[]): ProjectedStack => {
    const omitted = totalFrames - frameList.length;
    return {
      frames: frameList,
      totalFrames,
      truncated: omitted > 0,
      ...(omitted > 0 ? { omittedFrames: omitted } : {}),
    };
  };

  let stack = makeStack(frames);
  let byteDropped = false;
  while (frames.length > 0 && Buffer.byteLength(JSON.stringify(stack), 'utf8') > input.maxBytes) {
    frames.pop();
    byteDropped = true;
    stack = makeStack(frames);
  }

  if (totalFrames > input.maxFrames) input.item.field(input.path, 'frame_limit');
  if (byteDropped) input.item.field(input.path, 'stack_byte_limit');
  if (stack.omittedFrames !== undefined) {
    input.item.setOmittedFramesTotal(
      input.path,
      stack.omittedFrames,
      byteDropped ? 'stack_byte_limit' : 'frame_limit',
    );
  }
  return stack;
}
