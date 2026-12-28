import type { Sql } from 'postgres';
import { describe, expect, it, vi } from 'vitest';

import { LocalTestQuotaCustody, encodeEventDigestBytes } from '@spectro/pipeline';
import { EVENT_VERSION, type SpectroEvent } from '@spectro/protocol';

import {
  EventAdmissionLookupUnavailableError,
  EventAdmissionVerificationError,
  PostgresEventAdmissionRepository,
  parseEventAdmissionResolutionResult,
  verifyEventAdmissionProcessorPrivileges,
} from './event-admission.js';

const KEY_V1 = Buffer.from('processor-event-admission-key-v1-0123456789');
const KEY_V2 = Buffer.from('processor-event-admission-key-v2-9876543210');

const custody = LocalTestQuotaCustody.create({
  currentVersion: 2,
  keys: new Map([
    [1, KEY_V1],
    [2, KEY_V2],
  ]),
});

function makeEvent(id: string, tag: string): SpectroEvent<'custom'> {
  return {
    id,
    type: 'custom',
    name: 'event_admission_unit',
    version: EVENT_VERSION,
    timestamp: 1_789_368_123_456,
    context: {
      sdk: { name: '@spectro/browser', version: '0.1.0' },
      project: { id: 'prj_checkout' },
      environment: 'production',
    },
    payload: { properties: { tag } },
  };
}

function fakeSql(handler: (keys: unknown) => Promise<unknown>): Sql {
  const fn = async (strings: TemplateStringsArray, value: unknown) => {
    if (strings.join(' ').includes('get_policy_metadata')) {
      return [
        {
          result: {
            status: 'ok',
            project_id: 'prj_checkout',
            switch_mode: 'enforce',
            policy_mode: 'enforce',
            effective_mode: 'enforce',
            policy_revision: 1,
            current_digest_version: 2,
          },
        },
      ];
    }
    const result = await handler(value);
    return [{ result }];
  };
  return Object.assign(fn, {
    json: (value: unknown) => value,
  }) as unknown as Sql;
}

describe('parseEventAdmissionResolutionResult', () => {
  it('parses valid records and rejects malformed shapes, duplicates, or inconsistent tombstones', () => {
    const validRecord = {
      project_id: 'prj_checkout',
      environment: 'production',
      event_id: '01994f36-017a-78db-82af-8d463d754f1e',
      digest: 'a'.repeat(64),
      digest_key_version: 1,
      epoch: 10,
      first_admission_ms: 1_789_368_123_000,
      state: 'confirmed',
      tombstone: false,
      tombstone_ms: null,
      has_active_link: true,
    };
    expect(parseEventAdmissionResolutionResult({ records: [validRecord] })).toEqual([
      {
        projectId: 'prj_checkout',
        environment: 'production',
        eventId: '01994f36-017a-78db-82af-8d463d754f1e',
        digest: 'a'.repeat(64),
        digestKeyVersion: 1,
        epoch: 10,
        firstAdmissionMs: 1_789_368_123_000,
        state: 'confirmed',
        tombstone: false,
        tombstoneMs: null,
        hasActiveLink: true,
      },
    ]);

    for (const bad of [
      null,
      {},
      { records: 'no' },
      { records: [null] },
      { records: [validRecord, validRecord] },
      { records: [{ ...validRecord, event_id: 'NOT-A-UUID' }] },
      { records: [{ ...validRecord, digest: 'abc' }] },
      { records: [{ ...validRecord, digest_key_version: 0 }] },
      { records: [{ ...validRecord, state: 'invalid' }] },
      { records: [{ ...validRecord, tombstone: true, tombstone_ms: null }] },
      { records: [{ ...validRecord, tombstone: false, tombstone_ms: 100 }] },
    ]) {
      expect(() => parseEventAdmissionResolutionResult(bad)).toThrow(
        EventAdmissionVerificationError,
      );
    }
  });
});

