import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const runScript = fileURLToPath(
  new URL('../../experiments/cross-store-recovery/run.mjs', import.meta.url),
);
const source = readFileSync(runScript, 'utf8');

test('cross-store recovery rejects Docker endpoint overrides before any Docker call', () => {
  const result = spawnSync(process.execPath, [runScript], {
    encoding: 'utf8',
    env: { ...process.env, PATH: '/nonexistent', DOCKER_HOST: 'sentinel-private-endpoint' },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unset Docker endpoint overrides/);
  assert.doesNotMatch(result.stderr, /sentinel-private-endpoint/);
});

test('cross-store recovery uses fresh internal networks, no published ports, and no image pulls', () => {
  assert.match(source, /'--internal'/);
  assert.match(source, /networkInfo\.Internal/);
  assert.match(source, /Object\.keys\(bindings\)\.length, 0/);
  assert.match(source, /PublishAllPorts, false/);
  assert.doesNotMatch(source, /'--publish'|'-p'/);
  assert.doesNotMatch(source, /docker pull|compose/i);
  assert.doesNotMatch(source, /https?:\/\/(?!\$\{|localhost|127\.0\.0\.1)/);
});

test('cross-store recovery cleans up only labeled self-created resources', () => {
  assert.match(source, /spectro\.run=\$\{runId\}/);
  assert.match(source, /label=spectro\.run=\$\{runId\}/);
  assert.match(source, /removeNames\(/);
  assert.match(source, /finally \{/);
  assert.doesNotMatch(source, /system prune|volume prune|network prune|orbctl|orb stop|pkill/);
  assert.doesNotMatch(source, /docker (stop|rm|volume rm|network rm) \$\(/);
});

test('cross-store recovery driver keeps the offline synthetic boundary', () => {
  const driver = readFileSync(
    new URL('../../experiments/cross-store-recovery/driver.mjs', import.meta.url),
    'utf8',
  );
  const generator = readFileSync(
    new URL('../../experiments/cross-store-recovery/generate-fixtures.mjs', import.meta.url),
    'utf8',
  );
  assert.match(generator, /validateEnvelope/);
  assert.match(generator, /validateEvent/);
  assert.match(generator, /spectro-c3-offline-public-dummy/);
  assert.match(driver, /recovery_closed/);
  assert.match(driver, /broker_digest_conflict/);
  assert.match(driver, /manifest_ch_mismatch/);
  assert.match(driver, /private_address/);
  assert.match(driver, /C3_AVAILABLE_KEY_VERSIONS/);
  assert.match(driver, /key_version_unavailable/);
  assert.match(driver, /broker_key_unavailable/);
  assert.match(driver, /production pre-write skip not implemented/);
  assert.match(driver, /raw ClickHouse retention predicate still returns unexpired rows/);
  assert.match(driver, /alert worker has no quota scope-aware outbound closure/);
  assert.match(driver, /mismatched_cut_old_pg_new_ch_broker/);
  assert.match(driver, /mismatched_cut_old_broker/);
  assert.match(source, /mismatched_cut_old_pg_new_ch_broker/);
  assert.match(source, /mismatched_cut_old_broker/);
  assert.match(source, /trust: \{/);
  assert.doesNotMatch(driver, /spectrohq\.com|roshanca\.com|auth0\.com|hooks\.slack\.com/);
});
