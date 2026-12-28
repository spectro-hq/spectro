import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseSettingsSearch } from './settings-navigation.js';
import {
  fetchProjectUsage,
  formatBinaryBytes,
  formatExactCount,
  formatUtcDate,
  formatUtcDateTime,
  ProjectUsageRequestError,
} from './usage-client.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('formatBinaryBytes', () => {
  it('formats strictly in base-1024 IEC binary units without decimal MB/KB/GB', () => {
    expect(formatBinaryBytes(0)).toBe('0 B');
    expect(formatBinaryBytes(512)).toBe('512 B');
    expect(formatBinaryBytes(1_023)).toBe('1,023 B');
    expect(formatBinaryBytes(1_024)).toBe('1 KiB');
    expect(formatBinaryBytes(1_536)).toBe('1.5 KiB');
    expect(formatBinaryBytes(1_048_576)).toBe('1 MiB');
    expect(formatBinaryBytes(262_144_000)).toBe('250 MiB');
    expect(formatBinaryBytes(1_073_741_824)).toBe('1 GiB');
    // Near-limit value must floor rather than rounding up to 250 MiB.
    expect(formatBinaryBytes(262_143_999)).toBe('249.99 MiB');
    expect(formatBinaryBytes(262_143_999)).not.toContain('MB');
    expect(formatBinaryBytes(1_024)).not.toContain('KB');
    expect(formatBinaryBytes(1_073_741_824)).not.toContain('GB');
  });

  it('formats exact integer counts and deterministic UTC timestamps', () => {
    expect(formatExactCount(100_000)).toBe('100,000');
    expect(formatUtcDate('2026-12-01T00:00:00.000Z')).toBe('Dec 1, 2026 UTC');
    expect(formatUtcDateTime('2027-01-01T00:00:00.000Z')).toContain('Jan 1, 2027');
    expect(formatUtcDateTime('2027-01-01T00:00:00.000Z')).toContain('00:00 UTC');
  });
});

describe('fetchProjectUsage', () => {
  it('fetches and strictly validates integer fields and explicit bytes units', async () => {
    const payload = {
      projectId: 'prj_one',
      policyRevision: 1,
      mode: 'enforce',
      generatedAt: '2026-12-28T06:00:00.000Z',
      periodStart: '2026-12-01T00:00:00.000Z',
      periodResetAt: '2027-01-01T00:00:00.000Z',
      events: { confirmed: 10, pending: 2, limit: 100_000, remaining: 99_988 },
      bytes: {
        confirmed: 2_048,
        pending: 512,
        limit: 262_144_000,
        remaining: 262_141_440,
        unit: 'bytes',
      },
      environments: [
        {
          environment: 'production',
          events: { confirmed: 10, pending: 2 },
          bytes: { confirmed: 2_048, pending: 512, unit: 'bytes' },
        },
      ],
      previousPeriodsPendingCount: 0,
    };

    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const result = await fetchProjectUsage({ projectId: 'prj_one' });
    expect(calls).toEqual(['/v1/projects/prj_one/usage']);
    expect(result).toEqual(payload);

    // Reject missing unit: 'bytes'
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            ...payload,
            bytes: { confirmed: 0, pending: 0, limit: 1024, remaining: 1024 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    await expect(fetchProjectUsage({ projectId: 'prj_one' })).rejects.toThrow(/bytes|unit/i);

    // Reject non-integer counts
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            ...payload,
            events: { confirmed: 1.5, pending: 0, limit: 100, remaining: 98.5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    await expect(fetchProjectUsage({ projectId: 'prj_one' })).rejects.toThrow(/int/i);

    // Map HTTP failures to ProjectUsageRequestError
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ error: { code: 'forbidden', message: 'Access denied.' } }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await expect(fetchProjectUsage({ projectId: 'prj_one' })).rejects.toBeInstanceOf(
      ProjectUsageRequestError,
    );
  });
});

describe('parseSettingsSearch usage section', () => {
  it('recognizes usage as a valid settings section', () => {
    expect(parseSettingsSearch({ section: 'usage' }).section).toBe('usage');
    expect(parseSettingsSearch({ section: 'billing' }).section).toBe('project');
  });
});
