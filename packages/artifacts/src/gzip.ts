import { createHash } from 'node:crypto';
import { createGunzip, gzipSync } from 'node:zlib';

import { ArtifactValidationError } from './limits.js';

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function gzipBytesWithChecksum(data: Uint8Array): {
  readonly compressed: Buffer;
  readonly sha256Checksum: string;
} {
  const compressed = gzipSync(data);
  return { compressed, sha256Checksum: sha256Hex(compressed) };
}

/**
 * Decompresses gzip bytes with a hard streaming byte ceiling so zip/gzip bombs
 * abort immediately without buffering unbounded output in memory.
 */
export async function gunzipWithLimit(
  compressed: Uint8Array,
  maxUncompressedBytes: number,
): Promise<Buffer> {
  if (!Number.isInteger(maxUncompressedBytes) || maxUncompressedBytes < 1) {
    throw new ArtifactValidationError('invalid_limit', 'Decompression limit must be positive.');
  }

  return new Promise<Buffer>((resolve, reject) => {
    const gunzip = createGunzip();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      reject(error);
    };

    gunzip.on('data', (chunk: Buffer) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxUncompressedBytes) {
        fail(
          new ArtifactValidationError(
            'artifact_too_large',
            `Decompressed source map exceeds the ${maxUncompressedBytes}-byte limit.`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    gunzip.on('error', () => {
      fail(new ArtifactValidationError('invalid_gzip', 'Artifact payload is not valid gzip data.'));
    });

    gunzip.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, totalBytes));
    });

    gunzip.end(compressed);
  });
}
