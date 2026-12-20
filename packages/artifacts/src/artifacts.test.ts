import { mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ArtifactValidationError,
  BlobChecksumMismatchError,
  BlobNotFoundError,
  BlobStorageError,
  LocalArtifactBlobStore,
  S3ArtifactBlobStore,
  SourceMapCache,
  artifactPathFromFrameFilename,
  gunzipWithLimit,
  gzipBytesWithChecksum,
  immutableBlobKey,
  mapStackFrame,
  normalizeArtifactPath,
  normalizeDebugId,
  normalizeReleaseVersion,
  parseSourceMapV3,
  sha256Hex,
  stagingBlobKey,
  validateSourceMapV3,
} from './index.js';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'spectro-artifacts-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

// Helper to encode a single VLQ-encoded Source Map v3 mapping fixture cleanly.
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function encodeVlq(value: number): string {
  let vlq = value < 0 ? (-value << 1) + 1 : value << 1;
  let out = '';
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    out += B64[digit] ?? '';
  } while (vlq > 0);
  return out;
}

function encodeMappings(lines: readonly (readonly number[][])[]): string {
  let prevSrc = 0;
  let prevOrigLine = 0;
  let prevOrigCol = 0;
  let prevName = 0;
  return lines
    .map((segments) => {
      let prevGenCol = 0;
      return segments
        .map((seg) => {
          const genCol = seg[0] ?? 0;
          let encoded = encodeVlq(genCol - prevGenCol);
          prevGenCol = genCol;
          if (seg.length >= 4) {
            const src = seg[1] ?? 0;
            const origLine = seg[2] ?? 0;
            const origCol = seg[3] ?? 0;
            encoded += encodeVlq(src - prevSrc);
            encoded += encodeVlq(origLine - prevOrigLine);
            encoded += encodeVlq(origCol - prevOrigCol);
            prevSrc = src;
            prevOrigLine = origLine;
            prevOrigCol = origCol;
          }
          if (seg.length >= 5) {
            const name = seg[4] ?? 0;
            encoded += encodeVlq(name - prevName);
            prevName = name;
          }
          return encoded;
        })
        .join(',');
    })
    .join(';');
}

describe('artifact normalization', () => {
  it('normalizes valid artifact paths, debug IDs, and release versions', () => {
    expect(normalizeArtifactPath('assets/app.js')).toBe('/assets/app.js');
    expect(normalizeArtifactPath('/assets/app.js')).toBe('/assets/app.js');
    expect(normalizeDebugId('550E8400-E29B-41D4-A716-446655440000')).toBe(
      '550e8400-e29b-41d4-a716-446655440000',
    );
    expect(normalizeReleaseVersion('web@1.2.3+abc')).toBe('web@1.2.3+abc');
    expect(artifactPathFromFrameFilename('https://shop.example/assets/app.js?v=1#top')).toBe(
      '/assets/app.js',
    );
  });

  it('rejects traversal, whitespace, query, fragment, backslash, and oversized inputs', () => {
    for (const bad of [
      '',
      ' /assets/app.js',
      '/assets/../secret.js',
      '/assets/./app.js',
      '/assets/app.js?v=1',
      '/assets/app.js#hash',
      '/assets\\app.js',
      'https://app.example/assets/app.js',
      '//assets/app.js',
      `/${'a'.repeat(1_025)}`,
    ]) {
      expect(() => normalizeArtifactPath(bad)).toThrow(ArtifactValidationError);
    }
    expect(() => normalizeDebugId('not-a-hex-id')).toThrow(ArtifactValidationError);
    expect(() => normalizeReleaseVersion(' 1.0.0 ')).toThrow(ArtifactValidationError);
    expect(artifactPathFromFrameFilename('chrome-extension://abc/content.js')).toBeUndefined();
  });
});