describe('PostgresEventAdmissionRepository', () => {
  it('batch-verifies mixed key versions and preserves input order and legacy zero', async () => {
    const oldEvent = makeEvent('01994f36-017a-78db-82af-8d463d754f1e', 'old');
    const newEvent = makeEvent('01994f36-017a-78db-82af-8d463d754f1f', 'new');
    const legacyEvent = makeEvent('01994f36-017a-78db-82af-8d463d754f20', 'legacy');
    const oldDigest = await custody.computeMac(1, encodeEventDigestBytes(oldEvent));
    const newDigest = await custody.computeMac(2, encodeEventDigestBytes(newEvent));
    const legacyDigest = await custody.computeMac(1, encodeEventDigestBytes(legacyEvent));

    const sql = fakeSql(async () => ({
      records: [
        // Intentionally returned out of input order to test exact alignment.
        {
          project_id: 'prj_checkout',
          environment: 'production',
          event_id: legacyEvent.id,
          digest: legacyDigest,
          digest_key_version: 1,
          epoch: 0,
          first_admission_ms: 0,
          state: 'confirmed',
          tombstone: false,
          tombstone_ms: null,
          has_active_link: false,
        },
        {
          project_id: 'prj_checkout',
          environment: 'production',
          event_id: newEvent.id,
          digest: newDigest,
          digest_key_version: 2,
          epoch: 2,
          first_admission_ms: 2_000,
          state: 'confirmed',
          tombstone: false,
          tombstone_ms: null,
          has_active_link: true,
        },
        {
          project_id: 'prj_checkout',
          environment: 'production',
          event_id: oldEvent.id,
          digest: oldDigest,
          digest_key_version: 1,
          epoch: 1,
          first_admission_ms: 1_000,
          state: 'confirmed',
          tombstone: false,
          tombstone_ms: null,
          has_active_link: true,
        },
      ],
    }));
    const repository = new PostgresEventAdmissionRepository(sql, custody);

    const verified = await repository.resolveAndVerify([oldEvent, newEvent, legacyEvent]);
    expect(verified.map((item) => ({ id: item.eventId, first: item.firstAdmissionMs }))).toEqual([
      { id: oldEvent.id, first: 1_000 },
      { id: newEvent.id, first: 2_000 },
      { id: legacyEvent.id, first: 0 },
    ]);
  });

  it('fails closed on missing, released, linkless, mismatched, key-unavailable, and DB outage', async () => {
    const event = makeEvent('01994f36-017a-78db-82af-8d463d754f1e', 'original');
    const digest = await custody.computeMac(1, encodeEventDigestBytes(event));

    const missingRepo = new PostgresEventAdmissionRepository(
      fakeSql(async () => ({ records: [] })),
      custody,
    );
    await expect(missingRepo.resolveAndVerify([event])).rejects.toMatchObject({
      name: 'EventAdmissionVerificationError',
      code: 'missing_record',
    });

    const releasedRepo = new PostgresEventAdmissionRepository(
      fakeSql(async () => ({
        records: [
          {
            project_id: 'prj_checkout',
            environment: 'production',
            event_id: event.id,
            digest,
            digest_key_version: 1,
            epoch: 1,
            first_admission_ms: null,
            state: 'released',
            tombstone: false,
            tombstone_ms: null,
            has_active_link: false,
          },
        ],
      })),
      custody,
    );
    await expect(releasedRepo.resolveAndVerify([event])).rejects.toMatchObject({
      code: 'released_record',
    });

    const linklessRepo = new PostgresEventAdmissionRepository(
      fakeSql(async () => ({
        records: [
          {
            project_id: 'prj_checkout',
            environment: 'production',
            event_id: event.id,
            digest,
            digest_key_version: 1,
            epoch: 1,
            first_admission_ms: 1_000,
            state: 'confirmed',
            tombstone: false,
            tombstone_ms: null,
            has_active_link: false,
          },
        ],
      })),
      custody,
    );
    await expect(linklessRepo.resolveAndVerify([event])).rejects.toMatchObject({
      code: 'missing_link',
    });

    const mismatchRepo = new PostgresEventAdmissionRepository(
      fakeSql(async () => ({
        records: [
          {
            project_id: 'prj_checkout',
            environment: 'production',
            event_id: event.id,
            digest: 'f'.repeat(64),
            digest_key_version: 1,
            epoch: 1,
            first_admission_ms: 1_000,
            state: 'confirmed',
            tombstone: false,
            tombstone_ms: null,
            has_active_link: true,
          },
        ],
      })),
      custody,
    );
    await expect(mismatchRepo.resolveAndVerify([event])).rejects.toMatchObject({
      code: 'digest_mismatch',
    });

    const onlyV2 = LocalTestQuotaCustody.create({
      currentVersion: 2,
      keys: new Map([[2, KEY_V2]]),
    });
    const keyMissingRepo = new PostgresEventAdmissionRepository(
      fakeSql(async () => ({
        records: [
          {
            project_id: 'prj_checkout',
            environment: 'production',
            event_id: event.id,
            digest,
            digest_key_version: 1,
            epoch: 1,
            first_admission_ms: 1_000,
            state: 'confirmed',
            tombstone: false,
            tombstone_ms: null,
            has_active_link: true,
          },
        ],
      })),
      onlyV2,
    );
    await expect(keyMissingRepo.resolveAndVerify([event])).rejects.toMatchObject({
      code: 'key_unavailable',
    });

    const outageRepo = new PostgresEventAdmissionRepository(
      fakeSql(vi.fn().mockRejectedValue(new Error('secret-pg-password'))),
      custody,
    );
    await expect(outageRepo.resolveAndVerify([event])).rejects.toBeInstanceOf(
      EventAdmissionLookupUnavailableError,
    );
  });

  it('enforces live external policy floor and database privilege checks (P1-1, P1-4)', async () => {
    const event = makeEvent('01994f36-017a-78db-82af-8d463d754f21', 'floor');
    const digest = await custody.computeMac(1, encodeEventDigestBytes(event));
    let dbRevision = 3;
    const floorSql = (async (strings: TemplateStringsArray) => {
      const query = strings.join(' ');
      if (query.includes('get_policy_metadata')) {
        return [
          {
            result: {
              status: 'ok',
              project_id: 'prj_checkout',
              switch_mode: 'enforce',
              policy_mode: 'enforce',
              effective_mode: 'enforce',
              policy_revision: dbRevision,
              current_digest_version: 2,
            },
          },
        ];
      }
      return [
        {
          result: {
            records: [
              {
                project_id: 'prj_checkout',
                environment: 'production',
                event_id: event.id,
                digest,
                digest_key_version: 1,
                epoch: 1,
                first_admission_ms: 1_000,
                state: 'confirmed',
                tombstone: false,
                tombstone_ms: null,
                has_active_link: true,
              },
            ],
          },
        },
      ];
    }) as unknown as Sql;
    Object.assign(floorSql, { json: (value: unknown) => value });

    let externalFloor = 5;
    let throwFloor = false;
    const repo = new PostgresEventAdmissionRepository(floorSql, custody, {
      policyProtection: {
        target: 'aws-kms+object-lock-s3',
        readMinimumTrustedPolicyRevision: async () => {
          if (throwFloor) throw new Error('s3 unavailable');
          return externalFloor;
        },
        readCheckpointDigest: async () => undefined,
      },
    });

    await expect(repo.resolveAndVerify([event])).rejects.toMatchObject({
      code: 'stale_policy_floor',
    });
    throwFloor = true;
    await expect(repo.resolveAndVerify([event])).rejects.toMatchObject({
      code: 'policy_floor_unavailable',
    });
    throwFloor = false;
    dbRevision = 5;
    await expect(repo.resolveAndVerify([event])).resolves.toHaveLength(1);

    const baseValidRow = {
      is_super: false,
      owner_member: false,
      owner_usage: false,
      owner_set: false,
      has_quota_usage: true,
      can_resolve: true,
      can_metadata: true,
      can_admit_8: false,
      can_admit_9: false,
      can_admit_checked: false,
      can_finish_attempt: false,
      can_reconcile_ack: false,
      can_operator_release: false,
      can_list_unresolved: false,
      can_unresolved_metrics: false,
      can_get_project_usage: false,
      has_quota_create: false,
      quota_table_count: 8,
      can_write_any_quota_table: false,
    };
    const validPrivSql = (async () => [baseValidRow]) as unknown as Sql;
    await expect(verifyEventAdmissionProcessorPrivileges(validPrivSql)).resolves.toBeUndefined();

    for (const override of [
      { can_admit_8: true },
      { can_admit_9: true },
      { can_admit_checked: true },
      { can_finish_attempt: true },
      { can_reconcile_ack: true },
      { has_quota_create: true },
      { can_write_any_quota_table: true },
    ]) {
      const badPrivSql = (async () => [{ ...baseValidRow, ...override }]) as unknown as Sql;
      // oxlint-disable-next-line no-await-in-loop -- test each forbidden privilege independently.
      await expect(verifyEventAdmissionProcessorPrivileges(badPrivSql)).rejects.toThrow(
        /forbidden quota function, schema CREATE, or direct table write/u,
      );
    }

    const zeroTablesSql = (async () => [
      { ...baseValidRow, quota_table_count: 0 },
    ]) as unknown as Sql;
    await expect(verifyEventAdmissionProcessorPrivileges(zeroTablesSql)).rejects.toThrow(
      /Could not verify event-admission processor database privileges/u,
    );
  });
});
