import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  LocalArtifactBlobStore,
  gzipBytesWithChecksum,
  immutableBlobKey,
  stagingBlobKey,
} from '@spectro/artifacts';
import { EVENT_VERSION, type SpectroEvent } from '@spectro/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createErrorFingerprint, createSymbolicatedErrorFingerprint } from './fingerprint.js';
import {
  FrozenArtifactMissingError,
  SymbolicationProjectMismatchError,
  SymbolicationService,
  selectCandidateArtifact,
  type EligibleArtifactRecord,
  type SymbolicationDecision,
  type SymbolicationDecisionStore,
} from './symbolication.js';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'spectro-sym-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

// Single-segment VLQ source map:
// gen line 1, col 0 -> src/checkout.ts line 42 (0-based 41), col 4 (0-based 4), submitOrder
// Encode: genCol=0 (A), src=0 (A), origLine=41 (yC), origCol=4 (I), name=0 (A)
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(n: number): string {
  let v = n < 0 ? (-n << 1) + 1 : n << 1;
  let out = '';
  do {
    let d = v & 31;
    v >>>= 5;
    if (v > 0) d |= 32;
    out += B64[d] ?? '';
  } while (v > 0);
  return out;
}

const mapJson = JSON.stringify({
  version: 3,
  file: 'checkout.js',
  sources: ['src/checkout.ts'],
  sourcesContent: ['const SECRET_TOKEN_DO_NOT_LEAK = 123;'],
  names: ['submitOrder'],
  mappings: `${vlq(0)}${vlq(0)}${vlq(41)}${vlq(4)}${vlq(0)}`,
});

function createErrorEvent(
  overrides: {
    id?: string;
    projectId?: string;
    release?: string;
    stack?: SpectroEvent<'error'>['payload']['stack'];
    fingerprint?: string[];
  } = {},
): SpectroEvent<'error'> {
  return {
    id: overrides.id ?? '01994f34-b106-79a3-9865-d835ac0347a9',
    type: 'error',
    name: 'runtime_error',
    version: EVENT_VERSION,
    timestamp: 1_789_368_123_456,
    context: {
      sdk: { name: '@spectro/browser', version: '0.1.0' },
      project: { id: overrides.projectId ?? 'prj_checkout' },
      environment: 'production',
      ...(overrides.release === undefined ? {} : { release: { version: overrides.release } }),
    },
    payload: {
      mechanism: 'runtime',
      name: 'TypeError',
      message: 'Cannot read properties of undefined',
      handled: false,
      ...(overrides.fingerprint === undefined ? {} : { fingerprint: overrides.fingerprint }),
      ...(overrides.stack === undefined ? {} : { stack: overrides.stack }),
    },
  };
}

function createMemoryDecisionStore() {
  const decisions = new Map<string, SymbolicationDecision>();
  const artifacts = new Map<string, EligibleArtifactRecord>();
  const store: SymbolicationDecisionStore = {
    async getDecision(eventId) {
      return decisions.get(eventId);
    },
    async listEligibleArtifacts({ projectId, releaseVersion, artifactPaths, debugIds }) {
      return (
        [...artifacts.values()]
          .filter((item) => {
            if (item.projectId !== projectId) return false;
            if (debugIds.length > 0 && item.debugId !== null && debugIds.includes(item.debugId)) {
              return true;
            }
            return (
              releaseVersion !== undefined &&
              item.releaseVersion === releaseVersion &&
              artifactPaths.includes(item.artifactPath)
            );
          })
          // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lib target predates toSorted.
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      );
    },
    async getArtifactById(projectId, artifactId) {
      const found = artifacts.get(artifactId);
      return found?.projectId === projectId ? found : undefined;
    },
    async freezeDecision(decision) {
      const existing = decisions.get(decision.eventId);
      if (existing !== undefined) return existing;
      decisions.set(decision.eventId, decision);
      return decision;
    },
    async cleanupExpiredDecisions({ olderThanDays }) {
      if (olderThanDays < 7) throw new Error('minimum 7 days');
      return 0;
    },
  };
  return { decisions, artifacts, store };
}

