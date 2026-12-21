import type { EventType, SpectroEvent } from '@spectro/protocol';
import { z } from 'zod';

import {
  enrichedDimensionFilterPartials,
  enrichedDimensionFilterShape,
  searchQuerySchema,
  validateQuerySearchRestriction,
  validateTagFilterPair,
  type EnrichedDimensionFilters,
} from './query-filters.js';
import {
  decodeBase64UrlCursor,
  encodeBase64UrlCursor,
  integerInputSchema,
  validateQueryTimeRange,
} from './query-shared.js';

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PROJECT_ID_PATTERN = /^prj_[A-Za-z0-9_-]{1,120}$/;

export const eventListPathSchema = z
  .object({
    projectId: z.string().regex(PROJECT_ID_PATTERN, 'must be a valid project ID'),
  })
  .strict();

export const eventListQuerySchema = z
  .object({
    environment: z.string().min(1).max(64),
    from: integerInputSchema,
    to: integerInputSchema,
    type: z.enum(['session', 'page', 'error', 'performance', 'network', 'interaction', 'custom']),
    name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    release: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(128),
    pageId: z.string().min(1).max(128),
    fingerprint: z.string().regex(/^[0-9a-f]{32}$/),
    ...enrichedDimensionFilterShape,
    query: searchQuerySchema,
    limit: integerInputSchema.pipe(z.number().min(1).max(100)).default(50),
    cursor: z.string().min(1).max(512),
  })
  .partial({
    type: true,
    name: true,
    release: true,
    sessionId: true,
    pageId: true,
    fingerprint: true,
    ...enrichedDimensionFilterPartials,
    query: true,
    cursor: true,
  })
  .strict()
  .superRefine((value, context) => {
    validateQueryTimeRange(value, context);
    validateTagFilterPair(value, context);
    validateQuerySearchRestriction(value, context);
  });

const cursorSchema = z
  .object({
    timestamp: z.number().int().nonnegative().safe(),
    eventId: z.string().regex(UUID_V7_PATTERN),
  })
  .strict();

export interface EventCursor {
  readonly timestamp: number;
  readonly eventId: string;
}

export interface EventListQuery extends EnrichedDimensionFilters {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
  readonly type?: EventType;
  readonly name?: string;
  readonly release?: string;
  readonly sessionId?: string;
  readonly pageId?: string;
  readonly fingerprint?: string;
  readonly query?: string;
  readonly limit: number;
  readonly cursor?: EventCursor;
}

export type SymbolicationStatus =
  | 'symbolicated'
  | 'partial'
  | 'missing_artifact'
  | 'not_applicable';

export interface SymbolicatedStackFrame {
  readonly originalFilename?: string;
  readonly originalFunction?: string;
  readonly originalLineno?: number;
  readonly originalColno?: number;
  readonly inApp?: boolean;
  readonly mapped: boolean;
}

export interface EventSymbolicationMetadata {
  readonly status: SymbolicationStatus;
  readonly artifactId?: string;
  readonly frames?: readonly SymbolicatedStackFrame[];
}

export interface EventProcessingMetadata {
  readonly version: number;
  readonly envelopeSentAt: number;
  readonly admittedAt?: number;
  readonly processedAt: number;
  readonly errorFingerprint?: string;
  readonly fingerprintVersion?: 1 | 2;
  readonly symbolication?: EventSymbolicationMetadata;
}

export interface EventListItem {
  readonly event: SpectroEvent;
  readonly processing: EventProcessingMetadata;
}

export interface EventListPage {
  readonly data: readonly EventListItem[];
  readonly nextCursor?: string;
}

export interface EventQueryStore {
  list(query: EventListQuery): Promise<EventListPage>;
}

export interface ProjectAuthorizer {
  authorize(input: {
    readonly authorization?: string;
    readonly projectId: string;
  }): Promise<boolean>;
}

export class InvalidCursorError extends Error {
  constructor() {
    super('Invalid event query cursor');
    this.name = 'InvalidCursorError';
  }
}

export function encodeEventCursor(cursor: EventCursor): string {
  return encodeBase64UrlCursor(cursor);
}

export function decodeEventCursor(value: string): EventCursor {
  return decodeBase64UrlCursor(value, cursorSchema, () => new InvalidCursorError());
}
