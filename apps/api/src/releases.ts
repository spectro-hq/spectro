import { z } from 'zod';

import {
  decodeBase64UrlCursor,
  encodeBase64UrlCursor,
  integerInputSchema,
  validateQueryTimeRange,
} from './query-shared.js';

export const releaseListQuerySchema = z
  .object({
    environment: z.string().min(1).max(64),
    from: integerInputSchema,
    to: integerInputSchema,
    limit: integerInputSchema.pipe(z.number().min(1).max(50)).default(20),
    cursor: z.string().min(1).max(4_096),
  })
  .partial({ cursor: true })
  .strict()
  .superRefine(validateQueryTimeRange);

const releaseCursorSchema = z
  .object({ lastSeen: z.number().int().nonnegative().safe(), release: z.string().min(1).max(128) })
  .strict();

export interface ReleaseCursor {
  readonly lastSeen: number;
  readonly release: string;
}

export interface ReleaseListQuery {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
  readonly limit: number;
  readonly cursor?: ReleaseCursor;
}

export interface ReleaseHealth {
  readonly release: string;
  readonly eventCount: number;
  readonly errorCount: number;
  readonly affectedSessionCount: number;
  readonly poorPerformanceCount: number;
  readonly networkFailureCount: number;
  readonly firstSeen: number;
  readonly lastSeen: number;
  readonly latestEventId: string;
}

export interface ReleaseListPage {
  readonly data: readonly ReleaseHealth[];
  readonly nextCursor?: string;
}

export interface ReleaseQueryStore {
  list(query: ReleaseListQuery): Promise<ReleaseListPage>;
}

export class InvalidReleaseCursorError extends Error {
  constructor() {
    super('Invalid release query cursor');
    this.name = 'InvalidReleaseCursorError';
  }
}

export function encodeReleaseCursor(cursor: ReleaseCursor): string {
  return encodeBase64UrlCursor(cursor);
}

export function decodeReleaseCursor(value: string): ReleaseCursor {
  return decodeBase64UrlCursor(value, releaseCursorSchema, () => new InvalidReleaseCursorError());
}
