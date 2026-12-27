import { describe, expect, it } from 'vitest';

import { QuotaAdmissionResponseError, parseQuotaReservationResult } from './quota-admission.js';

describe('quota admission response parsing', () => {
  it('parses every bounded status and rejection detail', () => {
    expect(parseQuotaReservationResult({ status: 'off' })).toEqual({ status: 'off' });
    for (const status of [
      'permission_denied',
      'admission_conflict',
      'key_unavailable',
      'duplicate_event_id',
      'invalid_request',
      'quota_unavailable',
    ] as const) {
      expect(parseQuotaReservationResult({ status })).toEqual({ status });
    }
    expect(
      parseQuotaReservationResult({
        status: 'reserved',
        cycle_id: 1,
        candidate_ms: 1_789_368_123_456,
        period_ms: 1_788_220_800_000,
        mode: 'enforce',
      }),
    ).toEqual({
      status: 'reserved',
      cycleId: 1,
      candidateMs: 1_789_368_123_456,
      periodMs: 1_788_220_800_000,
      mode: 'enforce',
    });
    expect(
      parseQuotaReservationResult({
        status: 'reserved',
        cycle_id: 2,
        candidate_ms: 1,
        period_ms: 0,
        mode: 'shadow',
        would_reject: {
          retry_after: 17,
          scope: 'project',
          window: 'monthly',
          resource: 'bytes',
        },
      }),
    ).toEqual({
      status: 'reserved',
      cycleId: 2,
      candidateMs: 1,
      periodMs: 0,
      mode: 'shadow',
      wouldReject: {
        retryAfter: 17,
        scope: 'project',
        window: 'monthly',
        resource: 'bytes',
      },
    });
    expect(
      parseQuotaReservationResult({
        status: 'duplicate',
        cycle_id: 3,
        candidate_ms: 4,
        period_ms: 5,
        mode: 'enforce',
      }),
    ).toEqual({
      status: 'duplicate',
      cycleId: 3,
      candidateMs: 4,
      periodMs: 5,
      mode: 'enforce',
    });
    expect(
      parseQuotaReservationResult({
        status: 'rate_limited',
        retry_after: 1,
        scope: 'key',
        window: 'burst',
        resource: 'events',
      }),
    ).toEqual({
      status: 'rate_limited',
      retryAfter: 1,
      scope: 'key',
      window: 'burst',
      resource: 'events',
    });
  });

  it('fails closed on malformed and unbounded response shapes', () => {
    const invalid: unknown[] = [
      null,
      [],
      'off',
      {},
      { status: 'unknown' },
      { status: 'reserved', cycle_id: -1, candidate_ms: 0, period_ms: 0, mode: 'enforce' },
      { status: 'reserved', cycle_id: 1.5, candidate_ms: 0, period_ms: 0, mode: 'enforce' },
      { status: 'reserved', cycle_id: 1, candidate_ms: 0, period_ms: 0, mode: 'off' },
      {
        status: 'reserved',
        cycle_id: 1,
        candidate_ms: 0,
        period_ms: 0,
        mode: 'enforce',
        would_reject: 'no',
      },
      { status: 'duplicate', cycle_id: 1, candidate_ms: 0, period_ms: 0, mode: 'off' },
      {
        status: 'rate_limited',
        retry_after: 0,
        scope: 'key',
        window: 'burst',
        resource: 'events',
      },
      {
        status: 'rate_limited',
        retry_after: 1,
        scope: 'tenant',
        window: 'burst',
        resource: 'events',
      },
      {
        status: 'rate_limited',
        retry_after: 1,
        scope: 'key',
        window: 'daily',
        resource: 'events',
      },
      {
        status: 'rate_limited',
        retry_after: 1,
        scope: 'key',
        window: 'burst',
        resource: 'items',
      },
    ];
    for (const value of invalid) {
      expect(() => parseQuotaReservationResult(value)).toThrow(QuotaAdmissionResponseError);
    }
  });
});
