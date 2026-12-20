import type { ErrorPayload, EventContext, PageContext, SpectroEvent } from '@spectro/protocol';

import { SpectroValidationError } from './errors.js';
import { normalizeProperties, normalizeTags } from './normalize.js';

const MAX_URL_LENGTH = 2_048;
const ABSOLUTE_URL_PATTERN = /^([a-z][a-z0-9+.-]*:)\/\/([^/?#]*)([^?#]*)(?:\?[^#]*)?(#.*)?$/iu;

export function sanitizeReturnedEvent(event: SpectroEvent): SpectroEvent {
  const context = sanitizeContext(event.context);
  switch (event.type) {
    case 'custom':
      return {
        ...event,
        context,
        payload: { properties: normalizeProperties(event.payload.properties) },
      };
    case 'performance':
      return {
        ...event,
        context,
        payload: {
          ...event.payload,
          ...(event.payload.attribution === undefined
            ? {}
            : { attribution: normalizeProperties(event.payload.attribution) }),
        },
      };
    case 'network':
      return {
        ...event,
        context,
        payload: {
          ...event.payload,
          request: {
            ...event.payload.request,
            url: requiredUrl(sanitizeHttpUrl(event.payload.request.url), 'network request URL'),
          },
        },
      };
    case 'error':
      return { ...event, context, payload: sanitizeErrorPayload(event.payload) };
    case 'page':
      return {
        ...event,
        context,
        payload: {
          ...event.payload,
          ...(event.payload.from === undefined
            ? {}
            : { from: requiredUrl(sanitizePageUrl(event.payload.from), 'page from URL') }),
          ...(event.payload.to === undefined
            ? {}
            : { to: requiredUrl(sanitizePageUrl(event.payload.to), 'page to URL') }),
        },
      };
    default:
      return { ...event, context };
  }
}

function sanitizeContext(context: EventContext): EventContext {
  return {
    ...context,
    ...(context.user?.traits === undefined
      ? {}
      : {
          user: { ...context.user, traits: normalizeProperties(context.user.traits) },
        }),
    ...(context.tags === undefined ? {} : { tags: normalizeTags(context.tags) }),
    ...(context.page === undefined ? {} : { page: sanitizePageContext(context.page) }),
  };
}

function sanitizePageContext(page: PageContext): PageContext {
  return {
    ...page,
    url: requiredUrl(sanitizePageUrl(page.url), 'page URL'),
    path: sanitizePagePath(page.path),
    ...(page.referrer === undefined
      ? {}
      : { referrer: requiredUrl(sanitizePageUrl(page.referrer), 'page referrer') }),
  };
}

function sanitizeErrorPayload(payload: ErrorPayload): ErrorPayload {
  return {
    ...payload,
    ...(payload.source?.url === undefined
      ? {}
      : {
          source: {
            ...payload.source,
            url: requiredUrl(sanitizeSourceUrl(payload.source.url), 'error source URL'),
          },
        }),
    ...(payload.stack === undefined
      ? {}
      : {
          stack: payload.stack.map((frame) => ({
            ...frame,
            ...(frame.filename === undefined
              ? {}
              : {
                  filename: requiredUrl(sanitizeSourceUrl(frame.filename), 'error stack frame URL'),
                }),
          })),
        }),
  };
}

function sanitizePageUrl(rawUrl: string): string | undefined {
  if (rawUrl === 'about:blank') return rawUrl;
  return sanitizeAbsoluteUrl(rawUrl, true);
}

function sanitizePagePath(rawPath: string): string {
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) {
    throw new SpectroValidationError('beforeSend returned an invalid page path');
  }
  const hashIndex = rawPath.indexOf('#');
  const path = (hashIndex === -1 ? rawPath : rawPath.slice(0, hashIndex)).split('?', 1)[0] ?? '/';
  const hash = hashIndex === -1 ? '' : rawPath.slice(hashIndex);
  return `${path || '/'}${safeHashRoute(hash)}`.slice(0, MAX_URL_LENGTH);
}

function sanitizeHttpUrl(rawUrl: string): string | undefined {
  const sanitized = sanitizeAbsoluteUrl(rawUrl, false);
  return sanitized?.startsWith('http://') || sanitized?.startsWith('https://')
    ? sanitized
    : undefined;
}

function sanitizeAbsoluteUrl(rawUrl: string, preserveHashRoute: boolean): string | undefined {
  const match = ABSOLUTE_URL_PATTERN.exec(rawUrl.trim());
  if (match === null) return undefined;
  const scheme = match[1]?.toLowerCase();
  const authority = match[2];
  if (
    authority === undefined ||
    (scheme !== 'http:' && scheme !== 'https:' && scheme !== 'file:' && scheme !== 'webpack:')
  ) {
    return undefined;
  }
  const safeAuthority = authority.slice(authority.lastIndexOf('@') + 1);
  if (!safeAuthority && (scheme === 'http:' || scheme === 'https:')) return undefined;
  const path = match[3] || '/';
  const hash = preserveHashRoute ? safeHashRoute(match[4] ?? '') : '';
  return `${scheme}//${safeAuthority}${path}${hash}`.slice(0, MAX_URL_LENGTH);
}

function sanitizeSourceUrl(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('/')) return trimmed.split(/[?#]/u, 1)[0]?.slice(0, MAX_URL_LENGTH);
  return sanitizePageUrl(trimmed);
}

function safeHashRoute(hash: string): string {
  if (!hash.startsWith('#/')) return '';
  const queryIndex = hash.indexOf('?');
  return queryIndex === -1 ? hash : hash.slice(0, queryIndex);
}

function requiredUrl(value: string | undefined, field: string): string {
  if (value === undefined || value.length === 0) {
    throw new SpectroValidationError(`beforeSend returned an invalid ${field}`);
  }
  return value;
}
