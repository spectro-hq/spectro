import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CLSMetricWithAttribution,
  FCPMetricWithAttribution,
  INPMetricWithAttribution,
  LCPMetricWithAttribution,
  MetricWithAttribution,
  TTFBMetricWithAttribution,
} from 'web-vitals/attribution';

import type { Envelope, SpectroEvent } from '@spectro/protocol';

import {
  destroy,
  flush,
  identify,
  init,
  resetUser,
  type BrowserClientPublic,
} from '../src/index.js';

const webVitalCallbacks = vi.hoisted(() => new Map<string, (metric: unknown) => void>());

vi.mock('web-vitals/attribution', () => {
  const registration = (name: string) => (listener: (metric: unknown) => void) => {
    webVitalCallbacks.set(name, listener);
  };
  return {
    onCLS: registration('CLS'),
    onFCP: registration('FCP'),
    onINP: registration('INP'),
    onLCP: registration('LCP'),
    onTTFB: registration('TTFB'),
  };
});

class FakeXmlHttpRequest extends EventTarget {
  status = 0;
  headers: Record<string, string> = {};
  sent = false;

  open(_method: string, _url: string | URL): void {
    this.headers = {};
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }

  send(): void {
    this.sent = true;
  }

  complete(status: number): void {
    this.status = status;
    this.dispatchEvent(new Event('loadend'));
  }
}

class FakePerformanceObserver implements PerformanceObserver {
  static readonly supportedEntryTypes = ['resource', 'longtask'];
  static readonly observers = new Map<string, FakePerformanceObserver>();
  readonly #callback: PerformanceObserverCallback;
  #type: string | undefined;

  constructor(callback: PerformanceObserverCallback) {
    this.#callback = callback;
  }

  observe(options: PerformanceObserverInit): void {
    this.#type = options.type;
    if (options.type !== undefined) FakePerformanceObserver.observers.set(options.type, this);
  }

  disconnect(): void {
    if (this.#type !== undefined && FakePerformanceObserver.observers.get(this.#type) === this) {
      FakePerformanceObserver.observers.delete(this.#type);
    }
  }

  takeRecords(): PerformanceEntryList {
    return [];
  }

  emit(entries: PerformanceEntry[]): void {
    const list: PerformanceObserverEntryList = {
      getEntries: () => entries,
      getEntriesByName: (name) => entries.filter((entry) => entry.name === name),
      getEntriesByType: (type) => entries.filter((entry) => entry.entryType === type),
    };
    this.#callback(list, this);
  }
}

interface BrowserHarness {
  client: BrowserClientPublic | undefined;
  envelopes: Envelope[];
  runNavigationTimers(): void;
  setMonotonic(value: number): void;
}

interface ResetIsolationResult {
  events: SpectroEvent[];
  networkUrls: string[];
  eventNames: string[];
  interactionTimes: number[];
  largestShiftTimes: number[];
  longTaskTimes: number[];
  currentSignals: SpectroEvent[];
  currentAnonymousId: string | undefined;
  currentSessionId: string | undefined;
}

const fetchResolvers = new Map<string, (response: Response) => void>();

function installBrowser(lifecycle: boolean): BrowserHarness {
  const storage = new Map<string, string>();
  const windowEvents = new EventTarget();
  const documentEvents = new EventTarget();
  const navigationTimers = new Map<number, () => void>();
  const envelopes: Envelope[] = [];
  const location = { href: 'https://app.example/account' };
  let monotonic = 0;
  let nextTimer = 0;

  const updateUrl = (url: string | URL | null | undefined): void => {
    if (url !== undefined && url !== null) location.href = new URL(url, location.href).href;
  };
  vi.stubGlobal('window', {
    location,
    history: {
      pushState: (_data: unknown, _unused: string, url: string | URL | null | undefined) =>
        updateUrl(url),
      replaceState: (_data: unknown, _unused: string, url: string | URL | null | undefined) =>
        updateUrl(url),
    },
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    setTimeout(callback: () => void) {
      const id = ++nextTimer;
      navigationTimers.set(id, callback);
      return id;
    },
    clearTimeout: (id: number) => navigationTimers.delete(id),
  });
  vi.stubGlobal('document', {
    title: 'Account',
    referrer: '',
    readyState: 'complete',
    visibilityState: 'visible',
    addEventListener: documentEvents.addEventListener.bind(documentEvents),
    removeEventListener: documentEvents.removeEventListener.bind(documentEvents),
  });
  vi.stubGlobal('performance', {
    now: () => monotonic,
    getEntriesByType: (type: string) =>
      type === 'navigation' ? [navigationEntry(location.href)] : [],
  });
  vi.stubGlobal('PerformanceObserver', FakePerformanceObserver);
  vi.stubGlobal('XMLHttpRequest', FakeXmlHttpRequest);
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof globalThis.fetch>().mockImplementation(
      (input) =>
        new Promise<Response>((resolve) => {
          fetchResolvers.set(String(input), resolve);
        }),
    ),
  );

