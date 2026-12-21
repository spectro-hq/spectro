import { z } from 'zod';

import {
  enrichedDimensionFilterPartials,
  enrichedDimensionFilterShape,
  searchQuerySchema,
  validateTagFilterPair,
  type EnrichedDimensionFilters,
} from './query-filters.js';
import {
  decodeBase64UrlCursor,
  encodeBase64UrlCursor,
  integerInputSchema,
  validateQueryTimeRange,
} from './query-shared.js';

const FINGERPRINT_PATTERN = /^[0-9a-f]{32}$/;

export const issueListQuerySchema = z
  .object({
    environment: z.string().min(1).max(64),
    from: integerInputSchema,
    to: integerInputSchema,
    name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    release: z.string().min(1).max(128),
    status: z.enum(['open', 'resolved', 'ignored']),
    ...enrichedDimensionFilterShape,
    query: searchQuerySchema,
    limit: integerInputSchema.pipe(z.number().min(1).max(100)).default(50),
    cursor: z.string().min(1).max(512),
  })
  .partial({
    name: true,
    release: true,
    status: true,
    ...enrichedDimensionFilterPartials,
    query: true,
    cursor: true,
  })
  .strict()
  .superRefine((value, context) => {
    validateQueryTimeRange(value, context);
    validateTagFilterPair(value, context);
  });

export const errorFingerprintSchema = z.string().regex(FINGERPRINT_PATTERN);

const issueCursorSchema = z
  .object({ lastSeen: z.number().int().nonnegative().safe(), fingerprint: errorFingerprintSchema })
  .strict();

export interface IssueCursor {
  readonly lastSeen: number;
  readonly fingerprint: string;
}

export interface IssueListQuery extends EnrichedDimensionFilters {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
  readonly name?: string;
  readonly release?: string;
  readonly query?: string;
  readonly limit: number;
  readonly cursor?: IssueCursor;
}

export interface ErrorIssueSummary {
  readonly fingerprint: string;
  readonly name?: string;
  readonly message: string;
  readonly occurrenceCount: number;
  readonly affectedSessionCount: number;
  readonly affectedUserCount: number;
  readonly firstSeen: number;
  readonly lastSeen: number;
  readonly latestEventId: string;
  readonly latestPagePath?: string;
  readonly latestRelease?: string;
  readonly status?: 'open' | 'resolved' | 'ignored';
  readonly statusUpdatedAt?: string;
}

export interface IssueListPage {
  readonly data: readonly ErrorIssueSummary[];
  readonly nextCursor?: string;
}

export interface IssueQueryStore {
  list(query: IssueListQuery): Promise<IssueListPage>;
}

export class InvalidIssueCursorError extends Error {
  constructor() {
    super('Invalid issue query cursor');
    this.name = 'InvalidIssueCursorError';
  }
}

export function encodeIssueCursor(cursor: IssueCursor): string {
  return encodeBase64UrlCursor(cursor);
}

export function decodeIssueCursor(value: string): IssueCursor {
  return decodeBase64UrlCursor(value, issueCursorSchema, () => new InvalidIssueCursorError());
}