describe('SymbolicationService and fingerprinting', () => {
  it('selects candidates deterministically by debugId first, then release/path, then ascending id', () => {
    const base = {
      projectId: 'prj_checkout',
      releaseVersion: '1.0.0',
      artifactPath: '/assets/app.js',
      blobKey: 'artifacts/prj_checkout/a.map.gz',
      sha256Checksum: 'a'.repeat(64),
    };
    const artB: EligibleArtifactRecord = { ...base, id: 'art_b', debugId: null };
    const artA: EligibleArtifactRecord = { ...base, id: 'art_a', debugId: null };
    const artDebug: EligibleArtifactRecord = { ...base, id: 'art_z', debugId: 'deadbeefdeadbeef' };

    expect(
      selectCandidateArtifact([artB, artA, artDebug], {
        releaseVersion: '1.0.0',
        debugIds: ['DEADBEEFDEADBEEF'],
        orderedFramePaths: ['/assets/app.js'],
      })?.id,
    ).toBe('art_z');

    expect(
      selectCandidateArtifact([artB, artA], {
        releaseVersion: '1.0.0',
        debugIds: [],
        orderedFramePaths: ['/assets/app.js'],
      })?.id,
    ).toBe('art_a');
  });

  it('freezes v2 symbolicated decision, strips sourcesContent, and preserves hint precedence', async () => {
    const root = makeTempDir();
    const blobStore = new LocalArtifactBlobStore({ rootDir: root });
    const { decisions, artifacts, store } = createMemoryDecisionStore();
    const { compressed, sha256Checksum } = gzipBytesWithChecksum(Buffer.from(mapJson, 'utf8'));
    const stgKey = stagingBlobKey('stg_sym_1');
    const immKey = immutableBlobKey('prj_checkout', sha256Checksum);
    await blobStore.putStaging(stgKey, compressed, sha256Checksum);
    await blobStore.promoteToImmutable(stgKey, immKey, sha256Checksum);

    artifacts.set('art_1', {
      id: 'art_1',
      projectId: 'prj_checkout',
      releaseVersion: '1.0.0',
      artifactPath: '/assets/checkout.js',
      debugId: null,
      blobKey: immKey,
      sha256Checksum,
    });

    const service = new SymbolicationService({ store, blobStore });
    const event = createErrorEvent({
      release: '1.0.0',
      stack: [
        {
          filename: 'https://shop.example/assets/checkout.js?v=9',
          function: 't',
          line: 1,
          column: 1, // 1-based -> 0-based col 0
          inApp: true,
        },
      ],
    });

    const outcome = await service.symbolicate(event);
    expect(outcome.fingerprintVersion).toBe(2);
    expect(outcome.symbolication.status).toBe('symbolicated');
    expect(outcome.symbolication.artifactId).toBe('art_1');
    expect(outcome.symbolication.frames).toEqual([
      {
        originalFilename: 'src/checkout.ts',
        originalFunction: 'submitOrder',
        originalLineno: 42,
        originalColno: 5,
        inApp: true,
        mapped: true,
      },
    ]);
    expect(JSON.stringify(outcome)).not.toContain('SECRET_TOKEN_DO_NOT_LEAK');
    expect(outcome.errorFingerprint).not.toBe(createErrorFingerprint(event.payload));
    expect(decisions.get(event.id)?.fingerprintVersion).toBe(2);

    // Explicit client fingerprint hint takes precedence over frame grouping.
    const hinted = createErrorEvent({
      id: '01994f34-b106-79a3-9865-d835ac0347aa',
      release: '1.0.0',
      fingerprint: ['custom-group'],
      stack: event.payload.stack,
    });
    const hintedOutcome = await service.symbolicate(hinted);
    expect(hintedOutcome.errorFingerprint).toBe(
      createSymbolicatedErrorFingerprint(hinted.payload, hintedOutcome.symbolication.frames ?? []),
    );
    expect(hintedOutcome.errorFingerprint).toBe(
      createSymbolicatedErrorFingerprint({ ...hinted.payload, message: 'different message' }, []),
    );

    // Partial mapping falls back to deterministic v1 fingerprint.
    const partialEvent = createErrorEvent({
      id: '01994f34-b106-79a3-9865-d835ac0347ab',
      release: '1.0.0',
      stack: [
        {
          filename: 'https://shop.example/assets/checkout.js',
          function: 't',
          line: 1,
          column: 1,
          inApp: true,
        },
        {
          filename: 'https://shop.example/assets/checkout.js',
          function: 'u',
          line: 99,
          column: 1,
          inApp: true,
        },
      ],
    });
    const partialOutcome = await service.symbolicate(partialEvent);
    expect(partialOutcome.symbolication.status).toBe('partial');
    expect(partialOutcome.fingerprintVersion).toBe(1);
    expect(partialOutcome.errorFingerprint).toBe(createErrorFingerprint(partialEvent.payload));
  });

  it('unconditionally reuses frozen decisions, fails closed on project mismatch, and throws on missing blob', async () => {
    const root = makeTempDir();
    const blobStore = new LocalArtifactBlobStore({ rootDir: root });
    const { decisions, artifacts, store } = createMemoryDecisionStore();
    const listSpy = vi.spyOn(store, 'listEligibleArtifacts');

    const service = new SymbolicationService({ store, blobStore });
    const missingEvent = createErrorEvent({
      release: '1.0.0',
      stack: [{ filename: '/assets/checkout.js', function: 't', line: 1, column: 1, inApp: true }],
    });

    const first = await service.symbolicate(missingEvent);
    expect(first.symbolication.status).toBe('missing_artifact');
    expect(first.fingerprintVersion).toBe(1);
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Upload artifact AFTER decision was frozen -> replay must NOT query release_artifacts again!
    const { compressed, sha256Checksum } = gzipBytesWithChecksum(Buffer.from(mapJson, 'utf8'));
    const stgKey = stagingBlobKey('stg_sym_late');
    const immKey = immutableBlobKey('prj_checkout', sha256Checksum);
    await blobStore.putStaging(stgKey, compressed, sha256Checksum);
    await blobStore.promoteToImmutable(stgKey, immKey, sha256Checksum);
    artifacts.set('art_late', {
      id: 'art_late',
      projectId: 'prj_checkout',
      releaseVersion: '1.0.0',
      artifactPath: '/assets/checkout.js',
      debugId: null,
      blobKey: immKey,
      sha256Checksum,
    });

    const replay = await service.symbolicate(missingEvent);
    expect(replay).toEqual(first);
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Project mismatch fails closed.
    const foreignEvent = createErrorEvent({ id: missingEvent.id, projectId: 'prj_other' });
    await expect(service.symbolicate(foreignEvent)).rejects.toThrow(
      SymbolicationProjectMismatchError,
    );

    // Non-null frozen artifact missing from store throws so worker retries instead of degrading!
    const brokenId = '01994f34-b106-79a3-9865-d835ac0347ff';
    decisions.set(brokenId, {
      eventId: brokenId,
      projectId: 'prj_checkout',
      selectedArtifactId: 'art_deleted',
      symbolicationStatus: 'symbolicated',
      fingerprintVersion: 2,
      errorFingerprint: 'a'.repeat(32),
    });
    await expect(service.symbolicate(createErrorEvent({ id: brokenId }))).rejects.toThrow(
      FrozenArtifactMissingError,
    );
  });

  it('does not apply selected artifact map to frames from unrelated bundles (mixed-bundle stack)', async () => {
    const root = makeTempDir();
    const blobStore = new LocalArtifactBlobStore({ rootDir: root });
    const { decisions, artifacts, store } = createMemoryDecisionStore();
    const { compressed, sha256Checksum } = gzipBytesWithChecksum(Buffer.from(mapJson, 'utf8'));
    const stgKey = stagingBlobKey('stg_mixed_1');
    const immKey = immutableBlobKey('prj_checkout', sha256Checksum);
    await blobStore.putStaging(stgKey, compressed, sha256Checksum);
    await blobStore.promoteToImmutable(stgKey, immKey, sha256Checksum);

    artifacts.set('art_app', {
      id: 'art_app',
      projectId: 'prj_checkout',
      releaseVersion: '1.0.0',
      artifactPath: '/assets/app.js',
      debugId: null,
      blobKey: immKey,
      sha256Checksum,
    });

    const service = new SymbolicationService({ store, blobStore });
    const mixedEvent = createErrorEvent({
      id: '01994f34-b106-79a3-9865-d835ac0347cd',
      release: '1.0.0',
      stack: [
        {
          filename: 'https://shop.example/assets/app.js',
          function: 'a',
          line: 1,
          column: 1,
          inApp: true,
        },
        {
          // Overlapping line/column coordinates in an UNRELATED bundle must stay unmapped.
          filename: 'https://shop.example/assets/vendor.js',
          function: 'v',
          line: 1,
          column: 1,
          inApp: true,
        },
      ],
    });

    const outcome = await service.symbolicate(mixedEvent);
    expect(outcome.symbolication.status).toBe('partial');
    expect(outcome.fingerprintVersion).toBe(1);
    expect(outcome.errorFingerprint).toBe(createErrorFingerprint(mixedEvent.payload));
    expect(outcome.symbolication.frames).toEqual([
      {
        originalFilename: 'src/checkout.ts',
        originalFunction: 'submitOrder',
        originalLineno: 42,
        originalColno: 5,
        inApp: true,
        mapped: true,
      },
      {
        inApp: true,
        mapped: false,
      },
    ]);
    expect(decisions.get(mixedEvent.id)?.symbolicationStatus).toBe('partial');

    // Replay after clearing LRU cache returns identical partial/v1 result.
    service.clearCache();
    expect(await service.symbolicate(mixedEvent)).toEqual(outcome);
  });

  it('freezes not_applicable for stackless errors', async () => {
    const root = makeTempDir();
    const blobStore = new LocalArtifactBlobStore({ rootDir: root });
    const { decisions, store } = createMemoryDecisionStore();
    const service = new SymbolicationService({ store, blobStore });
    const event = createErrorEvent();

    const outcome = await service.symbolicate(event);
    expect(outcome.symbolication.status).toBe('not_applicable');
    expect(outcome.fingerprintVersion).toBe(1);
    expect(decisions.get(event.id)?.selectedArtifactId).toBeNull();
  });
});