  const deliveryFetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(async (_input, requestInit) => {
      const envelope = JSON.parse(String(requestInit?.body)) as Envelope;
      envelopes.push(envelope);
      return new Response(JSON.stringify({ accepted: envelope.items.length }), { status: 202 });
    });

  const client = init({
    projectId: 'prj_reset_isolation',
    environment: 'test',
    apiKey: 'sp_test',
    endpoint: 'https://ingest.example',
    fetch: deliveryFetch,
    errors: false,
    interactions: false,
    persistence: false,
    lifecycle: lifecycle ? {} : false,
    network: { captureResourceTiming: true },
    performance: {
      captureWebVitals: true,
      captureLongTasks: true,
      captureNavigationTiming: true,
    },
  });

  return {
    client,
    envelopes,
    runNavigationTimers() {
      for (const callback of navigationTimers.values()) callback();
      navigationTimers.clear();
    },
    setMonotonic(value) {
      monotonic = value;
    },
  };
}

async function resolveFetch(url: string): Promise<void> {
  const resolver = fetchResolvers.get(url);
  if (resolver === undefined) {
    throw new Error(`Missing fetch resolver for ${url}`);
  }
  resolver(new Response('{}', { status: 200 }));
  await Promise.resolve();
  await Promise.resolve();
}

function navigationEntry(name: string) {
  return {
    name,
    type: 'navigate',
    duration: 500,
    redirectStart: 0,
    redirectEnd: 0,
    domainLookupStart: 0,
    domainLookupEnd: 0,
    connectStart: 0,
    connectEnd: 0,
    secureConnectionStart: 0,
    requestStart: 0,
    responseStart: 100,
    responseEnd: 200,
    domInteractive: 300,
    domContentLoadedEventEnd: 400,
    loadEventEnd: 500,
  };
}

function performanceEntry(
  name: string,
  entryType: string,
  startTime: number,
  duration = 20,
): PerformanceEntry {
  const entry: PerformanceEntry = { name, entryType, startTime, duration, toJSON: () => ({}) };
  if (entryType === 'resource') {
    Object.defineProperties(entry, {
      initiatorType: { value: 'img' },
      responseStatus: { value: 200 },
    });
  }
  return entry;
}

function paintEntry(name: string, startTime: number): PerformancePaintTiming {
  return {
    name,
    entryType: 'paint',
    startTime,
    duration: 0,
    presentationTime: startTime,
    paintTime: startTime,
    toJSON: () => ({}),
  };
}

function layoutShiftEntry(startTime: number, value: number): LayoutShift {
  return {
    name: '',
    entryType: 'layout-shift',
    startTime,
    duration: 0,
    value,
    hadRecentInput: false,
    sources: [],
    toJSON: () => ({}),
  };
}

function lcpEntry(startTime: number): LargestContentfulPaint {
  return {
    name: 'largest-contentful-paint',
    entryType: 'largest-contentful-paint',
    startTime,
    duration: 0,
    renderTime: startTime,
    loadTime: startTime,
    size: 100,
    id: '',
    url: '',
    element: null,
    presentationTime: startTime,
    paintTime: startTime,
    toJSON: () => ({}),
  };
}

function baseMetric(name: MetricWithAttribution['name'], occurredAt: number) {
  return {
    value: 1,
    rating: 'good' as const,
    delta: 1,
    id: `metric-${name}-${occurredAt}`,
    entries: [],
    navigationType: 'navigate' as const,
    navigationId: 1,
    navigationStartTime: 0,
    navigationURL: 'https://app.example/account',
  };
}