describe('gzip streaming bounds', () => {
  it('decompresses valid gzip payloads and aborts gzip bombs immediately', async () => {
    const sample = Buffer.from('{"version":3,"sources":[],"names":[],"mappings":""}', 'utf8');
    const { compressed, sha256Checksum } = gzipBytesWithChecksum(sample);
    expect(sha256Checksum).toBe(sha256Hex(compressed));
    expect((await gunzipWithLimit(compressed, 1024)).toString('utf8')).toBe(
      sample.toString('utf8'),
    );

    const bomb = gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x41));
    expect(bomb.byteLength).toBeLessThan(10_000);
    await expect(gunzipWithLimit(bomb, 64 * 1024)).rejects.toMatchObject({
      code: 'artifact_too_large',
    });
    await expect(gunzipWithLimit(Buffer.from('not-gzip'), 1024)).rejects.toMatchObject({
      code: 'invalid_gzip',
    });
  });
});

describe('Source Map v3 validation, parsing, and LRU cache', () => {
  const sampleMapJson = JSON.stringify({
    version: 3,
    file: 'checkout.min.js',
    debugId: '550E8400-E29B-41D4-A716-446655440000',
    sourceRoot: 'src',
    sources: ['checkout/submit.ts', 'checkout/validate.ts'],
    sourcesContent: ['SECRET_SOURCE_DO_NOT_LEAK', 'MORE_SECRET_SOURCE'],
    names: ['submitOrder', 'assertCart'],
    mappings: encodeMappings([
      [
        [0, 0, 10, 4, 0], // gen line 1, col 0 -> submit.ts line 11, col 4 (1-based 5), submitOrder
        [15, 1, 22, 2, 1], // gen line 1, col 15 -> validate.ts line 23, col 2 (1-based 3), assertCart
      ],
      [
        [4, 0, 14, 8, 0], // gen line 2, col 4 -> submit.ts line 15, col 8 (1-based 9), submitOrder
        [20], // unmapped segment at gen line 2, col 20
      ],
    ]),
  });

  it('validates v3 maps, indexed sections, and rejects malformed or overly complex maps', () => {
    const result = validateSourceMapV3(sampleMapJson);
    expect(result).toEqual({
      debugId: '550e8400-e29b-41d4-a716-446655440000',
      sourceCount: 2,
      mappingTokenCount: 4,
    });

    const indexedJson = JSON.stringify({
      version: 3,
      sections: [
        {
          offset: { line: 1, column: 0 },
          map: {
            version: 3,
            sources: ['a.ts'],
            names: ['fnA'],
            mappings: encodeMappings([[[0, 0, 3, 2, 0]]]),
          },
        },
      ],
    });
    expect(validateSourceMapV3(indexedJson)).toEqual({ sourceCount: 1, mappingTokenCount: 1 });
    const indexed = parseSourceMapV3(indexedJson);
    expect(indexed.originalPositionFor({ line: 2, column: 0 })).toEqual({
      source: 'a.ts',
      line: 4,
      column: 2,
      name: 'fnA',
    });

    expect(() =>
      validateSourceMapV3(JSON.stringify({ version: 2, sources: [], names: [], mappings: '' })),
    ).toThrow(ArtifactValidationError);
    expect(() =>
      validateSourceMapV3(JSON.stringify({ version: 3, sources: [], names: [], mappings: '$$$' })),
    ).toThrow(ArtifactValidationError);
    expect(() => validateSourceMapV3(sampleMapJson, { maxSourceCount: 1 })).toThrow(
      /source-count/i,
    );
    expect(() => validateSourceMapV3(sampleMapJson, { maxMappingTokenCount: 2 })).toThrow(
      /mapping-token/i,
    );

    // Truncated VLQ continuation bit ("g" has continuation bit 0x20 set with no following byte).
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'g' }),
      ),
    ).toThrow(/truncated vlq/i);

    // Invalid VLQ segment field counts (2, 3, and 6 fields).
    for (const badMappings of ['AA', 'AAA', 'AAAAAA']) {
      expect(() =>
        validateSourceMapV3(
          JSON.stringify({ version: 3, sources: ['a.ts'], names: ['n'], mappings: badMappings }),
        ),
      ).toThrow(/field count/i);
    }

    // Out-of-bounds source index and name index.
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'ACAA' }),
      ),
    ).toThrow(/source index/i);
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({ version: 3, sources: ['a.ts'], names: ['onlyOne'], mappings: 'AAAAC' }),
      ),
    ).toThrow(/name index/i);

    // Negative generated column, original line, and original column.
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'D' }),
      ),
    ).toThrow(/generated column/i);
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'AADA' }),
      ),
    ).toThrow(/original line/i);
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({ version: 3, sources: ['a.ts'], names: [], mappings: 'AAAD' }),
      ),
    ).toThrow(/original column/i);

    // Overlapping/out-of-order indexed source map sections.
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({
          version: 3,
          sections: [
            {
              offset: { line: 2, column: 0 },
              map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' },
            },
            {
              offset: { line: 1, column: 0 },
              map: { version: 3, sources: ['b.ts'], names: [], mappings: 'AAAA' },
            },
          ],
        }),
      ),
    ).toThrow(/strictly increasing/i);

    // Increasing starts whose decoded multi-line extent overlaps the next section.
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({
          version: 3,
          sections: [
            {
              offset: { line: 0, column: 0 },
              map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA;AACA;AACA' },
            },
            {
              offset: { line: 1, column: 0 },
              map: { version: 3, sources: ['b.ts'], names: [], mappings: 'AAAA' },
            },
          ],
        }),
      ),
    ).toThrow(/overlap/i);

    // Same-line column overlap (section 1 emits col 10, section 2 starts at col 5).
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({
          version: 3,
          sections: [
            {
              offset: { line: 0, column: 0 },
              map: {
                version: 3,
                sources: ['a.ts'],
                names: [],
                mappings: encodeMappings([[[10, 0, 0, 0]]]),
              },
            },
            {
              offset: { line: 0, column: 5 },
              map: { version: 3, sources: ['b.ts'], names: [], mappings: 'AAAA' },
            },
          ],
        }),
      ),
    ).toThrow(/overlap/i);

    // Non-overlapping same-line section succeeds.
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({
          version: 3,
          sections: [
            {
              offset: { line: 0, column: 0 },
              map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' },
            },
            {
              offset: { line: 0, column: 1 },
              map: { version: 3, sources: ['b.ts'], names: [], mappings: 'AAAA' },
            },
          ],
        }),
      ),
    ).not.toThrow();

    // Huge section.offset.line rejected immediately without sparse-array DoS.
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({
          version: 3,
          sections: [
            {
              offset: { line: 4_294_967_294, column: 0 },
              map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' },
            },
          ],
        }),
      ),
    ).toThrow(/offset/i);

    // Valid sparse offset parses quickly without iterating empty lines.
    const start = performance.now();
    const sparse = parseSourceMapV3(
      JSON.stringify({
        version: 3,
        sections: [
          {
            offset: { line: 500_000, column: 0 },
            map: { version: 3, sources: ['sparse.ts'], names: ['sp'], mappings: 'AAAAA' },
          },
        ],
      }),
    );
    expect(performance.now() - start).toBeLessThan(50);
    expect(sparse.originalPositionFor({ line: 500_001, column: 0 })).toEqual({
      source: 'sparse.ts',
      line: 1,
      column: 0,
      name: 'sp',
    });

    // Oversized symbol name (513 chars), sourceRoot (> 1024 chars), and resolved filename (> 2048 chars).
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({
          version: 3,
          sources: ['a.ts'],
          names: ['x'.repeat(513)],
          mappings: 'AAAAA',
        }),
      ),
    ).toThrow(/symbol name/i);
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({
          version: 3,
          sourceRoot: 'r'.repeat(1_025),
          sources: ['a.ts'],
          names: [],
          mappings: 'AAAA',
        }),
      ),
    ).toThrow(/sourceRoot/i);
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({
          version: 3,
          sourceRoot: `${'d'.repeat(1_023)}/`,
          sources: [`${'s'.repeat(1_024)}.ts`],
          names: [],
          mappings: 'AAAA',
        }),
      ),
    ).toThrow(/resolved source map filename/i);

    // Empty string in names[] is omitted rather than emitting originalFunction: "".
    const emptyNameIndex = parseSourceMapV3(
      JSON.stringify({
        version: 3,
        sources: ['a.ts'],
        names: [''],
        mappings: 'AAAAA',
      }),
    );
    expect(emptyNameIndex.originalPositionFor({ line: 1, column: 0 })).toEqual({
      source: 'a.ts',
      line: 1,
      column: 0,
    });
    expect(
      mapStackFrame(emptyNameIndex, { filename: '/a.js', line: 1, column: 1, inApp: true }),
    ).toEqual({
      originalFilename: 'a.ts',
      originalLineno: 1,
      originalColno: 1,
      inApp: true,
      mapped: true,
    });

    // Trailing semicolon: Section A at (0, 0) with "AAAA;" ends exclusively at (1, 0).
    // Adjacent Section B at (1, 0) is valid and maps line 1 -> a.ts, line 2 -> b.ts.
    const trailingSemiJson = JSON.stringify({
      version: 3,
      sections: [
        {
          offset: { line: 0, column: 0 },
          map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA;' },
        },
        {
          offset: { line: 1, column: 0 },
          map: { version: 3, sources: ['b.ts'], names: [], mappings: 'AAAA' },
        },
      ],
    });
    expect(() => validateSourceMapV3(trailingSemiJson)).not.toThrow();
    const trailingSemi = parseSourceMapV3(trailingSemiJson);
    expect(trailingSemi.originalPositionFor({ line: 1, column: 0 })?.source).toBe('a.ts');
    expect(trailingSemi.originalPositionFor({ line: 2, column: 0 })?.source).toBe('b.ts');

    // Trailing semicolon rejects Section B starting on line 0 at (0, 5).
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({
          version: 3,
          sections: [
            {
              offset: { line: 0, column: 0 },
              map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA;' },
            },
            {
              offset: { line: 0, column: 5 },
              map: { version: 3, sources: ['b.ts'], names: [], mappings: 'AAAA' },
            },
          ],
        }),
      ),
    ).toThrow(/overlap/i);

    // Double trailing semicolon "AAAA;;" ends exclusively at (2, 0): rejects (1, 0), allows (2, 0).
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({
          version: 3,
          sections: [
            {
              offset: { line: 0, column: 0 },
              map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA;;' },
            },
            {
              offset: { line: 1, column: 0 },
              map: { version: 3, sources: ['b.ts'], names: [], mappings: 'AAAA' },
            },
          ],
        }),
      ),
    ).toThrow(/overlap/i);
    expect(() =>
      validateSourceMapV3(
        JSON.stringify({
          version: 3,
          sections: [
            {
              offset: { line: 0, column: 0 },
              map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA;;' },
            },
            {
              offset: { line: 2, column: 0 },
              map: { version: 3, sources: ['b.ts'], names: [], mappings: 'AAAA' },
            },
          ],
        }),
      ),
    ).not.toThrow();

    // Empty subsequent section does NOT bleed mappings from preceding section.
    const emptyNextSection = parseSourceMapV3(
      JSON.stringify({
        version: 3,
        sections: [
          {
            offset: { line: 0, column: 0 },
            map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' },
          },
          {
            offset: { line: 0, column: 5 },
            map: { version: 3, sources: ['b.ts'], names: [], mappings: '' },
          },
        ],
      }),
    );
    expect(emptyNextSection.originalPositionFor({ line: 1, column: 4 })?.source).toBe('a.ts');
    expect(emptyNextSection.originalPositionFor({ line: 1, column: 5 })).toBeNull();
    expect(emptyNextSection.originalPositionFor({ line: 1, column: 6 })).toBeNull();

    // Gapped subsequent section ("IAAA" = relative col +4 -> global col 9) does NOT bleed from Section A.
    const gappedNextSection = parseSourceMapV3(
      JSON.stringify({
        version: 3,
        sections: [
          {
            offset: { line: 0, column: 0 },
            map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' },
          },
          {
            offset: { line: 0, column: 5 },
            map: { version: 3, sources: ['b.ts'], names: [], mappings: 'IAAA' },
          },
        ],
      }),
    );
    expect(gappedNextSection.originalPositionFor({ line: 1, column: 6 })).toBeNull();
    expect(gappedNextSection.originalPositionFor({ line: 1, column: 9 })?.source).toBe('b.ts');

    // Lookups before section[0].offset return null.
    const offsetStartSection = parseSourceMapV3(
      JSON.stringify({
        version: 3,
        sections: [
          {
            offset: { line: 1, column: 5 },
            map: { version: 3, sources: ['late.ts'], names: [], mappings: 'AAAA' },
          },
        ],
      }),
    );
    expect(offsetStartSection.originalPositionFor({ line: 1, column: 0 })).toBeNull();
    expect(offsetStartSection.originalPositionFor({ line: 2, column: 4 })).toBeNull();
    expect(offsetStartSection.originalPositionFor({ line: 2, column: 5 })?.source).toBe('late.ts');
  });

  it('maps Error v1 1-based line/column accurately and never retains sourcesContent', () => {
    const index = parseSourceMapV3(sampleMapJson);
    expect(JSON.stringify(index)).not.toContain('SECRET_SOURCE_DO_NOT_LEAK');

    // Error v1 line 1, column 16 (1-based) -> Source Map v3 line 1, column 15 (0-based)
    expect(
      mapStackFrame(index, {
        filename: 'https://shop.example/assets/checkout.min.js',
        function: 'e',
        line: 1,
        column: 16,
        inApp: true,
      }),
    ).toEqual({
      originalFilename: 'src/checkout/validate.ts',
      originalFunction: 'assertCart',
      originalLineno: 23,
      originalColno: 3,
      inApp: true,
      mapped: true,
    });

    // Unmapped segment at gen line 2, column 21 (0-based 20)
    expect(mapStackFrame(index, { line: 2, column: 21, inApp: false })).toEqual({
      inApp: false,
      mapped: false,
    });
  });

  it('evicts least-recently-used entries under count and byte limits', () => {
    const cache = new SourceMapCache({ maxEntries: 2, maxBytes: 100_000 });
    const index = parseSourceMapV3(sampleMapJson);
    cache.set('prj_1', 'art_1', 'a'.repeat(64), index);
    cache.set('prj_1', 'art_2', 'b'.repeat(64), index);
    // Touch art_1 so art_2 becomes LRU.
    expect(cache.get('prj_1', 'art_1', 'a'.repeat(64))).toBe(index);
    cache.set('prj_1', 'art_3', 'c'.repeat(64), index);
    expect(cache.get('prj_1', 'art_2', 'b'.repeat(64))).toBeUndefined();
    expect(cache.get('prj_1', 'art_1', 'a'.repeat(64))).toBe(index);
    expect(cache.get('prj_1', 'art_3', 'c'.repeat(64))).toBe(index);
  });
});

