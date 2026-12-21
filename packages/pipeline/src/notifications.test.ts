import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  NotificationSecretBox,
  OutboundDeliveryError,
  isPublicIpAddress,
  issueEvidencePath,
  resolvePublicAddresses,
  sendOutboundJson,
  signWebhookBody,
  slackNotificationBody,
  parseStoredNotificationChannelSecret,
  thresholdAlertRuleConfigSchema,
  type AlertNotification,
  type OutboundRequest,
} from './index.js';

const publicAddress = { address: '93.184.216.34', family: 4 } as const;
const notification: AlertNotification = {
  deliveryId: 'dlv_test',
  ruleId: 'alr_test',
  ruleRevision: 1,
  ruleType: 'issue_regression',
  projectId: 'prj_test',
  environment: 'production',
  fingerprint: '6f87a1e0c93a4b156f87a1e0c93a4b15',
  sourceEventId: '018f2c8a-6b32-7b35-9f3e-2f0f7a0a1234',
  admittedAt: 1_789_368_124_000,
  releaseVersion: '2.0.0',
  evidencePath: issueEvidencePath({
    projectId: 'prj_test',
    environment: 'production',
    fingerprint: '6f87a1e0c93a4b156f87a1e0c93a4b15',
  }),
};

describe('notification secret encryption', () => {
  it('round-trips authenticated ciphertext and rejects tampering or another channel', () => {
    const box = new NotificationSecretBox('a'.repeat(64));
    const encrypted = box.encrypt('super-secret', 'channel:one');
    expect(encrypted.ciphertext.toString()).not.toContain('super-secret');
    expect(box.decrypt(encrypted, 'channel:one')).toBe('super-secret');
    expect(() => box.decrypt(encrypted, 'channel:two')).toThrow(/decrypt|authenticate|state/i);
    encrypted.ciphertext[0] = (encrypted.ciphertext[0] ?? 0) ^ 1;
    expect(() => box.decrypt(encrypted, 'channel:one')).toThrow(/decrypt|authenticate|state/i);
  });
});