function webVital(name: MetricWithAttribution['name'], occurredAt: number): MetricWithAttribution {
  switch (name) {
    case 'CLS': {
      const metric: CLSMetricWithAttribution = {
        ...baseMetric(name, occurredAt),
        name,
        entries: [layoutShiftEntry(occurredAt, 0.1)],
        attribution: { largestShiftTime: occurredAt },
      };
      return metric;
    }
    case 'FCP': {
      const metric: FCPMetricWithAttribution = {
        ...baseMetric(name, occurredAt),
        name,
        entries: [paintEntry('first-contentful-paint', occurredAt)],
        attribution: { timeToFirstByte: 10, firstByteToFCP: 40, loadState: 'complete' },
      };
      return metric;
    }
    case 'INP': {
      const metric: INPMetricWithAttribution = {
        ...baseMetric(name, occurredAt),
        name,
        attribution: {
          interactionTime: occurredAt,
          processedEventEntries: [],
          inputDelay: 1,
          processingDuration: 1,
          presentationDelay: 1,
          loadState: 'complete',
          longAnimationFrameEntries: [],
        },
      };
      return metric;
    }
    case 'LCP': {
      const metric: LCPMetricWithAttribution = {
        ...baseMetric(name, occurredAt),
        name,
        entries: [lcpEntry(occurredAt)],
        attribution: {
          timeToFirstByte: 10,
          resourceLoadDelay: 10,
          resourceLoadDuration: 10,
          elementRenderDelay: 10,
        },
      };
      return metric;
    }
    case 'TTFB': {
      const metric: TTFBMetricWithAttribution = {
        ...baseMetric(name, occurredAt),
        name,
        attribution: {
          waitingDuration: 10,
          cacheDuration: 0,
          dnsDuration: 5,
          connectionDuration: 5,
          requestDuration: 30,
        },
      };
      return metric;
    }
  }
}

async function runResetIsolationScenario(
  lifecycle: boolean,
  resetAt: number,
  preResetAt: number,
  postResetAt: number,
): Promise<ResetIsolationResult> {
  const harness = installBrowser(lifecycle);
  if (harness.client === undefined) {
    throw new Error('Expected browser client to initialize');
  }
  identify('user_a');

  harness.setMonotonic(preResetAt);
  const oldFetch = globalThis.fetch('https://app.example/account/slow-fetch');
  const oldXhr = new FakeXmlHttpRequest();
  oldXhr.open('GET', 'https://app.example/account/slow-xhr');
  oldXhr.send();

  harness.setMonotonic(resetAt);
  resetUser();
  identify('user_b');
  await resolveFetch('https://app.example/account/slow-fetch');
  await oldFetch;
  oldXhr.complete(200);

  if (lifecycle) {
    window.history.pushState({}, '', '/orders');
    window.history.pushState({}, '', '/account');
  }

  harness.setMonotonic(postResetAt);
  const newFetch = globalThis.fetch('https://app.example/account/new-fetch');
  const newXhr = new FakeXmlHttpRequest();
  newXhr.open('GET', 'https://app.example/account/new-xhr');
  newXhr.send();
  webVitalCallbacks.get('LCP')?.(webVital('LCP', preResetAt));
  webVitalCallbacks.get('FCP')?.(webVital('FCP', preResetAt));
  webVitalCallbacks.get('TTFB')?.(webVital('TTFB', preResetAt));
  webVitalCallbacks.get('INP')?.(webVital('INP', preResetAt));
  webVitalCallbacks.get('INP')?.(webVital('INP', postResetAt + 10));
  webVitalCallbacks.get('CLS')?.(webVital('CLS', preResetAt));
  webVitalCallbacks.get('CLS')?.(webVital('CLS', postResetAt + 10));
  FakePerformanceObserver.observers
    .get('longtask')
    ?.emit([
      performanceEntry('old-long-task', 'longtask', preResetAt, 75),
      performanceEntry('new-long-task', 'longtask', postResetAt + 10, 75),
    ]);
  FakePerformanceObserver.observers
    .get('resource')
    ?.emit([
      performanceEntry('https://app.example/account/old-resource.png', 'resource', preResetAt),
      performanceEntry(
        'https://app.example/account/new-resource.png',
        'resource',
        postResetAt + 10,
      ),
    ]);
  harness.runNavigationTimers();
  await resolveFetch('https://app.example/account/new-fetch');
  await newFetch;
  newXhr.complete(200);
  await flush();

  const events = harness.envelopes.flatMap((envelope) =>
    envelope.items.map((item) => item.payload),
  );
  const networkUrls = events
    .filter((event) => event.type === 'network')
    .map((event) => event.payload.request.url);
  const eventNames = events.map((event) => event.name);
  const currentSignals = events.filter(
    (event) =>
      (event.type === 'network' || event.type === 'performance') &&
      (event.type !== 'network' || event.payload.request.url.includes('new-')),
  );

  return {
    events,
    networkUrls,
    eventNames,
    interactionTimes: performanceTimes(events, 'interactionTime'),
    largestShiftTimes: performanceTimes(events, 'largestShiftTime'),
    longTaskTimes: performanceTimes(events, 'startTime'),
    currentSignals,
    currentAnonymousId: harness.client.getContext().user?.anonymousId,
    currentSessionId: harness.client.getContext().session?.id,
  };
}

