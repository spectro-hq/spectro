import { z } from 'zod';

import { fetchApiJson } from './auth-client.js';

const nonNegSafeInt = z.number().int().nonnegative().safe();
const posSafeInt = z.number().int().positive().safe();

const resourceSummarySchema = z
  .object({
    confirmed: nonNegSafeInt,
    pending: nonNegSafeInt,
    limit: nonNegSafeInt.nullable(),
    remaining: nonNegSafeInt.nullable(),
  })
  .strict();

const bytesSummarySchema = resourceSummarySchema.extend({
  unit: z.literal('bytes'),
});

const environmentBreakdownSchema = z
  .object({
    environment: z.string().min(1).max(64),
    events: z
      .object({
        confirmed: nonNegSafeInt,
        pending: nonNegSafeInt,
      })
      .strict(),
    bytes: z
      .object({
        confirmed: nonNegSafeInt,
        pending: nonNegSafeInt,
        unit: z.literal('bytes'),
      })
      .strict(),
  })
  .strict();

export const projectUsageSchema = z
  .object({
    projectId: z.string().regex(/^prj_[A-Za-z0-9_-]{1,120}$/),
    policyRevision: posSafeInt.nullable(),
    mode: z.enum(['off', 'shadow', 'enforce']),
    generatedAt: z.string().datetime(),
    periodStart: z.string().datetime(),
    periodResetAt: z.string().datetime(),
    events: resourceSummarySchema,
    bytes: bytesSummarySchema,
    environments: z.array(environmentBreakdownSchema),
    previousPeriodsPendingCount: nonNegSafeInt,
  })
  .strict();

export type ProjectUsageSummary = z.infer<typeof projectUsageSchema>;

export class ProjectUsageRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ProjectUsageRequestError';
    this.status = status;
  }
}

export async function fetchProjectUsage(input: {
  readonly projectId: string;
  readonly token?: string;
  readonly signal?: AbortSignal;
}): Promise<ProjectUsageSummary> {
  return fetchApiJson({
    url: `/v1/projects/${encodeURIComponent(input.projectId)}/usage`,
    schema: projectUsageSchema,
    ...(input.token === undefined ? {} : { token: input.token }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    fallbackError: 'Project usage request failed',
    createError: (message, status) => new ProjectUsageRequestError(message, status),
  });
}

const integerFormatter = new Intl.NumberFormat('en-US');
const binaryFormatter = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});
const utcDateTimeFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const utcDateFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});

const KIB = 1024;
const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

export function formatExactCount(value: number): string {
  return integerFormatter.format(value);
}

/**
 * Formats byte counts strictly in base-1024 IEC binary units (B, KiB, MiB, GiB).
 * Floors to two decimal places so near-limit values never falsely round up to the ceiling.
 */
export function formatBinaryBytes(bytes: number): string {
  const safe = Math.max(0, Math.trunc(bytes));
  if (safe < KIB) {
    return `${integerFormatter.format(safe)} B`;
  }
  const unit =
    safe >= GIB
      ? { size: GIB, label: 'GiB' }
      : safe >= MIB
        ? { size: MIB, label: 'MiB' }
        : { size: KIB, label: 'KiB' };
  const floored = Math.floor((safe / unit.size) * 100) / 100;
  return `${binaryFormatter.format(floored)} ${unit.label}`;
}

export function formatUtcDateTime(iso: string): string {
  return `${utcDateTimeFormatter.format(new Date(iso))} UTC`;
}

export function formatUtcDate(iso: string): string {
  return `${utcDateFormatter.format(new Date(iso))} UTC`;
}
