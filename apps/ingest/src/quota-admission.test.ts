import type { Sql } from 'postgres';
import { describe, expect, it } from 'vitest';

import {
  QuotaAdmissionResponseError,
  parseQuotaFinishAttemptResult,
  parseQuotaPolicyMetadataResult,
  parseQuotaReservationResult,
  verifyQuotaReserverPrivileges,
} from './quota-admission.js';

const TOKEN = 'a'.repeat(32);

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
        fence: 1,
        attempt_token: TOKEN,
        lease_expires_at_ms: 1_789_368_183_456,
        lease_duration_ms: 60_000,
        candidate_ms: 1_789_368_123_456,
        period_ms: 1_788_220_800_000,
        mode: 'enforce',
        takeover: false,
      }),
    ).toEqual({
      status: 'reserved',
      cycleId: 1,
      fence: 1,
      attemptToken: TOKEN,
      leaseExpiresAtMs: 1_789_368_183_456,
      leaseDurationMs: 60_000,
      candidateMs: 1_789_368_123_456,
      periodMs: 1_788_220_800_000,
      mode: 'enforce',
      takeover: false,
    });
    expect(
      parseQuotaReservationResult({
        status: 'reserved',
        cycle_id: 2,
        fence: 2,
        attempt_token: TOKEN,
        lease_expires_at_ms: 60_000,
        lease_duration_ms: 60_000,
        candidate_ms: 1,
        period_ms: 0,
        mode: 'shadow',
        takeover: true,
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
      fence: 2,
      attemptToken: TOKEN,
      leaseExpiresAtMs: 60_000,
      leaseDurationMs: 60_000,
      candidateMs: 1,
      periodMs: 0,
      mode: 'shadow',
      takeover: true,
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
        status: 'admission_in_progress',
        cycle_id: 3,
        fence: 2,
        retry_after: 12,
      }),
    ).toEqual({
      status: 'admission_in_progress',
      cycleId: 3,
      fence: 2,
      retryAfter: 12,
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

  it('fails closed on malformed and unbounded reservation shapes', () => {
    const validReserved = {
      status: 'reserved',
      cycle_id: 1,
      fence: 1,
      attempt_token: TOKEN,
      lease_expires_at_ms: 1000,
      lease_duration_ms: 1000,
      candidate_ms: 0,
      period_ms: 0,
      mode: 'enforce',
      takeover: false,
    };
    const invalid: unknown[] = [
      null,
      [],
      'off',
      {},
      { status: 'unknown' },
      { ...validReserved, cycle_id: 0 },
      { ...validReserved, cycle_id: -1 },
      { ...validReserved, cycle_id: 1.5 },
      { ...validReserved, fence: 0 },
      { ...validReserved, attempt_token: 'short' },
      { ...validReserved, lease_expires_at_ms: -1 },
      { ...validReserved, lease_duration_ms: 0 },
      { ...validReserved, lease_duration_ms: -1 },
      { ...validReserved, lease_duration_ms: '60000' },
      { ...validReserved, takeover: 'false' },
      { ...validReserved, mode: 'off' },
      { ...validReserved, would_reject: 'no' },
      { status: 'duplicate', cycle_id: 0, candidate_ms: 0, period_ms: 0, mode: 'enforce' },
      { status: 'duplicate', cycle_id: 1, candidate_ms: 0, period_ms: 0, mode: 'off' },
      { status: 'admission_in_progress', cycle_id: 1, fence: 1, retry_after: 0 },
      { status: 'admission_in_progress', cycle_id: 1, fence: 0, retry_after: 1 },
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

  it('parses and validates finish_attempt results strictly', () => {
    expect(parseQuotaFinishAttemptResult({ status: 'confirmed', cycle_id: 1, fence: 1 })).toEqual({
      status: 'confirmed',
      cycleId: 1,
      fence: 1,
    });
    expect(
      parseQuotaFinishAttemptResult({
        status: 'confirmed',
        cycle_id: 1,
        callback_ignored: true,
      }),
    ).toEqual({
      status: 'confirmed',
      cycleId: 1,
      callbackIgnored: true,
    });
    expect(parseQuotaFinishAttemptResult({ status: 'released', cycle_id: 2, fence: 1 })).toEqual({
      status: 'released',
      cycleId: 2,
      fence: 1,
    });
    expect(
      parseQuotaFinishAttemptResult({
        status: 'uncertain',
        cycle_id: 3,
        fence: 2,
        lease_expired: true,
        positive_evidence: true,
      }),
    ).toEqual({
      status: 'uncertain',
      cycleId: 3,
      fence: 2,
      leaseExpired: true,
      positiveEvidence: true,
    });
    expect(
      parseQuotaFinishAttemptResult({
        status: 'stale_recorded',
        cycle_id: 4,
        fence: 1,
        positive_evidence: true,
      }),
    ).toEqual({
      status: 'stale_recorded',
      cycleId: 4,
      fence: 1,
      positiveEvidence: true,
    });
    expect(
      parseQuotaFinishAttemptResult({ status: 'callback_ignored', cycle_id: 5, fence: 1 }),
    ).toEqual({
      status: 'callback_ignored',
      cycleId: 5,
      fence: 1,
    });

    for (const invalid of [
      null,
      {},
      { status: 'other', cycle_id: 1 },
      { status: 'confirmed', cycle_id: 0 },
      { status: 'stale_recorded', cycle_id: 1, fence: 1 },
      { status: 'uncertain', cycle_id: 1 },
      { status: 'callback_ignored', cycle_id: 1, fence: 0 },
    ]) {
      expect(() => parseQuotaFinishAttemptResult(invalid)).toThrow(QuotaAdmissionResponseError);
    }
  });

  it('parses quota policy metadata strictly and verifies least-privilege reserver checks (P1-1, P1-4)', async () => {
    expect(parseQuotaPolicyMetadataResult({ status: 'quota_unavailable' })).toEqual({
      status: 'quota_unavailable',
    });
    expect(
      parseQuotaPolicyMetadataResult({
        status: 'off',
        switch_mode: 'off',
        policy_mode: null,
        effective_mode: 'off',
        policy_revision: null,
        current_digest_version: null,
      }),
    ).toMatchObject({ status: 'off', policyRevision: null });
    expect(
      parseQuotaPolicyMetadataResult({
        status: 'ok',
        project_id: 'prj_checkout',
        switch_mode: 'enforce',
        policy_mode: 'enforce',
        effective_mode: 'enforce',
        policy_revision: 4,
        current_digest_version: 2,
      }),
    ).toEqual({
      status: 'ok',
      projectId: 'prj_checkout',
      switchMode: 'enforce',
      policyMode: 'enforce',
      effectiveMode: 'enforce',
      policyRevision: 4,
      currentDigestVersion: 2,
    });
    expect(() =>
      parseQuotaPolicyMetadataResult({
        status: 'ok',
        project_id: 'prj_checkout',
        switch_mode: 'enforce',
        policy_mode: 'enforce',
        effective_mode: 'enforce',
        policy_revision: 0,
        current_digest_version: 1,
      }),
    ).toThrow(QuotaAdmissionResponseError);

    const baseValidRow = {
      is_super: false,
      owner_member: false,
      owner_usage: false,
      owner_set: false,
      has_quota_usage: true,
      can_admit_8: true,
      can_admit_9: true,
      can_admit_checked: true,
      can_finish: true,
      can_metadata: true,
      can_reconcile_ack: false,
      can_operator_release: false,
      can_resolve_admissions: false,
      can_list_unresolved: false,
      can_unresolved_metrics: false,
      can_get_project_usage: false,
      has_quota_create: false,
      quota_table_count: 8,
      can_write_any_quota_table: false,
    };
    const validSql = (async () => [baseValidRow]) as unknown as Sql;
    await expect(verifyQuotaReserverPrivileges(validSql)).resolves.toBeUndefined();

    const ownerMemberSql = (async () => [
      { ...baseValidRow, owner_member: true, owner_set: true, has_quota_usage: false },
    ]) as unknown as Sql;
    await expect(verifyQuotaReserverPrivileges(ownerMemberSql)).rejects.toThrow(
      /must not be a superuser or hold spectro_quota_owner/u,
    );

    for (const override of [
      { can_reconcile_ack: true },
      { can_resolve_admissions: true },
      { can_get_project_usage: true },
      { has_quota_create: true },
      { can_write_any_quota_table: true },
    ]) {
      const badSql = (async () => [{ ...baseValidRow, ...override }]) as unknown as Sql;
      // oxlint-disable-next-line no-await-in-loop -- test each forbidden privilege independently.
      await expect(verifyQuotaReserverPrivileges(badSql)).rejects.toThrow(
        /forbidden quota function, schema CREATE, or direct table write/u,
      );
    }

    const zeroTablesSql = (async () => [
      { ...baseValidRow, quota_table_count: 0 },
    ]) as unknown as Sql;
    await expect(verifyQuotaReserverPrivileges(zeroTablesSql)).rejects.toThrow(
      /Could not verify quota reserver database privileges/u,
    );
  });
});