function performanceTimes(events: SpectroEvent[], key: string): number[] {
  return events.flatMap((event) => {
    if (event.type !== 'performance') return [];
    const value = event.payload.attribution?.[key];
    return typeof value === 'number' ? [value] : [];
  });
}

describe('resetUser delayed-capture isolation', () => {
  beforeEach(() => {
    fetchResolvers.clear();
    FakePerformanceObserver.observers.clear();
  });

  afterEach(() => {
    destroy();
    fetchResolvers.clear();
    FakePerformanceObserver.observers.clear();
    vi.unstubAllGlobals();
  });

  it('drops old same-URL and route-return callbacks with lifecycle enabled', async () => {
    const result = await runResetIsolationScenario(true, 100, 10, 200);

    expect(result.networkUrls).not.toContain('https://app.example/account/slow-fetch');
    expect(result.networkUrls).not.toContain('https://app.example/account/slow-xhr');
    expect(result.networkUrls).toContain('https://app.example/account/new-fetch');
    expect(result.networkUrls).toContain('https://app.example/account/new-xhr');
    expect(result.networkUrls).not.toContain('https://app.example/account/old-resource.png');
    expect(result.networkUrls).toContain('https://app.example/account/new-resource.png');
    expect(result.eventNames).not.toContain('navigation_timing');
    expect(result.eventNames).not.toContain('web_vital_lcp');
    expect(result.eventNames).not.toContain('web_vital_fcp');
    expect(result.eventNames).not.toContain('web_vital_ttfb');
    expect(result.interactionTimes).toEqual([210]);
    expect(result.largestShiftTimes).toEqual([210]);
    expect(result.longTaskTimes).toEqual([210]);
    expect(result.currentSignals.length).toBeGreaterThan(0);
    expect(
      result.currentSignals.map((event) => ({
        user: event.context.user,
        sessionId: event.context.session?.id,
      })),
    ).toEqual(
      result.currentSignals.map(() => ({
        user: { anonymousId: result.currentAnonymousId, id: 'user_b' },
        sessionId: result.currentSessionId,
      })),
    );
    expect(JSON.stringify(result.currentSignals)).not.toContain('user_a');
  });

  it('drops old callbacks with lifecycle disabled', async () => {
    const result = await runResetIsolationScenario(false, 100, 10, 200);

    expect(result.networkUrls).not.toContain('https://app.example/account/slow-fetch');
    expect(result.networkUrls).not.toContain('https://app.example/account/slow-xhr');
    expect(result.networkUrls).toContain('https://app.example/account/new-fetch');
    expect(result.networkUrls).toContain('https://app.example/account/new-xhr');
    expect(result.networkUrls).not.toContain('https://app.example/account/old-resource.png');
    expect(result.networkUrls).toContain('https://app.example/account/new-resource.png');
    expect(result.eventNames).not.toContain('navigation_timing');
    expect(result.eventNames).not.toContain('web_vital_lcp');
    expect(result.eventNames).not.toContain('web_vital_fcp');
    expect(result.eventNames).not.toContain('web_vital_ttfb');
    expect(result.interactionTimes).toEqual([210]);
    expect(result.largestShiftTimes).toEqual([210]);
    expect(result.longTaskTimes).toEqual([210]);
    expect(result.currentSignals.length).toBeGreaterThan(0);
    expect(result.currentSignals.map((event) => event.context.user)).toEqual(
      result.currentSignals.map(() => ({
        anonymousId: result.currentAnonymousId,
        id: 'user_b',
      })),
    );
    expect(JSON.stringify(result.currentSignals)).not.toContain('user_a');
  });

  it('isolates same-millisecond mocked clocks deterministically for fetch and xhr', async () => {
    const result = await runResetIsolationScenario(true, 0, 0, 0);

    expect(result.networkUrls).not.toContain('https://app.example/account/slow-fetch');
    expect(result.networkUrls).not.toContain('https://app.example/account/slow-xhr');
    expect(result.networkUrls).toContain('https://app.example/account/new-fetch');
    expect(result.networkUrls).toContain('https://app.example/account/new-xhr');
    expect(result.networkUrls).not.toContain('https://app.example/account/old-resource.png');
    expect(result.networkUrls).toContain('https://app.example/account/new-resource.png');
    expect(result.interactionTimes).toEqual([10]);
    expect(result.largestShiftTimes).toEqual([10]);
    expect(result.longTaskTimes).toEqual([10]);
  });

  it('rejects cumulative CLS windows spanning resetUser while keeping post-reset windows', async () => {
    const harness = installBrowser(true);
    if (harness.client === undefined) {
      throw new Error('Expected browser client to initialize');
    }
    identify('user_a');

    harness.setMonotonic(100);
    resetUser();
    identify('user_b');

    const spanningWindow: CLSMetricWithAttribution = {
      ...baseMetric('CLS', 260),
      name: 'CLS',
      value: 0.3,
      delta: 0.2,
      rating: 'poor',
      id: 'metric-cls-spanning',
      entries: [layoutShiftEntry(40, 0.1), layoutShiftEntry(260, 0.2)],
      attribution: { largestShiftTime: 260, largestShiftValue: 0.2 },
    };
    const emptyEntriesCls: CLSMetricWithAttribution = {
      ...baseMetric('CLS', 265),
      name: 'CLS',
      value: 0.15,
      delta: 0.15,
      rating: 'needs-improvement',
      id: 'metric-cls-empty-entries',
      entries: [],
      attribution: { largestShiftTime: 265, largestShiftValue: 0.15 },
    };
    const postResetWindow: CLSMetricWithAttribution = {
      ...baseMetric('CLS', 290),
      name: 'CLS',
      value: 0.25,
      delta: 0.25,
      rating: 'needs-improvement',
      id: 'metric-cls-post-reset',
      entries: [layoutShiftEntry(270, 0.1), layoutShiftEntry(290, 0.15)],
      attribution: { largestShiftTime: 290, largestShiftValue: 0.15 },
    };

    harness.setMonotonic(300);
    webVitalCallbacks.get('CLS')?.(spanningWindow);
    webVitalCallbacks.get('CLS')?.(emptyEntriesCls);
    webVitalCallbacks.get('CLS')?.(postResetWindow);
    await flush();

    const clsEvents = harness.envelopes
      .flatMap((envelope) => envelope.items.map((item) => item.payload))
      .filter(
        (event): event is Extract<SpectroEvent, { type: 'performance' }> =>
          event.type === 'performance' && event.payload.metric === 'cls',
      );

    expect(clsEvents).toHaveLength(1);
    expect(clsEvents[0]?.payload.value).toBe(0.25);
    expect(clsEvents[0]?.payload.attribution?.metricId).toBe('metric-cls-post-reset');
    expect(clsEvents[0]?.payload.attribution?.largestShiftTime).toBe(290);
    expect(clsEvents[0]?.context.user).toMatchObject({
      anonymousId: harness.client.getContext().user?.anonymousId,
      id: 'user_b',
    });
    expect(clsEvents[0]?.context.session?.id).toBe(harness.client.getContext().session?.id);
    expect(JSON.stringify(clsEvents)).not.toContain('user_a');
  });
});
