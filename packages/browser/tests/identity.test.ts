import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Envelope, SpectroEvent } from '@spectro/protocol';

import { destroy, flush, identify, init, resetUser } from '../src/index.js';
import { BrowserIdentity, MAX_USER_TRAITS_BYTES } from '../src/identity.js';

function testAnonymousId(): string {
  return 'anon_01994f34-b106-79a3-9865-d835ac0347a9';
}

afterEach(() => {
  destroy();
  vi.unstubAllGlobals();
});

function browserHarness() {
  const storage = new Map<string, string>();
  const windowEvents = new EventTarget();
  const documentEvents = new EventTarget();
  const location = { href: 'https://app.example/account?private=1' };
  const history = { pushState: () => {}, replaceState: () => {} };
  vi.stubGlobal('window', {
    location,
    history,
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
  });
  vi.stubGlobal('document', {
    title: 'Account',
    referrer: '',
    visibilityState: 'visible',
    addEventListener: documentEvents.addEventListener.bind(documentEvents),
    removeEventListener: documentEvents.removeEventListener.bind(documentEvents),
  });
  return { storage };
}

function deliveryHarness() {
  const envelopes: Envelope[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, requestInit) => {
    const envelope = JSON.parse(String(requestInit?.body)) as Envelope;
    envelopes.push(envelope);
    return new Response(JSON.stringify({ accepted: envelope.items.length }), { status: 202 });
  });
  return { envelopes, fetch };
}

function options(fetch: typeof globalThis.fetch) {
  return {
    projectId: 'prj_identity',
    environment: 'test',
    apiKey: 'sp_test',
    endpoint: 'https://ingest.example',
    fetch,
    errors: false,
    network: false,
    performance: false,
    interactions: false,
    persistence: false,
  } as const;
}

describe('BrowserIdentity', () => {
  it('persists only anonymousId by project/environment and reuses it across instances', () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
      },
    });
    const first = new BrowserIdentity({
      projectId: 'prj_one',
      environment: 'test',
      report: () => {},
      idFactory: testAnonymousId,
    });
    first.identify('user_1', { plan: 'pro' });
    const second = new BrowserIdentity({
      projectId: 'prj_one',
      environment: 'test',
      report: () => {},
      idFactory: () => {
        throw new Error('stored identity was not reused');
      },
    });

    expect(second.context().anonymousId).toBe(first.context().anonymousId);
    expect(second.context().id).toBeUndefined();
    expect([...storage.values()]).toEqual([first.context().anonymousId]);
    expect(storage.has('spectro.identity.v1:prj_one:test')).toBe(true);
  });

  it('degrades to memory when Web Storage throws', () => {
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: () => {
          throw new Error('blocked');
        },
        setItem: () => {
          throw new Error('blocked');
        },
      },
    });
    const identity = new BrowserIdentity({
      projectId: 'prj_one',
      environment: 'test',
      report: () => {},
      idFactory: () => 'anon_01994f34-b106-79a3-9865-d835ac0347a9',
    });
    expect(identity.context().anonymousId).toBe('anon_01994f34-b106-79a3-9865-d835ac0347a9');
  });

  it('scrubs and byte-caps traits, suppresses duplicate snapshots, and rotates on reset', () => {
    const errors: unknown[] = [];
    const ids = [
      'anon_01994f34-b106-79a3-9865-d835ac0347a9',
      'anon_01994f34-b106-79a3-9865-d835ac0347aa',
    ];
    const identity = new BrowserIdentity({
      projectId: 'prj_one',
      environment: 'test',
      storage: 'memory',
      userTraitAllowlist: ['plan'],
      report: (error) => errors.push(error),
      idFactory: () => ids.shift() ?? ids[0]!,
    });

    expect(
      identity.identify(' user_1 ', {
        plan: 'pro',
        password: 'must_not_ship',
        company: { size: 42 },
      })?.changed,
    ).toBe(true);
    expect(identity.identify('user_1', { company: { size: 42 }, plan: 'pro' })?.changed).toBe(
      false,
    );
    expect(identity.context()).toEqual({
      anonymousId: 'anon_01994f34-b106-79a3-9865-d835ac0347a9',
      id: 'user_1',
      traits: { plan: 'pro' },
    });
    expect(identity.identify('user_1', oversizedTraits())).toBeUndefined();
    expect(errors).toHaveLength(1);

    const anonymousId = identity.context().anonymousId;
    expect(identity.reset()).toEqual({
      anonymousId: 'anon_01994f34-b106-79a3-9865-d835ac0347aa',
    });
    expect(identity.context().anonymousId).not.toBe(anonymousId);
  });
});

