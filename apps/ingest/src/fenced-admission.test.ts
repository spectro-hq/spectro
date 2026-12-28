import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AdmissionPublishError,
  LocalTestQuotaCustody,
  type FencedAdmissionPublisher,
} from '@spectro/pipeline';
import { ENVELOPE_VERSION, EVENT_VERSION, type Envelope } from '@spectro/protocol';

import { createIngestApp } from './app.js';
import {
  FencedQuotaAdmissionCoordinator,
  type FencedQuotaAdmissionHandler,
  type QuotaAccountingFailureNotice,
} from './fenced-admission.js';
import type { QuotaAdmissionPort } from './quota-admission.js';

const TOKEN = 'b'.repeat(32);
const apps: ReturnType<typeof createIngestApp>[] = [];

const custody = LocalTestQuotaCustody.create({
  currentVersion: 1,
  keys: new Map([[1, Buffer.from('fenced-admission-unit-test-key-v1-0123456789')]]),
});

const envelope: Envelope = {
  version: ENVELOPE_VERSION,
  sentAt: 1_789_368_123_456,
  items: [
    {
      type: 'event',
      payload: {
        id: '01994f36-017a-78db-82af-8d463d754f1e',
        type: 'custom',
        name: 'fenced_unit_test',
        version: EVENT_VERSION,
        timestamp: 1_789_368_123_456,
        context: {
          sdk: { name: '@spectro/browser', version: '0.1.0' },
          project: { id: 'prj_checkout' },
          environment: 'production',
        },
        payload: { properties: { ok: true } },
      },
    },
  ],
};

