import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const root = resolve(packageRoot, '../..');
const output = resolve(root, process.env.SPECTRO_MCP_PACK_DIR ?? '.local/mcp-package');
mkdirSync(output, { recursive: true });

execFileSync('pnpm', ['--filter', '@spectro/mcp', 'build'], { cwd: root, stdio: 'inherit' });

function pack(directory, name, version) {
  execFileSync('pnpm', ['--dir', directory, 'pack', '--pack-destination', output], {
    cwd: root,
    stdio: 'pipe',
  });
  return join(output, `spectro-${name}-${version}.tgz`);
}

const mcpManifestSource = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
const protocolDirectory = join(root, 'packages/protocol');
const protocolManifestSource = JSON.parse(
  readFileSync(join(protocolDirectory, 'package.json'), 'utf8'),
);
const mcpArchive = pack(packageRoot, 'mcp', mcpManifestSource.version);
const protocolArchive = pack(protocolDirectory, 'protocol', protocolManifestSource.version);

const files = execFileSync('tar', ['-tzf', mcpArchive], { encoding: 'utf8' }).trim().split('\n');
assert.ok(files.includes('package/package.json'));
assert.ok(files.includes('package/LICENSE'));
assert.ok(files.includes('package/README.md'));
assert.ok(files.includes('package/dist/src/cli.js'));
assert.ok(files.includes('package/dist/src/index.js'));
assert.ok(files.includes('package/schemas/v1/README.md'));
const schemaFiles = files.filter((file) =>
  /^package\/dist\/schemas\/v1\/.*\.schema\.json$/u.test(file),
);
assert.equal(schemaFiles.length, 14, 'expected all 14 v1 schemas in the tarball');
assert.ok(files.includes('package/dist/schemas/v1/fixtures.json'));
assert.ok(
  files.every((file) =>
    /^package\/(dist\/|schemas\/v1\/README\.md$|package\.json$|LICENSE$|README\.md$)/u.test(file),
  ),
);
assert.ok(files.every((file) => !/\.test\.|\.tsbuildinfo|(^|\/)\._|(^|\/)\.env/u.test(file)));

const manifest = JSON.parse(
  execFileSync('tar', ['-xOf', mcpArchive, 'package/package.json'], { encoding: 'utf8' }),
);
assert.equal(manifest.name, '@spectro/mcp');
assert.equal(manifest.private, undefined);
assert.match(manifest.version, /^\d+\.\d+\.\d+-alpha\.\d+$/u);
assert.equal(manifest.version, protocolManifestSource.version);
assert.equal(manifest.license, 'MIT');
assert.deepEqual(manifest.publishConfig, {
  access: 'public',
  registry: 'https://registry.npmjs.org/',
  tag: 'alpha',
});
assert.equal(manifest.dependencies['@spectro/protocol'], manifest.version);
assert.doesNotMatch(JSON.stringify(manifest), /(?:workspace|catalog):/u);
assert.equal(manifest.bin['spectro-mcp'], './dist/src/cli.js');
assert.equal(manifest.exports['.'].import, './dist/src/index.js');
assert.equal(manifest.exports['.'].types, './dist/src/index.d.ts');
assert.equal(manifest.exports['./schemas/*'], './dist/schemas/*');
for (const target of [
  manifest.bin['spectro-mcp'],
  manifest.exports['.'].import,
  manifest.exports['.'].types,
]) {
  assert.ok(files.includes(`package/${target.replace(/^\.\//u, '')}`), `missing ${target}`);
}

