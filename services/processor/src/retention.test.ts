import {
  CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE,
  NotificationDeliveryGateway,
  NotificationSecretBox,
  RetentionPolicyError,
  type ActiveRetentionState,
  type InactiveRetentionState,
  type RetentionPolicyPort,
} from '@spectro/pipeline';
import type { Sql } from 'postgres';
import { describe, expect, it, vi } from 'vitest';

import { AlertDeliveryWorker, type AlertMetricsClient } from './alert-worker.js';
import {
  PostgresProcessorRetentionPolicyRepository,
  verifyProcessorRetentionPrivileges,
} from './retention.js';

const CUTOVER = 1_790_000_000_000;
const INTERVAL = 30 * 24 * 60 * 60 * 1_000;

const activeState: ActiveRetentionState = {
  mode: 'logical',
  switchMode: 'logical',
  stateMode: 'logical',
  policyRevision: 2,
  retentionIntervalMs: INTERVAL,
  legacyCutoverMs: CUTOVER,
  recoveryFloorMs: CUTOVER + 100_000,
  updatedAtMs: CUTOVER,
};

const offState: InactiveRetentionState = {
  mode: 'off',
  switchMode: 'off',
  stateMode: 'off',
  policyRevision: 1,
  retentionIntervalMs: null,
  legacyCutoverMs: null,
  recoveryFloorMs: 0,
  updatedAtMs: CUTOVER,
};

function makeRule(metric: 'error_count' | 'http_5xx_failure_rate' | 'web_vital_poor_ratio') {
  return {
    id: `rule_${metric}`,
    organization_id: 'org_test',
    project_id: 'prj_test',
    environment: 'production',
    revision: 1,
    config_json: {
      metric,
      ...(metric === 'web_vital_poor_ratio' ? { webVital: 'lcp' } : {}),
      comparison: 'gt',
      threshold: 0.5,
      minimumSamples: 1,
      windowSeconds: 300,
      cadenceSeconds: 60,
      cooldownSeconds: 300,
    },
    cooldown_last_triggered_at: null,
    last_evaluated_window_end: null,
  };
}

function makeFakeAlertSql(rules: readonly ReturnType<typeof makeRule>[]) {
  const updates: string[] = [];
  const fn = async (strings: TemplateStringsArray) => {
    const query = strings.join(' ');
    if (query.includes('FROM alert_rules AS rule')) {
      return rules;
    }
    if (query.includes('UPDATE alert_rules SET updated_at = now()')) {
      updates.push('rotate');
      return [];
    }
    if (query.includes('UPDATE alert_rules SET last_evaluated_window_end')) {
      updates.push('advance_watermark');
      return [];
    }
    if (query.includes('FOR UPDATE')) {
      return rules.slice(0, 1);
    }
    return [];
  };
  const sql = Object.assign(fn, {
    begin: async (cb: (tx: Sql) => Promise<unknown>) => cb(sql as unknown as Sql),
    json: (v: unknown) => v,
  }) as unknown as Sql;
  return { sql, updates };
}

describe('PostgresProcessorRetentionPolicyRepository', () => {
  it('reads quota.get_retention_state() and enforces external policy floor', async () => {
    const raw = {
      status: 'ok',
      policy_revision: 2,
      switch_mode: 'logical',
      state_mode: 'logical',
      mode: 'logical',
      retention_interval_ms: INTERVAL,
      legacy_cutover_ms: CUTOVER,
      recovery_floor_ms: CUTOVER + 100_000,
      updated_at_ms: CUTOVER,
    };
    const sql = (async () => [{ state: raw }]) as unknown as Sql;
    await expect(
      new PostgresProcessorRetentionPolicyRepository(sql).getRetentionState(),
    ).resolves.toEqual(activeState);

    const staleRepo = new PostgresProcessorRetentionPolicyRepository(sql, {
      policyProtection: {
        target: 'aws-kms+object-lock-s3',
        readMinimumTrustedPolicyRevision: async () => 3,
        readCheckpointDigest: async () => undefined,
      },
    });
    await expect(staleRepo.getRetentionState()).rejects.toMatchObject({
      code: 'stale_retention_policy_floor',
    });

    const okPrivSql = (async () => [{ can_read_retention: true }]) as unknown as Sql;
    await expect(verifyProcessorRetentionPrivileges(okPrivSql)).resolves.toBeUndefined();

    const deniedPrivSql = (async () => [{ can_read_retention: false }]) as unknown as Sql;
    await expect(verifyProcessorRetentionPrivileges(deniedPrivSql)).rejects.toThrow(
      /quota\.get_retention_state/u,
    );
  });
});

