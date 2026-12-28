import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const hash = (path) => createHash('sha256').update(read(path)).digest('hex');
const migration = read('apps/api/migrations/017_self_serve_onboarding.sql').replaceAll(
  /--.*$/gmu,
  '',
);

test('PR 9 preserves the approved migration inputs and static landing fallback', () => {
  const inputs = {
    '012_quota_admission.sql': '8c7251bc609ab7fc3098b8c39cd3548ea492243edd2deb458302bae01b09838e',
    '013_quota_fenced_publish.sql':
      '7a7d3c5ff5ff65f5e5d88811e4f131d0b401cacf86d97f1c1db6beeb2260ad5d',
    '014_quota_usage_read.sql': '8240666a4873e1588aa23c85797e1078a0db377f6945cd142366ac05fb114e09',
    '015_quota_policy_metadata.sql':
      '1837ad4daaee8580aa5a556b1e2f25fb95d41a9c2f129e9d88391b93378a3ab9',
    '016_retention_logical_expiry.sql':
      'ef18ffdf19bbd5b2bbe4c98e050914946d3a947885884f772acb9554c1a90abf',
  };
  for (const [file, expected] of Object.entries(inputs))
    assert.equal(hash('apps/api/migrations/' + file), expected, file);
  assert.equal(
    hash('apps/web/index.html'),
    '979484d7d56fca48e9ae1bbf67bc56208ed574795ef037e60440e03ab44b400b',
  );
});

test('PR 9 only replaces the three existing checks and reads the singleton through a restricted function', () => {
  assert.deepEqual(migration.match(/DROP CONSTRAINT \w+/gu), [
    'DROP CONSTRAINT oidc_login_attempts_return_path_check',
    'DROP CONSTRAINT workspace_audit_log_action_check',
    'DROP CONSTRAINT workspace_audit_log_resource_id_check',
  ]);
  const withoutChecks = migration.replaceAll(
    /DROP CONSTRAINT (?:oidc_login_attempts_return_path_check|workspace_audit_log_(?:action|resource_id)_check),/gu,
    '',
  );
  assert.doesNotMatch(withoutChecks, /\b(?:DELETE|TRUNCATE|DROP|INSERT|UPDATE|MERGE)\b/iu);
  assert.equal(migration.match(/quota\.service_switches/giu)?.length, 1);
  assert.match(migration, /SELECT self_serve_mode FROM quota\.service_switches WHERE singleton/u);
  assert.match(
    migration,
    /SET ROLE spectro_quota_owner;\s+CREATE FUNCTION quota\.get_self_serve_mode\(\)\s+RETURNS text\s+LANGUAGE plpgsql\s+STABLE\s+SECURITY DEFINER\s+SET search_path = pg_catalog/u,
  );
  assert.match(migration, /REVOKE ALL ON FUNCTION quota\.get_self_serve_mode\(\) FROM PUBLIC;/u);
  assert.deepEqual(migration.match(/\bGRANT\b[^;]+;/giu), [
    'GRANT USAGE ON SCHEMA quota TO spectro_quota_reader;',
    'GRANT EXECUTE ON FUNCTION quota.get_self_serve_mode() TO spectro_quota_reader;',
  ]);
  const prior = read('apps/api/migrations/011_proactive_alerting_and_notifications.sql');
  for (const action of prior
    .slice(prior.indexOf('ALTER TABLE workspace_audit_log'))
    .match(/'[a-z_]+\.[a-z_]+'/gu) ?? [])
    assert.ok(migration.includes(action), action);
  assert.match(migration, /org\|prj\|key\|inv\|usr\|tok\|art\|nch\|alr\|onb/u);
});

test('PR 9 stays off by default in code and staging and exposes no commercial CTA', () => {
  const api = read('apps/api/src/self-serve.ts');
  assert.match(api, /function resolveSelfServeConfig/u);
  assert.match(api, /mode === undefined \|\| mode === 'off'\) return \{ mode: 'off'/u);
  assert.doesNotMatch(read('infra/staging/compose.yaml'), /SPECTRO_SELF_SERVE_MODE/u);
  const view = read('apps/web/src/self-serve-onboarding.tsx');
  assert.match(view, /from '@tanstack\/react-query'/u);
  assert.match(view, /useMutation\(/u);
  assert.match(view, /useQuery\(/u);
  assert.doesNotMatch(view, /billing|checkout|pricing|subscription|payment|invoice|upgrade/iu);
});
