import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

function verifyLanding(rootFile) {
  // Exercise the real acceptance path with local documents and no network access.
  const harness = `
    ssh() {
      case "$*" in
        *CONSOLE_HOST*) echo console.test ;;
        *INGEST_HOST*) echo ingest.test ;;
        *) return 1 ;;
      esac
    }
    curl() {
      for url in "$@"; do :; done
      case "$url" in
        https://console.test/health|https://ingest.test/health) echo 200 ;;
        https://console.test/v1/auth/session) echo 401 ;;
        https://console.test/) cat "$ROOT_FILE" ;;
        https://console.test/app/) cat apps/web/app/index.html ;;
        *) return 1 ;;
      esac
    }
    source scripts/deploy-staging.sh --verify-only
  `;
  return spawnSync('bash', ['-c', harness], {
    cwd: new URL('../../', import.meta.url),
    env: { ...process.env, ROOT_FILE: rootFile },
    encoding: 'utf8',
  });
}

test('staging accepts the public landing document at the root', () => {
  const result = verifyLanding('apps/web/index.html');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Acceptance passed/);
});

test('staging rejects the console served at both the root and /app/', () => {
  const result = verifyLanding('apps/web/app/index.html');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /root did not serve the landing document/);
});