describe('AlertDeliveryWorker logical expiry', () => {
  const gateway = new NotificationDeliveryGateway({ publicOrigin: 'https://console.example.test' });
  const secrets = new NotificationSecretBox('a'.repeat(64));

  it('leaves threshold queries unchanged when mode is off', async () => {
    const rules = [
      makeRule('error_count'),
      makeRule('http_5xx_failure_rate'),
      makeRule('web_vital_poor_ratio'),
    ];
    const { sql } = makeFakeAlertSql(rules);
    const queries: string[] = [];
    const clickhouse: AlertMetricsClient = {
      query: async (input) => {
        queries.push(input.query);
        return { json: async <T>() => [{ samples: 0, value: 0 }] as T[] };
      },
    };
    const worker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway,
      secrets,
      clock: () => CUTOVER + 60_000,
      retentionPolicy: { getRetentionState: async () => offState },
    });
    await worker.evaluateThresholds();
    expect(queries).toHaveLength(3);
    for (const q of queries) {
      expect(q).not.toContain('retentionTrustedNowMs');
    }
  });

  it('injects parameterized logical expiry on all 3 threshold metrics with monotonic trusted clock', async () => {
    const rules = [
      makeRule('error_count'),
      makeRule('http_5xx_failure_rate'),
      makeRule('web_vital_poor_ratio'),
    ];
    const { sql } = makeFakeAlertSql(rules);
    const captured: Array<{ query: string; params: Record<string, string | number> }> = [];
    const clickhouse: AlertMetricsClient = {
      query: async (input) => {
        captured.push({ query: input.query, params: input.query_params });
        return { json: async <T>() => [{ samples: 0, value: 0 }] as T[] };
      },
    };
    const worker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway,
      secrets,
      // Server clock behind recovery floor -> clamps to recoveryFloorMs.
      clock: () => CUTOVER + 10_000,
      retentionPolicy: { getRetentionState: async () => activeState },
    });
    const result = await worker.evaluateThresholds();
    expect(result).toEqual({ evaluated: 3, evaluationErrors: 0 });
    expect(captured).toHaveLength(3);
    for (const call of captured) {
      expect(call.query).toContain(CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE);
      expect(call.params).toMatchObject({
        retentionLegacyCutoverMs: String(CUTOVER),
        retentionIntervalMs: String(INTERVAL),
        retentionTrustedNowMs: String(activeState.recoveryFloorMs),
      });
    }
  });

  it('fails closed without querying ClickHouse or advancing watermark on retention lookup failure', async () => {
    const { sql, updates } = makeFakeAlertSql([makeRule('error_count')]);
    const clickhouseQuery = vi.fn<AlertMetricsClient['query']>();
    const failingPort: RetentionPolicyPort = {
      getRetentionState: async () => {
        throw new RetentionPolicyError('retention_unavailable', 'down');
      },
    };
    const worker = new AlertDeliveryWorker({
      sql,
      clickhouse: { query: clickhouseQuery },
      gateway,
      secrets,
      clock: () => CUTOVER + 60_000,
      retentionPolicy: failingPort,
    });
    const result = await worker.evaluateThresholds();
    expect(result).toEqual({ evaluated: 0, evaluationErrors: 1 });
    expect(clickhouseQuery).not.toHaveBeenCalled();
    expect(updates).not.toContain('advance_watermark');
  });
});