function requestInput() {
  return {
    writeKeyId: 'key_checkout_prod',
    projectId: 'prj_checkout',
    environment: 'production',
    envelope,
  };
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('FencedQuotaAdmissionCoordinator', () => {
  it('validates lease and publish timeout ordering', () => {
    const quotaAdmission: QuotaAdmissionPort = {
      reserve: vi.fn<QuotaAdmissionPort['reserve']>(),
      finishAttempt: vi.fn<QuotaAdmissionPort['finishAttempt']>(),
    };
    const publisher: FencedAdmissionPublisher = {
      publish: vi.fn<FencedAdmissionPublisher['publish']>(),
    };
    expect(
      () =>
        new FencedQuotaAdmissionCoordinator({
          custody,
          quotaAdmission,
          publisher,
          leaseMs: 1_000,
          publishTimeoutMs: 1_000,
        }),
    ).toThrow(/strictly shorter/);
    expect(
      () =>
        new FencedQuotaAdmissionCoordinator({
          custody,
          quotaAdmission,
          publisher,
          leaseMs: 49,
          publishTimeoutMs: 10,
        }),
    ).toThrow(/between 50 and 300000/);
    expect(
      () =>
        new FencedQuotaAdmissionCoordinator({
          custody,
          quotaAdmission,
          publisher,
          leaseMs: 10_000,
          publishTimeoutMs: 2_000,
          leaseSafetyMarginMs: 0,
        }),
    ).toThrow(/positive integer/);
    expect(
      () =>
        new FencedQuotaAdmissionCoordinator({
          custody,
          quotaAdmission,
          publisher,
          leaseMs: 3_000,
          publishTimeoutMs: 2_000,
          leaseSafetyMarginMs: 1_000,
        }),
    ).toThrow(/strictly shorter than the lease/);
    expect(
      () =>
        new FencedQuotaAdmissionCoordinator({
          custody,
          quotaAdmission,
          publisher,
          leaseMs: 10_000,
          publishTimeoutMs: 2_000,
          leaseSafetyMarginMs: 1_000,
          minRemainingLeaseMs: 2_999,
        }),
    ).toThrow(/at least publish timeout plus safety margin/);
  });

  it('publishes with legacy defaults when global/project quota mode is off', async () => {
    const quotaAdmission: QuotaAdmissionPort = {
      reserve: vi.fn<QuotaAdmissionPort['reserve']>(async () => ({ status: 'off' as const })),
      finishAttempt: vi.fn<QuotaAdmissionPort['finishAttempt']>(),
    };
    const publish = vi.fn<FencedAdmissionPublisher['publish']>(async () => ({
      stream: 'SPECTRO_ADMITTED',
      sequence: 1,
      duplicate: false,
    }));
    const coordinator = new FencedQuotaAdmissionCoordinator({
      custody,
      quotaAdmission,
      publisher: { publish },
    });

    await expect(coordinator.admit(requestInput())).resolves.toEqual({
      status: 'accepted',
      accepted: 1,
      duplicate: false,
      accountingConfirmed: true,
    });
    expect(publish).toHaveBeenCalledWith(envelope, {});
    expect(quotaAdmission.finishAttempt).not.toHaveBeenCalled();
  });

  it('publishes once with submission msgID and confirms with broker receipt on happy path', async () => {
    const reserve = vi.fn<QuotaAdmissionPort['reserve']>(async () => ({
      status: 'reserved',
      cycleId: 10,
      fence: 1,
      attemptToken: TOKEN,
      leaseExpiresAtMs: Date.now() + 60_000,
      candidateMs: 1_789_368_124_000,
      periodMs: 1_788_220_800_000,
      mode: 'enforce',
      takeover: false,
    }));
    const finishAttempt = vi.fn<QuotaAdmissionPort['finishAttempt']>(async () => ({
      status: 'confirmed',
      cycleId: 10,
      fence: 1,
    }));
    const publish = vi.fn<FencedAdmissionPublisher['publish']>(async () => ({
      stream: 'SPECTRO_ADMITTED',
      sequence: 42,
      duplicate: false,
    }));
    const coordinator = new FencedQuotaAdmissionCoordinator({
      custody,
      quotaAdmission: { reserve, finishAttempt },
      publisher: { publish },
      leaseMs: 10_000,
      publishTimeoutMs: 2_000,
    });

    const result = await coordinator.admit(requestInput());
    expect(result).toEqual({
      status: 'accepted',
      accepted: 1,
      cycleId: 10,
      duplicate: false,
      accountingConfirmed: true,
    });
    const submissionId = reserve.mock.calls[0]![0].submissionId;
    expect(publish).toHaveBeenCalledWith(envelope, {
      msgId: submissionId,
      submissionId,
      admittedAt: 1_789_368_124_000,
      timeoutMs: 2_000,
    });
    expect(finishAttempt).toHaveBeenCalledWith({
      cycleId: 10,
      fence: 1,
      attemptToken: TOKEN,
      outcome: 'ack',
      brokerAck: { stream: 'SPECTRO_ADMITTED', sequence: 42, duplicate: false },
    });
  });

  it('still returns accepted when a known JetStream ACK is followed by accounting failure or stale result', async () => {
    const notices: QuotaAccountingFailureNotice[] = [];
    const reserve = vi.fn<QuotaAdmissionPort['reserve']>(async () => ({
      status: 'reserved',
      cycleId: 11,
      fence: 1,
      attemptToken: TOKEN,
      leaseExpiresAtMs: Date.now() + 60_000,
      candidateMs: 1_789_368_124_000,
      periodMs: 1_788_220_800_000,
      mode: 'enforce',
      takeover: false,
    }));
    const publish = vi.fn<FencedAdmissionPublisher['publish']>(async () => ({
      stream: 'SPECTRO_ADMITTED',
      sequence: 43,
      duplicate: false,
    }));
    const throwingFinish = vi.fn<QuotaAdmissionPort['finishAttempt']>(async () => {
      throw new Error('secret-db-error');
    });
    const coordinator1 = new FencedQuotaAdmissionCoordinator({
      custody,
      quotaAdmission: { reserve, finishAttempt: throwingFinish },
      publisher: { publish },
      onAccountingFailure: (notice) => {
        notices.push(notice);
        throw new Error('hook-failure-must-be-ignored');
      },
    });
    await expect(coordinator1.admit(requestInput())).resolves.toEqual({
      status: 'accepted',
      accepted: 1,
      cycleId: 11,
      duplicate: false,
      accountingConfirmed: false,
    });
    expect(notices).toEqual([{ code: 'ack_confirmation_error', cycleId: 11, fence: 1 }]);

    const staleFinish = vi.fn<QuotaAdmissionPort['finishAttempt']>(async () => ({
      status: 'stale_recorded',
      cycleId: 11,
      fence: 1,
      positiveEvidence: true,
    }));
    const coordinator2 = new FencedQuotaAdmissionCoordinator({
      custody,
      quotaAdmission: { reserve, finishAttempt: staleFinish },
      publisher: { publish },
      onAccountingFailure: (notice) => notices.push(notice),
    });
    await expect(coordinator2.admit(requestInput())).resolves.toEqual({
      status: 'accepted',
      accepted: 1,
      cycleId: 11,
      duplicate: false,
      accountingConfirmed: false,
    });
    expect(notices.at(-1)).toEqual({
      code: 'ack_confirmation_not_confirmed',
      cycleId: 11,
      fence: 1,
    });
  });

  it('classifies publish failure conservatively as refused or uncertain before returning admission_unavailable', async () => {
    const reserve = vi.fn<QuotaAdmissionPort['reserve']>(async () => ({
      status: 'reserved',
      cycleId: 12,
      fence: 1,
      attemptToken: TOKEN,
      leaseExpiresAtMs: Date.now() + 60_000,
      candidateMs: 1_789_368_124_000,
      periodMs: 1_788_220_800_000,
      mode: 'enforce',
      takeover: false,
    }));
    const finishAttempt = vi.fn<QuotaAdmissionPort['finishAttempt']>(async () => ({
      status: 'released',
      cycleId: 12,
      fence: 1,
    }));
    const refusedPublisher: FencedAdmissionPublisher = {
      publish: vi.fn<FencedAdmissionPublisher['publish']>(async () => {
        throw new AdmissionPublishError('refused', 'connection_closed');
      }),
    };
    const refusedCoordinator = new FencedQuotaAdmissionCoordinator({
      custody,
      quotaAdmission: { reserve, finishAttempt },
      publisher: refusedPublisher,
    });
    await expect(refusedCoordinator.admit(requestInput())).resolves.toEqual({
      status: 'admission_unavailable',
    });
    expect(finishAttempt).toHaveBeenLastCalledWith({
      cycleId: 12,
      fence: 1,
      attemptToken: TOKEN,
      outcome: 'refused',
    });

    const uncertainPublisher: FencedAdmissionPublisher = {
      publish: vi.fn<FencedAdmissionPublisher['publish']>(async () => {
        throw new Error('timeout after write');
      }),
    };
    const uncertainCoordinator = new FencedQuotaAdmissionCoordinator({
      custody,
      quotaAdmission: { reserve, finishAttempt },
      publisher: uncertainPublisher,
    });
    await expect(uncertainCoordinator.admit(requestInput())).resolves.toEqual({
      status: 'admission_unavailable',
    });
    expect(finishAttempt).toHaveBeenLastCalledWith({
      cycleId: 12,
      fence: 1,
      attemptToken: TOKEN,
      outcome: 'uncertain',
    });

    // Generic 503 after dispatch must remain uncertain (never refused).
    const generic503Publisher: FencedAdmissionPublisher = {
      publish: vi.fn<FencedAdmissionPublisher['publish']>(async () => {
        throw Object.assign(new Error('post-dispatch 503'), { code: '503' });
      }),
    };
    const generic503Coordinator = new FencedQuotaAdmissionCoordinator({
      custody,
      quotaAdmission: { reserve, finishAttempt },
      publisher: generic503Publisher,
    });
    await expect(generic503Coordinator.admit(requestInput())).resolves.toEqual({
      status: 'admission_unavailable',
    });
    expect(finishAttempt).toHaveBeenLastCalledWith({
      cycleId: 12,
      fence: 1,
      attemptToken: TOKEN,
      outcome: 'uncertain',
    });
  });

  it('refuses to dispatch when monotonic remaining lease cannot cover publishTimeoutMs + safetyMarginMs and ignores wall-clock skew', async () => {
    const publish = vi.fn<FencedAdmissionPublisher['publish']>(async () => ({
      stream: 'SPECTRO_ADMITTED',
      sequence: 99,
      duplicate: false,
    }));
    const finishAttempt = vi.fn<QuotaAdmissionPort['finishAttempt']>(async () => ({
      status: 'uncertain' as const,
      cycleId: 13,
      fence: 1,
    }));

    // 1. Stalled reserve() consuming the entire lease fails closed as uncertain
    // even when DB wall-clock leaseExpiresAtMs is hours in the future.
    let mono = 1_000;
    const expiredCoordinator = new FencedQuotaAdmissionCoordinator({
      custody,
      quotaAdmission: {
        reserve: async () => {
          mono += 10_000;
          return {
            status: 'reserved',
            cycleId: 13,
            fence: 1,
            attemptToken: TOKEN,
            leaseExpiresAtMs: Date.now() + 3_600_000,
            leaseDurationMs: 10_000,
            candidateMs: 900,
            periodMs: 0,
            mode: 'enforce',
            takeover: false,
          };
        },
        finishAttempt,
      },
      publisher: { publish },
      leaseMs: 10_000,
      publishTimeoutMs: 2_000,
      leaseSafetyMarginMs: 1_000,
      monotonicNow: () => mono,
    });
    await expect(expiredCoordinator.admit(requestInput())).resolves.toEqual({
      status: 'admission_unavailable',
    });
    expect(publish).not.toHaveBeenCalled();
    expect(finishAttempt).toHaveBeenCalledWith({
      cycleId: 13,
      fence: 1,
      attemptToken: TOKEN,
      outcome: 'uncertain',
    });

    // 2. Remaining lease below publishTimeoutMs + safetyMarginMs (2500 < 3000)
    // refuses dispatch with outcome 'refused' without publishing.
    mono = 1_000;
    const tightCoordinator = new FencedQuotaAdmissionCoordinator({
      custody,
      quotaAdmission: {
        reserve: async () => {
          mono += 7_500;
          return {
            status: 'reserved',
            cycleId: 14,
            fence: 1,
            attemptToken: TOKEN,
            leaseExpiresAtMs: Date.now() + 3_600_000,
            leaseDurationMs: 10_000,
            candidateMs: 900,
            periodMs: 0,
            mode: 'enforce',
            takeover: false,
          };
        },
        finishAttempt,
      },
      publisher: { publish },
      leaseMs: 10_000,
      publishTimeoutMs: 2_000,
      leaseSafetyMarginMs: 1_000,
      monotonicNow: () => mono,
    });
    await expect(tightCoordinator.admit(requestInput())).resolves.toEqual({
      status: 'admission_unavailable',
    });
    expect(publish).not.toHaveBeenCalled();
    expect(finishAttempt).toHaveBeenLastCalledWith({
      cycleId: 14,
      fence: 1,
      attemptToken: TOKEN,
      outcome: 'refused',
    });

    // 3. DB-returned leaseDurationMs shorter than configured leaseMs is honored conservatively.
    mono = 1_000;
    const shortGrantCoordinator = new FencedQuotaAdmissionCoordinator({
      custody,
      quotaAdmission: {
        reserve: async () => {
          mono += 100;
          return {
            status: 'reserved',
            cycleId: 15,
            fence: 1,
            attemptToken: TOKEN,
            leaseExpiresAtMs: Date.now() + 3_600_000,
            leaseDurationMs: 2_500,
            candidateMs: 900,
            periodMs: 0,
            mode: 'enforce',
            takeover: false,
          };
        },
        finishAttempt,
      },
      publisher: { publish },
      leaseMs: 10_000,
      publishTimeoutMs: 2_000,
      leaseSafetyMarginMs: 1_000,
      monotonicNow: () => mono,
    });
    await expect(shortGrantCoordinator.admit(requestInput())).resolves.toEqual({
      status: 'admission_unavailable',
    });
    expect(publish).not.toHaveBeenCalled();
    expect(finishAttempt).toHaveBeenLastCalledWith({
      cycleId: 15,
      fence: 1,
      attemptToken: TOKEN,
      outcome: 'refused',
    });

    // 4. Fast reserve() still dispatches even if DB wall-clock leaseExpiresAtMs
    // appears far in the past due to host clock skew.
    mono = 1_000;
    const skewedFinish = vi.fn<QuotaAdmissionPort['finishAttempt']>(async () => ({
      status: 'confirmed' as const,
      cycleId: 16,
      fence: 1,
    }));
    const skewedCoordinator = new FencedQuotaAdmissionCoordinator({
      custody,
      quotaAdmission: {
        reserve: async () => {
          mono += 20;
          return {
            status: 'reserved',
            cycleId: 16,
            fence: 1,
            attemptToken: TOKEN,
            leaseExpiresAtMs: 1_000,
            leaseDurationMs: 10_000,
            candidateMs: 900,
            periodMs: 0,
            mode: 'enforce',
            takeover: false,
          };
        },
        finishAttempt: skewedFinish,
      },
      publisher: { publish },
      leaseMs: 10_000,
      publishTimeoutMs: 2_000,
      leaseSafetyMarginMs: 1_000,
      monotonicNow: () => mono,
    });
    await expect(skewedCoordinator.admit(requestInput())).resolves.toEqual({
      status: 'accepted',
      accepted: 1,
      cycleId: 16,
      duplicate: false,
      accountingConfirmed: true,
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(skewedFinish).toHaveBeenCalledTimes(1);
  });

  it('never publishes on duplicate, admission_in_progress, rate_limited, conflict, or outage', async () => {
    const publish = vi.fn<FencedAdmissionPublisher['publish']>();
    const cases = [
      {
        reserved: {
          status: 'duplicate' as const,
          cycleId: 1,
          candidateMs: 2,
          periodMs: 3,
          mode: 'enforce' as const,
        },
        expected: {
          status: 'accepted',
          accepted: 1,
          cycleId: 1,
          duplicate: true,
          accountingConfirmed: true,
        },
      },
      {
        reserved: {
          status: 'admission_in_progress' as const,
          cycleId: 1,
          fence: 1,
          retryAfter: 5,
        },
        expected: { status: 'admission_in_progress', retryAfter: 5 },
      },
      {
        reserved: {
          status: 'rate_limited' as const,
          retryAfter: 17,
          scope: 'project' as const,
          window: 'monthly' as const,
          resource: 'bytes' as const,
        },
        expected: {
          status: 'rate_limited',
          retryAfter: 17,
          scope: 'project',
          window: 'monthly',
          resource: 'bytes',
        },
      },
      {
        reserved: { status: 'admission_conflict' as const },
        expected: { status: 'admission_conflict' },
      },
      {
        reserved: { status: 'key_unavailable' as const },
        expected: { status: 'key_unavailable' },
      },
    ];
    for (const testCase of cases) {
      const coordinator = new FencedQuotaAdmissionCoordinator({
        custody,
        quotaAdmission: {
          reserve: async () => testCase.reserved,
          finishAttempt: vi.fn<QuotaAdmissionPort['finishAttempt']>(),
        },
        publisher: { publish },
      });
      // oxlint-disable-next-line no-await-in-loop -- verify each non-publishing branch independently.
      await expect(coordinator.admit(requestInput())).resolves.toEqual(testCase.expected);
    }
    expect(publish).not.toHaveBeenCalled();

    const failingCoordinator = new FencedQuotaAdmissionCoordinator({
      custody,
      quotaAdmission: {
        reserve: async () => {
          throw new Error('pg unavailable');
        },
        finishAttempt: vi.fn<QuotaAdmissionPort['finishAttempt']>(),
      },
      publisher: { publish },
    });
    await expect(failingCoordinator.admit(requestInput())).resolves.toEqual({
      status: 'quota_unavailable',
    });
  });
});

describe('createIngestApp optional quotaAdmission wiring', () => {
  it('requires a write-key authorizer when quotaAdmission is supplied', () => {
    const quotaAdmission: FencedQuotaAdmissionHandler = {
      admit: vi.fn<FencedQuotaAdmissionHandler['admit']>(),
    };
    expect(() => createIngestApp({ apiKey: 'sp_test', quotaAdmission })).toThrow(
      /write-key authorizer/,
    );
  });

  it('maps bounded quota outcomes to HTTP status codes and Retry-After headers', async () => {
    const admit = vi.fn<FencedQuotaAdmissionHandler['admit']>();
    const app = createIngestApp({
      writeKeyAuthorizer: {
        authorize: async () => ({
          writeKeyId: 'key_checkout_prod',
          projectId: 'prj_checkout',
          environment: 'production',
          allowedOrigins: [],
        }),
      },
      quotaAdmission: { admit },
    });
    apps.push(app);

    const post = () =>
      app.inject({
        method: 'POST',
        url: '/v1/envelope',
        headers: { 'x-spectro-key': 'spk_test' },
        payload: envelope,
      });

    admit.mockResolvedValueOnce({
      status: 'rate_limited',
      retryAfter: 17,
      scope: 'project',
      window: 'monthly',
      resource: 'bytes',
    });
    const limited = await post();
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('17');
    expect(limited.json()).toEqual({
      error: {
        code: 'rate_limited',
        message: 'The project admission limit has been reached.',
        scope: 'project',
        window: 'monthly',
        resource: 'bytes',
      },
    });

    admit.mockResolvedValueOnce({ status: 'admission_in_progress', retryAfter: 4 });
    const inProgress = await post();
    expect(inProgress.statusCode).toBe(503);
    expect(inProgress.headers['retry-after']).toBe('4');
    expect(inProgress.json()).toMatchObject({ error: { code: 'admission_in_progress' } });

    admit.mockResolvedValueOnce({ status: 'admission_conflict' });
    expect((await post()).statusCode).toBe(409);

    admit.mockResolvedValueOnce({ status: 'quota_unavailable' });
    expect((await post()).statusCode).toBe(503);

    admit.mockRejectedValueOnce(new Error('private-db-secret'));
    const thrown = await post();
    expect(thrown.statusCode).toBe(503);
    expect(thrown.body).not.toContain('private-db-secret');

    admit.mockResolvedValueOnce({
      status: 'accepted',
      accepted: 1,
      duplicate: true,
      accountingConfirmed: true,
    });
    const accepted = await post();
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json()).toEqual({ accepted: 1 });
  });

  it('propagates shadow wouldReject notices without returning 429 and emits bounded redacted logs', async () => {
    const reserve = vi.fn<QuotaAdmissionPort['reserve']>(async () => ({
      status: 'reserved',
      cycleId: 21,
      fence: 1,
      attemptToken: TOKEN,
      leaseExpiresAtMs: Date.now() + 60_000,
      candidateMs: 1_789_368_124_000,
      periodMs: 1_788_220_800_000,
      mode: 'shadow',
      takeover: false,
      wouldReject: {
        retryAfter: 12,
        scope: 'project',
        window: 'burst',
        resource: 'events',
      },
    }));
    const finishAttempt = vi.fn<QuotaAdmissionPort['finishAttempt']>(async () => ({
      status: 'confirmed',
      cycleId: 21,
      fence: 1,
    }));
    const publish = vi.fn<FencedAdmissionPublisher['publish']>(async () => ({
      stream: 'SPECTRO_ADMITTED',
      sequence: 77,
      duplicate: false,
    }));
    const notices: Record<string, unknown>[] = [];
    const coordinator = new FencedQuotaAdmissionCoordinator({
      custody,
      quotaAdmission: { reserve, finishAttempt },
      publisher: { publish },
      onWouldReject: (notice) => {
        notices.push({ ...notice });
        throw new Error('shadow-hook-failure-must-be-ignored');
      },
    });
    const logLines: string[] = [];
    const app = createIngestApp({
      writeKeyAuthorizer: {
        authorize: async () => ({
          writeKeyId: 'key_checkout_prod',
          projectId: 'prj_checkout',
          environment: 'production',
          allowedOrigins: [],
        }),
      },
      quotaAdmission: coordinator,
      logger: {
        level: 'info',
        stream: {
          write(chunk: string) {
            logLines.push(chunk);
          },
        },
      },
    });
    apps.push(app);

    const rawKey = `spk_${'S'.repeat(43)}`;
    const response = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { 'x-spectro-key': rawKey },
      payload: envelope,
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ accepted: 1 });
    expect(notices).toEqual([
      {
        projectId: 'prj_checkout',
        environment: 'production',
        retryAfter: 12,
        scope: 'project',
        window: 'burst',
        resource: 'events',
      },
    ]);
    const joinedLogs = logLines.join('');
    expect(joinedLogs).toContain('"code":"would_reject"');
    expect(joinedLogs).toContain('"projectId":"prj_checkout"');
    expect(joinedLogs).not.toContain(rawKey);
    expect(joinedLogs).not.toContain('fenced_unit_test');
  });

  it('enforces live policy floor, current_digest_version matching, and managed custody requirements (P1-1, P2-7)', async () => {
    const publish = vi.fn<FencedAdmissionPublisher['publish']>(async () => ({
      stream: 'SPECTRO_ADMITTED',
      sequence: 1,
      duplicate: false,
    }));
    const reserve = vi.fn<QuotaAdmissionPort['reserve']>(async () => ({
      status: 'off' as const,
    }));

    expect(
      () =>
        new FencedQuotaAdmissionCoordinator({
          custody: {
            target: 'aws-kms+object-lock-s3',
            currentVersion: async () => 1,
            availableVersions: async () => [1],
            computeMac: async () => 'a'.repeat(64),
            verifyMac: async () => true,
          },
          quotaAdmission: { reserve, finishAttempt: vi.fn<QuotaAdmissionPort['finishAttempt']>() },
          publisher: { publish },
        }),
    ).toThrow(/external policyProtection, getPolicyMetadata, and reserveChecked/u);

    expect(
      () =>
        new FencedQuotaAdmissionCoordinator({
          custody,
          policyProtection: {
            target: 'aws-kms+object-lock-s3',
            readMinimumTrustedPolicyRevision: async () => 1,
            readCheckpointDigest: async () => undefined,
          },
          quotaAdmission: {
            getPolicyMetadata: async () => ({
              status: 'ok',
              projectId: 'prj_checkout',
              switchMode: 'enforce',
              policyMode: 'enforce',
              effectiveMode: 'enforce',
              policyRevision: 1,
              currentDigestVersion: 1,
            }),
            reserve,
            finishAttempt: vi.fn<QuotaAdmissionPort['finishAttempt']>(),
          },
          publisher: { publish },
        }),
    ).toThrow(/requires reserveChecked support/u);

    let dbRevision = 3;
    let dbDigestVersion = 1;
    let dbEffectiveMode: 'off' | 'shadow' | 'enforce' = 'enforce';
    let s3Floor = 5;
    let s3Throw = false;
    let reserveCheckedDrift: 'none' | 'quota_unavailable' | 'key_unavailable' = 'none';
    const reserveChecked = vi.fn<NonNullable<QuotaAdmissionPort['reserveChecked']>>(async (req) => {
      if (reserveCheckedDrift !== 'none') {
        return { status: reserveCheckedDrift };
      }
      if (req.expectedEffectiveMode === 'off') {
        return { status: 'off' };
      }
      return { status: 'off' };
    });
    const coordinator = new FencedQuotaAdmissionCoordinator({
      custody,
      policyProtection: {
        target: 'aws-kms+object-lock-s3',
        readMinimumTrustedPolicyRevision: async () => {
          if (s3Throw) throw new Error('s3 outage');
          return s3Floor;
        },
        readCheckpointDigest: async () => undefined,
      },
      quotaAdmission: {
        getPolicyMetadata: async () => ({
          status: 'ok',
          projectId: 'prj_checkout',
          switchMode: dbEffectiveMode === 'off' ? 'off' : 'enforce',
          policyMode: dbEffectiveMode,
          effectiveMode: dbEffectiveMode,
          policyRevision: dbRevision,
          currentDigestVersion: dbDigestVersion,
        }),
        reserve,
        reserveChecked,
        finishAttempt: vi.fn<QuotaAdmissionPort['finishAttempt']>(),
      },
      publisher: { publish },
    });

    await expect(coordinator.admit(requestInput())).resolves.toEqual({
      status: 'quota_unavailable',
    });
    s3Throw = true;
    dbRevision = 5;
    await expect(coordinator.admit(requestInput())).resolves.toEqual({
      status: 'quota_unavailable',
    });
    s3Throw = false;
    dbDigestVersion = 2;
    await expect(coordinator.admit(requestInput())).resolves.toEqual({
      status: 'key_unavailable',
    });
    dbDigestVersion = 1;
    reserveCheckedDrift = 'quota_unavailable';
    await expect(coordinator.admit(requestInput())).resolves.toEqual({
      status: 'quota_unavailable',
    });
    expect(publish).not.toHaveBeenCalled();

    // Even when metadata reports 'off', coordinator still verifies via reserveChecked before publishing.
    dbEffectiveMode = 'off';
    await expect(coordinator.admit(requestInput())).resolves.toEqual({
      status: 'quota_unavailable',
    });
    expect(publish).not.toHaveBeenCalled();

    reserveCheckedDrift = 'none';
    dbEffectiveMode = 'enforce';
    await expect(coordinator.admit(requestInput())).resolves.toMatchObject({ status: 'accepted' });
    expect(reserveChecked).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expectedEffectiveMode: 'enforce',
        expectedPolicyRevision: 5,
        expectedDigestVersion: 1,
      }),
    );
    expect(reserve).not.toHaveBeenCalled();
  });
});