const consumer = mkdtempSync(join(tmpdir(), 'spectro-mcp-consumer-'));
try {
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  execFileSync(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--registry=https://registry.npmjs.org',
      protocolArchive,
      mcpArchive,
    ],
    { cwd: consumer, stdio: 'pipe', timeout: 120_000 },
  );
  writeFileSync(
    join(consumer, 'smoke.mjs'),
    `
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import {
  CONTRACT_VERSION,
  MAX_OUTPUT_BYTES,
  TOKENIZER_ID,
  TOOL_NAMES,
  mcpSchemas,
  selfContainedInputSchema,
  validateToolInput,
} from '@spectro/mcp';
import common from '@spectro/mcp/schemas/v1/common.schema.json' with { type: 'json' };

assert.equal(CONTRACT_VERSION, 'spectro-mcp/v1');
assert.equal(TOKENIZER_ID, 'spectro-mcp-tokens/v2');
assert.equal(MAX_OUTPUT_BYTES, 32768);
assert.equal(common.$id, 'https://spectro.dev/schemas/mcp/v1/common.schema.json');
assert.deepEqual(TOOL_NAMES, [
  'list_issues',
  'get_issue_evidence',
  'get_session_timeline',
  'get_release_health',
  'list_performance_groups',
  'list_network_groups',
]);
assert.equal(Object.keys(mcpSchemas.inputs).length, 6);
assert.equal(Object.keys(mcpSchemas.outputs).length, 6);
for (const tool of TOOL_NAMES) {
  const schema = selfContainedInputSchema(tool);
  const text = JSON.stringify(schema);
  assert.ok(!text.includes('https://spectro.dev/schemas/mcp/v1/'));
  assert.ok(!text.includes('common.schema.json'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const validate = ajv.compile(schema);
  const minimal = {
    projectId: 'prj_smoke',
    environment: 'test',
    from: 1,
    to: 2,
    ...(tool === 'get_issue_evidence' ? { fingerprint: 'a'.repeat(32) } : {}),
    ...(tool === 'get_session_timeline' ? { sessionId: 'ses_smoke' } : {}),
    ...(tool === 'get_release_health' ? { releases: ['1.0.0'] } : {}),
  };
  assert.equal(validate(minimal), true);
  assert.equal(validate({ ...minimal, token: 'spk_sentinel' }), false);
  assert.equal(validateToolInput(tool, minimal).length, 0);
  assert.equal(validateToolInput(tool, { ...minimal, token: 'spk_sentinel' }).length > 0, true);
}

const bin = join(process.cwd(), 'node_modules/.bin/spectro-mcp');
const help = execFileSync(bin, ['--help'], { encoding: 'utf8' });
assert.ok(help.includes('spectro-mcp'));
assert.ok(help.includes('SPECTRO_API_TOKEN'));
assert.ok(!help.includes('--token'));

let missing;
try {
  execFileSync(bin, [
    'list-issues', '--project-id', 'prj_smoke', '--environment', 'test', '--from', '1', '--to', '2',
  ], { env: { PATH: process.env.PATH ?? '', SPECTRO_API_ORIGIN: 'https://api.spectro.test' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
} catch (error) {
  missing = error;
}
assert.ok(missing, 'missing token must fail');
assert.equal(missing.status, 3);
assert.equal(missing.stdout, '');
const missingDoc = JSON.parse(String(missing.stderr));
assert.equal(missingDoc.error.code, 'missing_token');

const child = spawn(
  process.execPath,
  [join(process.cwd(), 'node_modules/@spectro/mcp/dist/src/cli.js'), 'serve'],
  { env: { PATH: process.env.PATH ?? '', SPECTRO_API_ORIGIN: 'https://api.spectro.test' }, stdio: 'pipe' },
);
let stdout = '';
let stderr = '';
child.stdout.setEncoding('utf8');
child.stderr.setEncoding('utf8');
child.stdout.on('data', (chunk) => { stdout += chunk; });
child.stderr.on('data', (chunk) => { stderr += chunk; });
child.stdin.write(JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } },
}) + '\\n');
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\\n');
child.stdin.write(JSON.stringify({
  jsonrpc: '2.0', id: 3, method: 'tools/call',
  params: { name: 'list_issues', arguments: { projectId: 'prj_smoke', environment: 'test', from: 1, to: 2 } },
}) + '\\n');
child.stdin.end();
const exitCode = await new Promise((resolve) => child.once('close', resolve));
assert.equal(exitCode, 0);
assert.equal(stderr, '');
const lines = stdout.trim().split('\\n');
assert.equal(lines.length, 3);
const [init, list, call] = lines.map((line) => JSON.parse(line));
assert.equal(init.result.protocolVersion, '2025-06-18');
assert.equal(list.result.tools.length, 6);
assert.equal(call.result.isError, true);
const callError = JSON.parse(call.result.content[0].text);
assert.equal(callError.error.code, 'missing_token');
assert.ok(!stdout.includes('spk_'));
console.log('Independent tarball consumer CLI/stdio/schema smoke passed');
`,
  );
  execFileSync(process.execPath, [join(consumer, 'smoke.mjs')], {
    cwd: consumer,
    stdio: 'inherit',
  });
  console.log(`Verified MIT alpha MCP tarball: ${mcpArchive}`);
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
