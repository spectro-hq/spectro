import { z } from 'zod';

export const UUID_V7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const FINGERPRINT_PATTERN = /^[0-9a-f]{32}$/;

const eventId = z.string().regex(UUID_V7_PATTERN);
const fingerprint = z.string().regex(FINGERPRINT_PATTERN);
const count = z.number().int().nonnegative().safe();
const timestamp = z.number().int().nonnegative().safe();
const dateTimeString = z.string().min(1).max(40);
// oxlint-disable-next-line no-control-regex -- output contract rejects protocol strings with control characters.
const RELEASE_VERSION_PATTERN = /^[^\u0000-\u001f\u007f]*$/;
const releaseVersion = z.string().min(1).max(128).regex(RELEASE_VERSION_PATTERN);

export const issueStatusSchema = z.enum(['open', 'resolved', 'ignored']);

export const issueSummarySchema = z
  .object({
    fingerprint,
    name: z.string().max(256).optional(),
    message: z.string().min(1).max(2048),
    occurrenceCount: count,
    affectedSessionCount: count,
    affectedUserCount: count,
    firstSeen: timestamp,
    lastSeen: timestamp,
    latestEventId: eventId,
    latestPagePath: z.string().max(2048).optional(),
    latestRelease: releaseVersion.optional(),
    status: issueStatusSchema.default('open'),
    statusUpdatedAt: dateTimeString.optional(),
  })
  .strict();

export const issuePageSchema = z
  .object({
    data: z.array(issueSummarySchema),
    nextCursor: z.string().min(1).max(512).optional(),
  })
  .strict();

export const issueLifecycleHistoryRecordSchema = z
  .object({
    id: z.string().min(1).max(64),
    fingerprint,
    previousStatus: issueStatusSchema.optional(),
    status: issueStatusSchema,
    actorId: z.string().min(1).max(128).optional(),
    action: z.enum(['status_change', 'regression']).optional(),
    sourceEventId: eventId.optional(),
    sourceAdmittedAt: timestamp.optional(),
    sourceReleaseVersion: releaseVersion.optional(),
    changedAt: dateTimeString,
  })
  .strict();

export const issueHistorySchema = z
  .object({
    data: z.array(issueLifecycleHistoryRecordSchema),
  })
  .strict();

const symbolicationStatusSchema = z.enum([
  'symbolicated',
  'partial',
  'missing_artifact',
  'not_applicable',
]);

export const symbolicatedFrameSchema = z
  .object({
    originalFilename: z.string().min(1).max(2048).optional(),
    originalFunction: z.string().min(1).max(512).optional(),
    originalLineno: z.number().int().nonnegative().safe().optional(),
    originalColno: z.number().int().nonnegative().safe().optional(),
    inApp: z.boolean().optional(),
    mapped: z.boolean(),
  })
  .strict();

export const eventSymbolicationSchema = z
  .object({
    status: symbolicationStatusSchema,
    artifactId: z.string().min(1).max(128).optional(),
    frames: z.array(symbolicatedFrameSchema).max(50).optional(),
  })
  .strict();

export const eventProcessingSchema = z
  .object({
    version: count,
    envelopeSentAt: timestamp,
    admittedAt: timestamp.optional(),
    processedAt: timestamp,
    errorFingerprint: z.string().max(256).optional(),
    fingerprintVersion: z.union([z.literal(1), z.literal(2)]).optional(),
    symbolication: eventSymbolicationSchema.optional(),
  })
  .strict();

export const eventListItemSchema = z
  .object({
    event: z.unknown(),
    processing: eventProcessingSchema,
  })
  .strict();

export const eventPageSchema = z
  .object({
    data: z.array(eventListItemSchema),
    nextCursor: z.string().min(1).max(512).optional(),
  })
  .strict();

export const releaseHealthSchema = z
  .object({
    release: releaseVersion,
    eventCount: count,
    errorCount: count,
    affectedSessionCount: count,
    poorPerformanceCount: count,
    networkFailureCount: count,
    firstSeen: timestamp,
    lastSeen: timestamp,
    latestEventId: eventId,
  })
  .strict();

export const releasePageSchema = z
  .object({
    data: z.array(releaseHealthSchema),
    nextCursor: z.string().min(1).max(4096).optional(),
  })
  .strict();

export const performanceMetricSchema = z.enum([
  'lcp',
  'inp',
  'cls',
  'fcp',
  'ttfb',
  'long_task',
  'navigation',
  'resource_timing',
]);

export const performanceGroupSchema = z
  .object({
    metric: performanceMetricSchema,
    unit: z.enum(['ms', 'score']),
    pagePath: z.string().max(2048).optional(),
    sampleCount: count,
    affectedSessionCount: count,
    average: z.number().finite().nonnegative(),
    p75: z.number().finite().nonnegative(),
    p95: z.number().finite().nonnegative(),
    goodCount: count,
    needsImprovementCount: count,
    poorCount: count,
    firstSeen: timestamp,
    lastSeen: timestamp,
    latestEventId: eventId,
    latestRelease: releaseVersion.optional(),
  })
  .strict();

export const performancePageSchema = z
  .object({
    data: z.array(performanceGroupSchema),
    nextCursor: z.string().min(1).max(4096).optional(),
  })
  .strict();

export const networkInitiatorSchema = z.enum(['fetch', 'xhr', 'resource']);

export const networkGroupSchema = z
  .object({
    initiator: networkInitiatorSchema,
    method: z.string().regex(/^[A-Z]{1,16}$/),
    url: z.string().min(1).max(2048),
    pagePath: z.string().max(2048).optional(),
    requestCount: count,
    failureCount: count,
    affectedSessionCount: count,
    averageDuration: z.number().finite().nonnegative(),
    p75Duration: z.number().finite().nonnegative(),
    p95Duration: z.number().finite().nonnegative(),
    status2xxCount: count,
    status3xxCount: count,
    status4xxCount: count,
    status5xxCount: count,
    transportFailureCount: count,
    firstSeen: timestamp,
    lastSeen: timestamp,
    latestEventId: eventId,
    latestStatus: z.number().int().min(0).max(599).optional(),
    latestRelease: releaseVersion.optional(),
  })
  .strict();

export const networkPageSchema = z
  .object({
    data: z.array(networkGroupSchema),
    nextCursor: z.string().min(1).max(8192).optional(),
  })
  .strict();

export type IssueSummaryDto = z.infer<typeof issueSummarySchema>;
export type IssuePageDto = z.infer<typeof issuePageSchema>;
export type IssueLifecycleHistoryRecordDto = z.infer<typeof issueLifecycleHistoryRecordSchema>;
export type IssueHistoryDto = z.infer<typeof issueHistorySchema>;
export type EventProcessingDto = z.infer<typeof eventProcessingSchema>;
export type EventSymbolicationDto = z.infer<typeof eventSymbolicationSchema>;
export type SymbolicatedFrameDto = z.infer<typeof symbolicatedFrameSchema>;
export type EventListItemDto = z.infer<typeof eventListItemSchema>;
export type ReleaseHealthDto = z.infer<typeof releaseHealthSchema>;
export type PerformanceGroupDto = z.infer<typeof performanceGroupSchema>;
export type NetworkGroupDto = z.infer<typeof networkGroupSchema>;