describe('LocalArtifactBlobStore', () => {
  it('writes staging atomically, promotes idempotently, verifies checksums, and cleans old staging', async () => {
    const root = makeTempDir();
    const store = new LocalArtifactBlobStore({ rootDir: root });
    const payload = gzipSync(Buffer.from('{"version":3,"sources":[],"names":[],"mappings":""}'));
    const checksum = sha256Hex(payload);
    const stgKey = stagingBlobKey('stg_abc123');
    const immKey = immutableBlobKey('prj_checkout', checksum);

    await store.putStaging(stgKey, payload, checksum);
    expect(await store.readStaging(stgKey, checksum)).toEqual(payload);

    await store.promoteToImmutable(stgKey, immKey, checksum);
    expect(await store.readImmutable(immKey, checksum)).toEqual(payload);
    // Idempotent promotion with same checksum succeeds.
    await expect(store.promoteToImmutable(stgKey, immKey, checksum)).resolves.toMatchObject({
      sha256Checksum: checksum,
    });
    // Mismatched checksum fails closed.
    await expect(store.readImmutable(immKey, '0'.repeat(64))).rejects.toThrow(
      BlobChecksumMismatchError,
    );

    // Reject traversal keys.
    await expect(store.readStaging('../secret')).rejects.toThrow(ArtifactValidationError);

    // Reject symlink escaping root.
    const outsideDir = makeTempDir();
    const outsideFile = join(outsideDir, 'escape.map.gz');
    writeFileSync(outsideFile, payload);
    symlinkSync(outsideFile, join(root, 'staging', 'stg_evil.map.gz'));
    await expect(store.readStaging('staging/stg_evil.map.gz', checksum)).rejects.toThrow(
      ArtifactValidationError,
    );

    // Cleanup only removes regular files older than threshold (skips symlinks and fresh files).
    const oldFile = join(root, 'staging', 'stg_abc123.map.gz');
    const oldDate = new Date(Date.now() - 2 * 60 * 60 * 1_000);
    utimesSync(oldFile, oldDate, oldDate);
    await store.putStaging(stagingBlobKey('stg_fresh'), payload, checksum);
    expect(
      await store.cleanupAbandonedStaging({ olderThanMs: 60 * 60 * 1_000, maxDelete: 10 }),
    ).toBe(1);
    await expect(store.readStaging(stgKey, checksum)).rejects.toThrow(BlobNotFoundError);
    expect(await store.readStaging(stagingBlobKey('stg_fresh'), checksum)).toEqual(payload);
  });
});