describe('browser identity public API', () => {
  it('emits one identified signal and isolates shared-browser activity across resetUser', async () => {
    const { storage } = browserHarness();
    const { envelopes, fetch } = deliveryHarness();
    const client = init({
      ...options(fetch),
      identity: { userTraitAllowlist: ['plan'] },
    });
    expect(client).toBeDefined();

    expect(
      identify('user_123', {
        plan: 'pro',
        company: { size: 42 },
        password: 'must_not_ship',
      }),
    ).toBeDefined();
    expect(client?.identify('user_123', { company: { size: 42 }, plan: 'pro' })).toBeUndefined();
    expect(identify('   ')).toBeUndefined();
    client?.track('before_logout');
    const previousAnonymousId = client?.getContext().user?.anonymousId;
    const previousSessionId = client?.getContext().session?.id;

    resetUser();
    client?.track('after_logout');
    await flush();

    const events = envelopes.flatMap((envelope) => envelope.items.map((item) => item.payload));
    expect(events.map((event) => event.name)).toEqual([
      'session_start',
      'page_view',
      'user_identified',
      'before_logout',
      'session_start',
      'page_view',
      'after_logout',
    ]);
    const identified = events.find((event) => event.name === 'user_identified');
    expect(identified).toMatchObject({
      type: 'custom',
      context: {
        user: { id: 'user_123', traits: { plan: 'pro' } },
      },
      payload: { properties: { plan: 'pro', company: { size: 42 } } },
    });
    expect(JSON.stringify(events)).not.toContain('must_not_ship');
    expect(eventNamed(events, 'before_logout').context.user).toMatchObject({
      anonymousId: previousAnonymousId,
      id: 'user_123',
      traits: { plan: 'pro' },
    });
    expect(eventNamed(events, 'after_logout').context.user).toEqual({
      anonymousId: client?.getContext().user?.anonymousId,
    });
    expect(client?.getContext().user?.anonymousId).not.toBe(previousAnonymousId);
    expect(client?.getContext().session?.id).not.toBe(previousSessionId);
    expect(eventNamed(events, 'after_logout').context.session?.id).toBe(
      client?.getContext().session?.id,
    );
    expect([...storage.values()].join(' ')).not.toContain('user_123');
    expect([...storage.values()].join(' ')).not.toContain('pro');
  });

  it('contains invalid identity and sampling options through onError', () => {
    const { fetch } = deliveryHarness();
    const errors: Error[] = [];
    const client = init({
      ...options(fetch),
      lifecycle: false,
      onError: (error) => errors.push(error),
    });
    expect(client?.identify('user_1', oversizedTraits())).toBeUndefined();
    expect(errors[0]?.message).toContain(`${MAX_USER_TRAITS_BYTES}-byte`);
    client?.destroy();

    expect(
      init({ ...options(fetch), sampleRate: 2, onError: (error) => errors.push(error) }),
    ).toBeUndefined();
    expect(errors[1]?.message).toContain('sampleRate');
  });
});

function oversizedTraits() {
  return {
    first: 'x'.repeat(2_048),
    second: 'y'.repeat(2_048),
    third: 'z'.repeat(2_048),
  };
}

function eventNamed(events: SpectroEvent[], name: string): SpectroEvent {
  const event = events.find((candidate) => candidate.name === name);
  if (event === undefined) throw new Error(`Missing ${name}`);
  return event;
}
