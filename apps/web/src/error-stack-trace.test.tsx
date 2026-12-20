import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';

import { ErrorStackTrace, EventDetail } from './event-detail.js';
import type { EventListItem } from './event-query.js';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...props }: { children?: ReactNode }) => <a {...props}>{children}</a>,
}));

const sampleErrorEvent: EventListItem = {
  event: {
    id: '01994f34-b106-79a3-9865-d835ac0347a9',
    type: 'error',
    name: 'runtime_error',
    version: 1,
    timestamp: 1_789_368_123_456,
    context: {
      sdk: { name: '@spectro/browser', version: '0.1.0' },
      project: { id: 'prj_checkout' },
      environment: 'production',
      release: { version: '1.2.3' },
    },
    payload: {
      mechanism: 'runtime',
      name: 'TypeError',
      message: 'Boom',
      handled: false,
      stack: [
        {
          filename: 'https://shop.example/assets/app.min.js',
          function: 'e',
          line: 1,
          column: 42,
          inApp: true,
        },
        {
          filename: 'https://shop.example/assets/app.min.js',
          function: 't',
          line: 1,
          column: 99,
          inApp: false,
        },
      ],
    },
  },
  processing: {
    version: 2,
    envelopeSentAt: 1_789_368_123_500,
    admittedAt: 1_789_368_123_600,
    processedAt: 1_789_368_124_000,
    errorFingerprint: 'a'.repeat(32),
    fingerprintVersion: 2,
    symbolication: {
      status: 'symbolicated',
      artifactId: 'art_1',
      frames: [
        {
          originalFilename: 'src/checkout/submit.ts',
          originalFunction: 'submitOrder',
          originalLineno: 42,
          originalColno: 5,
          inApp: true,
          mapped: true,
        },
        {
          inApp: false,
          mapped: false,
        },
      ],
    },
  },
};

describe('ErrorStackTrace and EventDetail symbolication views', () => {
  it('defaults to original stack frames with accessible toggle and status badge', () => {
    const markup = renderToStaticMarkup(<ErrorStackTrace event={sampleErrorEvent} />);
    expect(markup).toContain('Symbolicated');
    expect(markup).toContain('aria-pressed="true"');
    expect(markup).toContain('Original');
    expect(markup).toContain('Minified');
    expect(markup).toContain('submitOrder');
    expect(markup).toContain('src/checkout/submit.ts:42:5');
    expect(markup).toContain('Unmapped');
  });

  it('renders partial and missing source map badges honestly', () => {
    const partialMarkup = renderToStaticMarkup(
      <ErrorStackTrace
        event={{
          ...sampleErrorEvent,
          processing: {
            ...sampleErrorEvent.processing,
            fingerprintVersion: 1,
            symbolication: { status: 'partial', artifactId: 'art_1', frames: [] },
          },
        }}
      />,
    );
    expect(partialMarkup).toContain('Partial source map');

    const missingMarkup = renderToStaticMarkup(
      <ErrorStackTrace
        event={{
          ...sampleErrorEvent,
          processing: {
            ...sampleErrorEvent.processing,
            fingerprintVersion: 1,
            symbolication: { status: 'missing_artifact' },
          },
        }}
      />,
    );
    expect(missingMarkup).toContain('Missing source map');
    expect(missingMarkup).toContain('https://shop.example/assets/app.min.js:1:42');
  });

  it('shows fingerprint version in event tab and admitted time in context tab', () => {
    const eventMarkup = renderToStaticMarkup(
      <EventDetail
        event={sampleErrorEvent}
        search={{
          project: 'prj_checkout',
          environment: 'production',
          range: '24h',
          source: 'live',
        }}
        tab="event"
        onTabChange={() => {}}
      />,
    );
    expect(eventMarkup).toContain(`${'a'.repeat(32)} (v2)`);

    const contextMarkup = renderToStaticMarkup(
      <EventDetail
        event={sampleErrorEvent}
        search={{
          project: 'prj_checkout',
          environment: 'production',
          range: '24h',
          source: 'live',
        }}
        tab="context"
        onTabChange={() => {}}
      />,
    );
    expect(contextMarkup).toContain('Admitted');
  });
});