describe('S3ArtifactBlobStore', () => {
  it('signs requests with AWS SigV4, verifies checksums, and wraps timeouts/errors', async () => {
    const objects = new Map<string, Buffer>();
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toMatch(
        /^AWS4-HMAC-SHA256 Credential=ak\/.*\/s3\/aws4_request/,
      );
      const method = init?.method ?? 'GET';
      if (method === 'PUT') {
        objects.set(url, Buffer.from(init?.body as Uint8Array));
        return new Response(null, { status: 200 });
      }
      if (method === 'GET') {
        const value = objects.get(url);
        if (value === undefined) return new Response(null, { status: 404 });
        return new Response(new Uint8Array(value), { status: 200 });
      }
      if (method === 'DELETE') {
        objects.delete(url);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 405 });
    });

    const store = new S3ArtifactBlobStore({
      endpoint: 'https://s3.example.test',
      bucket: 'spectro-maps',
      region: 'us-east-1',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      fetchImpl: fetchMock,
    });
    const payload = gzipSync(Buffer.from('{"version":3,"sources":[],"names":[],"mappings":""}'));
    const checksum = sha256Hex(payload);
    const stgKey = stagingBlobKey('stg_s3_01');
    const immKey = immutableBlobKey('prj_checkout', checksum);

    await store.putStaging(stgKey, payload, checksum);
    await store.promoteToImmutable(stgKey, immKey, checksum);
    expect(await store.readImmutable(immKey, checksum)).toEqual(payload);
    await expect(store.readImmutable(immKey, 'f'.repeat(64))).rejects.toThrow(
      BlobChecksumMismatchError,
    );
    await store.deleteStaging(stgKey);
    await expect(store.readStaging(stgKey)).rejects.toThrow(BlobNotFoundError);

    const failingStore = new S3ArtifactBlobStore({
      endpoint: 'https://s3.example.test',
      bucket: 'spectro-maps',
      region: 'us-east-1',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      fetchImpl: async () => {
        throw new Error('network timeout');
      },
    });
    await expect(failingStore.readImmutable(immKey, checksum)).rejects.toThrow(BlobStorageError);
  });
});
