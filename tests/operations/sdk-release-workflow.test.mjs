import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(
  new URL('../../.github/workflows/sdk-release.yml', import.meta.url),
  'utf8',
);
const uncommented = workflow
  .split('\n')
  .filter((line) => !/^\s*#/.test(line))
  .join('\n');
const publishJob = uncommented.slice(uncommented.indexOf('\n  publish:\n'));

test('SDK release publish job uses npm trusted publishing without token placeholders', () => {
  assert.match(publishJob, /id-token:\s*write/);
  assert.match(publishJob, /node-version:\s*24/);
  assert.match(publishJob, /npm publish /);
  assert.doesNotMatch(uncommented, /registry-url:/);
  assert.doesNotMatch(publishJob, /NODE_AUTH_TOKEN:\s*\S/);
  assert.doesNotMatch(uncommented, /_authToken/);
  assert.match(publishJob, /unset NODE_AUTH_TOKEN NPM_TOKEN/);
});