describe('outbound SSRF boundaries', () => {
  it.each([
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '192.0.2.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '2001:db8::1',
    '2002::1',
    '64:ff9b::7f00:1',
  ])('blocks non-public address %s', (address) => {
    expect(isPublicIpAddress(address)).toBe(false);
  });

  it.each(['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888'])(
    'allows public address %s',
    (address) => {
      expect(isPublicIpAddress(address)).toBe(true);
    },
  );

  it('rejects a DNS answer set when any resolved address is private', async () => {
    await expect(
      resolvePublicAddresses('rebind.example', async () => [
        publicAddress,
        { address: '127.0.0.1', family: 4 },
      ]),
    ).rejects.toMatchObject({ code: 'private_address', retryable: false });
  });

  it('signs the exact timestamp and body and pins the request to a validated address', async () => {
    const requests: OutboundRequest[] = [];
    const body = '{"bounded":true}';
    const response = await sendOutboundJson({
      destination: 'https://alerts.example/hook',
      body,
      deliveryId: 'dlv_test',
      signingSecret: 'a-signing-secret',
      timestamp: '1789368124',
      resolver: async () => [publicAddress],
      transport: async (request) => {
        requests.push(request);
        return { status: 204, headers: {} };
      },
    });
    expect(response.status).toBe(204);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.address).toEqual(publicAddress);
    expect(requests[0]?.headers['x-spectro-timestamp']).toBe('1789368124');
    const signature = requests[0]?.headers['x-spectro-signature'];
    expect(signature).toBe(signWebhookBody('a-signing-secret', '1789368124', body));
    const expected = createHmac('sha256', 'a-signing-secret')
      .update(`1789368124.${body}`)
      .digest('hex');
    expect(signature).toBe(`sha256=${expected}`);
    expect(JSON.stringify(requests[0]?.headers)).not.toContain('a-signing-secret');
  });

  it('revalidates every same-origin redirect and blocks a rebound private answer', async () => {
    let lookups = 0;
    let requests = 0;
    const promise = sendOutboundJson({
      destination: 'https://alerts.example/first',
      body: '{}',
      deliveryId: 'dlv_test',
      maxRedirects: 1,
      resolver: async () => {
        lookups += 1;
        return lookups === 1 ? [publicAddress] : [{ address: '10.0.0.8', family: 4 }];
      },
      transport: async () => {
        requests += 1;
        return { status: 302, headers: { location: '/second' } };
      },
    });
    await expect(promise).rejects.toMatchObject({ code: 'private_address' });
    expect(requests).toBe(1);
    expect(lookups).toBe(2);
  });

  it('rejects redirects by default and never forwards a signature to another origin', async () => {
    await expect(
      sendOutboundJson({
        destination: 'https://alerts.example/first',
        body: '{}',
        deliveryId: 'dlv_test',
        resolver: async () => [publicAddress],
        transport: async () => ({ status: 302, headers: { location: '/second' } }),
      }),
    ).rejects.toMatchObject({ code: 'redirect_rejected' });
    await expect(
      sendOutboundJson({
        destination: 'https://alerts.example/first',
        body: '{}',
        deliveryId: 'dlv_test',
        signingSecret: 'do-not-forward',
        maxRedirects: 1,
        resolver: async () => [publicAddress],
        transport: async () => ({
          status: 302,
          headers: { location: 'https://other.example/second' },
        }),
      }),
    ).rejects.toMatchObject({ code: 'redirect_cross_origin' });
  });

  it('enforces one total deadline across DNS and never sends after a late resolver finishes', async () => {
    let transports = 0;
    let finishResolver!: () => void;
    const resolverFinished = new Promise<void>((resolve) => {
      finishResolver = resolve;
    });
    const startedAt = Date.now();
    const pending = sendOutboundJson({
      destination: 'https://alerts.example/hook',
      body: '{}',
      deliveryId: 'dlv_test',
      timeoutMs: 100,
      resolver: async () => {
        await new Promise<void>((resolve) => {
          setTimeout(() => {
            finishResolver();
            resolve();
          }, 150);
        });
        return [publicAddress];
      },
      transport: async () => {
        transports += 1;
        return { status: 204, headers: {} };
      },
    });
    await expect(pending).rejects.toMatchObject({ code: 'timeout', retryable: true });
    expect(Date.now() - startedAt).toBeLessThan(500);
    await resolverFinished;
    expect(transports).toBe(0);
  });

  it('does not reset the total deadline or issue a late transport after a redirect DNS delay', async () => {
    let lookups = 0;
    let transports = 0;
    let finishSecondLookup!: () => void;
    const secondLookupFinished = new Promise<void>((resolve) => {
      finishSecondLookup = resolve;
    });
    const pending = sendOutboundJson({
      destination: 'https://alerts.example/first',
      body: '{}',
      deliveryId: 'dlv_test',
      timeoutMs: 100,
      maxRedirects: 1,
      resolver: async () => {
        lookups += 1;
        if (lookups > 1) {
          await new Promise<void>((resolve) => {
            setTimeout(() => {
              finishSecondLookup();
              resolve();
            }, 150);
          });
        }
        return [publicAddress];
      },
      transport: async () => {
        transports += 1;
        return { status: 302, headers: { location: '/second' } };
      },
    });
    await expect(pending).rejects.toMatchObject({ code: 'timeout', retryable: true });
    await secondLookupFinished;
    expect(transports).toBe(1);
  });

  it('classifies timeout as retryable without exposing destination details', () => {
    const error = new OutboundDeliveryError('timeout', true);
    expect(error.retryable).toBe(true);
    expect(error.message).toBe('timeout');
  });
});

describe('bounded notification contracts', () => {
  it('validates stored typed secrets without rejecting the channel discriminator', () => {
    expect(
      parseStoredNotificationChannelSecret(
        'email',
        JSON.stringify({ type: 'email', to: 'alerts@example.test' }),
      ),
    ).toEqual({ type: 'email', to: 'alerts@example.test' });
    expect(() =>
      parseStoredNotificationChannelSecret(
        'email',
        JSON.stringify({ type: 'webhook', to: 'alerts@example.test' }),
      ),
    ).toThrow('type');
  });

  it('rejects sub-minute, overlapping, unbounded, or malformed threshold rules', () => {
    expect(() =>
      thresholdAlertRuleConfigSchema.parse({
        metric: 'error_count',
        comparison: 'gt',
        threshold: 10,
        windowSeconds: 30,
        minimumSamples: 1,
        cadenceSeconds: 60,
        cooldownSeconds: 300,
      }),
    ).toThrow(/window|input|value/i);
    expect(() =>
      thresholdAlertRuleConfigSchema.parse({
        metric: 'error_count',
        comparison: 'gt',
        threshold: 10,
        windowSeconds: 60,
        minimumSamples: 1,
        cadenceSeconds: 300,
        cooldownSeconds: 300,
      }),
    ).toThrow(/cadence/i);
  });

  it('formats Slack with an authorized evidence deep link and no event payload', () => {
    const body = slackNotificationBody(notification, 'https://console.example');
    expect(body).toContain('/app/issues?');
    expect(body).toContain('2.0.0');
    expect(body).not.toContain('payload_json');
    expect(body).not.toContain('raw event');
  });
});
