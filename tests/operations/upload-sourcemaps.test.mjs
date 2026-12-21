import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { normalizeArtifactPath, runUploadCli } from '../../scripts/upload-sourcemaps.mjs';

const WRITE_TOKEN = 'spk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const validMap = JSON.stringify({
  version: 3,
  file: 'app.js',
  debugId: '550e8400-e29b-41d4-a716-446655440000',
  sources: ['src/app.ts'],
  sourcesContent: ['const SECRET_SOURCE = "never-print";'],
  names: ['boom'],
  mappings: 'AAAA',
});

function captureStreams(run) {
  const out = [];
  const err = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk) => {
    out.push(String(chunk));
    return true;
  };
  process.stderr.write = (chunk) => {
    err.push(String(chunk));
    return true;
  };
  return Promise.resolve()
    .then(run)
    .then((result) => ({ result, stdout: out.join(''), stderr: err.join('') }))
    .finally(() => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    });
}

test('normalizeArtifactPath strips .map and rejects traversal', () => {
  assert.equal(normalizeArtifactPath('/assets', 'app.js.map'), '/assets/app.js');
  assert.equal(normalizeArtifactPath('/', 'chunks/main.js.map'), '/chunks/main.js');
  assert.throws(() => normalizeArtifactPath('/assets', '../secret.js.map'));
});

test('upload-sourcemaps CLI executes two-phase upload and never prints token or map source', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spectro-cli-test-'));
  try {
    writeFileSync(join(dir, 'app.js.map'), validMap);
    const calls = [];
    const { result, stdout, stderr } = await captureStreams(() =>
      runUploadCli(
        [
          '--api-url',
          'https://api.example.test',
          '--project',
          'prj_checkout',
          '--environment',
          'production',
          '--release',
          '1.2.3',
          '--dir',
          dir,
          '--url-prefix',
          '/assets',
        ],
        { SPECTRO_API_TOKEN: WRITE_TOKEN },
        async (input, init) => {
          const url = String(input);
          calls.push(url);
          const headers = new Headers(init?.headers);
          assert.equal(headers.get('authorization'), `Bearer ${WRITE_TOKEN}`);
          if (url.endsWith('/artifacts/stage?environment=production')) {
            assert.equal(headers.get('x-spectro-artifact-path'), '/assets/app.js');
            assert.equal(headers.get('x-spectro-debug-id'), '550e8400-e29b-41d4-a716-446655440000');
            return new Response(JSON.stringify({ stagingId: 'stg_cli_1' }), { status: 201 });
          }
          assert.equal(headers.get('content-type'), 'application/json');
          return new Response(
            JSON.stringify({ artifact: { id: 'art_cli_1', status: 'eligible' } }),
            { status: 201 },
          );
        },
      ),
    );
    assert.equal(result, 0);
    assert.equal(calls.length, 2);
    assert.match(calls[0], /\/releases\/1\.2\.3\/artifacts\/stage\?environment=production$/);
    assert.match(calls[1], /\/releases\/1\.2\.3\/artifacts\/stg_cli_1\/finalize$/);
    assert.doesNotMatch(stdout + stderr, new RegExp(WRITE_TOKEN));
    assert.doesNotMatch(stdout + stderr, /SECRET_SOURCE/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('upload-sourcemaps CLI fails closed on missing token or invalid map', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spectro-cli-fail-'));
  try {
    writeFileSync(join(dir, 'bad.js.map'), JSON.stringify({ version: 2 }));
    const missingToken = await captureStreams(() =>
      runUploadCli(
        [
          '--api-url',
          'https://api.example.test',
          '--project',
          'prj_checkout',
          '--environment',
          'production',
          '--release',
          '1.2.3',
          '--dir',
          dir,
        ],
        {},
      ),
    );
    assert.equal(missingToken.result, 2);
    assert.match(missingToken.stderr, /missing_token/);

    const badMap = await captureStreams(() =>
      runUploadCli(
        [
          '--api-url',
          'https://api.example.test',
          '--project',
          'prj_checkout',
          '--environment',
          'production',
          '--release',
          '1.2.3',
          '--dir',
          dir,
          '--dry-run',
        ],
        {},
      ),
    );
    assert.equal(badMap.result, 1);
    assert.match(badMap.stderr, /invalid_source_map/);

    const missingFile = await captureStreams(() =>
      runUploadCli(
        [
          '--api-url',
          'https://api.example.test',
          '--project',
          'prj_checkout',
          '--environment',
          'production',
          '--release',
          '1.2.3',
          '--dry-run',
          join(dir, 'does-not-exist.js.map'),
        ],
        {},
      ),
    );
    assert.equal(missingFile.result, 1);
    assert.match(missingFile.stderr, /file_error/);

    const emptyDir = mkdtempSync(join(tmpdir(), 'spectro-cli-empty-'));
    try {
      const noFiles = await captureStreams(() =>
        runUploadCli(
          [
            '--api-url',
            'https://api.example.test',
            '--project',
            'prj_checkout',
            '--environment',
            'production',
            '--release',
            '1.2.3',
            '--dir',
            emptyDir,
            '--dry-run',
          ],
          {},
        ),
      );
      assert.equal(noFiles.result, 1);
      assert.match(noFiles.stderr, /no_files/);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
