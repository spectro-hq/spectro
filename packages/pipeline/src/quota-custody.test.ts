import { describe, expect, it } from 'vitest';

import {
  LocalTestQuotaCustody,
  QUOTA_CUSTODY_TARGETS,
  QuotaCustodyUnavailableError,
  REQUIRED_MANAGED_QUOTA_CUSTODY_TARGET,
  createManagedQuotaCustody,
  quotaScopeKey,
} from './quota-custody.js';

const KEY_V1 = Buffer.from('quota-local-test-key-version-1-0123456789');
const KEY_V2 = Buffer.from('quota-local-test-key-version-2-9876543210');
const SCOPE = { projectId: 'prj_alpha', environment: 'production' };

describe('quota custody contracts', () => {
  it('encodes AWS KMS plus Object Lock S3 as the required managed target', () => {
    expect(REQUIRED_MANAGED_QUOTA_CUSTODY_TARGET).toEqual({
      target: QUOTA_CUSTODY_TARGETS.managed,
      digestKeys: 'aws-kms',
      policyFloorAndCheckpoints: 's3-object-lock',
      digestAlgorithm: 'hmac-sha256',
    });
    expect(() => createManagedQuotaCustody()).toThrow(QuotaCustodyUnavailableError);
    expect(() => createManagedQuotaCustody()).toThrow(/AWS KMS \+ Object Lock S3/u);
  });

  it('signs and verifies with versioned keys and retains old verification after rotation', async () => {
    const custody = LocalTestQuotaCustody.create({
      currentVersion: 1,
      keys: new Map([[1, KEY_V1]]),
    });
    const bytes = new TextEncoder().encode('quota-digest-input');
    const digestV1 = await custody.computeMac(1, bytes);

    expect(custody.target).toBe('local-test');
    expect(await custody.currentVersion()).toBe(1);
    expect(await custody.availableVersions()).toEqual([1]);
    expect(digestV1).toMatch(/^[0-9a-f]{64}$/u);
    await expect(custody.verifyMac(1, bytes, digestV1)).resolves.toBe(true);
    await expect(custody.verifyMac(1, bytes, 'not-a-digest')).resolves.toBe(false);
    expect(() => custody.rotateKey(1)).toThrow(/already exists/u);

    custody.rotateKey(2, KEY_V2);
    expect(await custody.currentVersion()).toBe(2);
    expect(await custody.availableVersions()).toEqual([1, 2]);
    const digestV2 = await custody.computeMac(2, bytes);
    expect(digestV2).not.toBe(digestV1);
    await expect(custody.verifyMac(1, bytes, digestV1)).resolves.toBe(true);
    await expect(custody.verifyMac(2, bytes, digestV1)).resolves.toBe(false);
    await expect(custody.verifyMac(2, bytes, digestV2)).resolves.toBe(true);
    await expect(custody.computeMac(3, bytes)).rejects.toThrow(QuotaCustodyUnavailableError);
  });

  it('fails closed on missing versions without exposing key material', async () => {
    const custody = LocalTestQuotaCustody.create({
      currentVersion: 1,
      keys: new Map([[1, KEY_V1]]),
    });
    const bytes = new TextEncoder().encode('quota-digest-input');
    for (const version of [0, 2, 99]) {
      // oxlint-disable-next-line no-await-in-loop -- verify each invalid/missing version separately.
      await expect(custody.computeMac(version, bytes)).rejects.toSatisfy((error: unknown) => {
        return (
          error instanceof QuotaCustodyUnavailableError &&
          !error.message.includes(KEY_V1.toString('utf8')) &&
          /unavailable|invalid/u.test(error.message)
        );
      });
    }
    expect(() =>
      LocalTestQuotaCustody.create({
        currentVersion: 1,
        keys: new Map([[1, Buffer.from('too-short')]]),
      }),
    ).toThrow(/32 and 1024 bytes/u);
  });

  it('keeps an independent monotonic policy revision floor and checkpoint digest', async () => {
    const custody = LocalTestQuotaCustody.create({
      currentVersion: 1,
      keys: new Map([[1, KEY_V1]]),
    });
    expect(await custody.readMinimumTrustedPolicyRevision(SCOPE)).toBe(0);
    expect(await custody.readCheckpointDigest(SCOPE)).toBeUndefined();

    custody.recordMinimumTrustedPolicyRevision(SCOPE, 4);
    custody.recordCheckpointDigest(SCOPE, 'a'.repeat(64));
    expect(await custody.readMinimumTrustedPolicyRevision(SCOPE)).toBe(4);
    expect(await custody.readCheckpointDigest(SCOPE)).toBe('a'.repeat(64));
    expect(quotaScopeKey(SCOPE)).not.toBe(
      quotaScopeKey({ projectId: 'prj_alpha', environment: 'staging' }),
    );

    expect(() => custody.recordMinimumTrustedPolicyRevision(SCOPE, 3)).toThrow(
      /cannot be lowered/u,
    );
    expect(() => custody.recordCheckpointDigest(SCOPE, 'invalid')).toThrow(/invalid/u);
  });
});
