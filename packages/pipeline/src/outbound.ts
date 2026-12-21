import { lookup as dnsLookup } from 'node:dns';
import { createHmac } from 'node:crypto';
import https from 'node:https';
import { isIP } from 'node:net';

export type OutboundFailureCode =
  | 'invalid_destination'
  | 'private_address'
  | 'dns_failed'
  | 'timeout'
  | 'response_too_large'
  | 'redirect_rejected'
  | 'redirect_cross_origin'
  | 'transport_failed';

export class OutboundDeliveryError extends Error {
  constructor(
    readonly code: OutboundFailureCode,
    readonly retryable: boolean,
  ) {
    super(code);
    this.name = 'OutboundDeliveryError';
  }
}

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type AddressResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

function ipv4Bytes(address: string): number[] | undefined {
  if (isIP(address) !== 4) return undefined;
  return address.split('.').map(Number);
}

function ipv6Bytes(address: string): number[] | undefined {
  if (isIP(address) !== 6 || address.includes('%')) return undefined;
  const halves = address.split('::');
  if (halves.length > 2) return undefined;
  const parseGroups = (value: string, isTail: boolean): number[] | undefined => {
    if (value === '') return [];
    const parts = value.split(':');
    const groups: number[] = [];
    for (const [index, part] of parts.entries()) {
      if (part.includes('.')) {
        if (index !== parts.length - 1) return undefined;
        const ipv4 = ipv4Bytes(part);
        if (ipv4 === undefined) return undefined;
        groups.push((ipv4[0]! << 8) | ipv4[1]!, (ipv4[2]! << 8) | ipv4[3]!);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return undefined;
        groups.push(Number.parseInt(part, 16));
      }
    }
    if (!isTail && value.endsWith(':')) return undefined;
    return groups;
  };
  const head = parseGroups(halves[0] ?? '', false);
  const tail = parseGroups(halves[1] ?? '', true);
  if (head === undefined || tail === undefined) return undefined;
  const missing = 8 - head.length - tail.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) {
    return undefined;
  }
  const groups = [...head, ...Array.from({ length: missing }, () => 0), ...tail];
  const bytes: number[] = [];
  for (const group of groups) bytes.push(group >> 8, group & 0xff);
  return bytes.length === 16 ? bytes : undefined;
}

function inIpv4Range(bytes: readonly number[], base: readonly number[], bits: number): boolean {
  const remaining = 32 - bits;
  const value = bytes.reduce((result, byte) => result * 256 + byte, 0);
  const start = base.reduce((result, byte) => result * 256 + byte, 0);
  const size = 2 ** remaining;
  return value >= start && value < start + size;
}

function publicIpv4(address: string): boolean {
  const bytes = ipv4Bytes(address);
  if (bytes === undefined) return false;
  const blocked: Array<readonly [string, number]> = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.31.196.0', 24],
    ['192.52.193.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['192.175.48.0', 24],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ];
  return !blocked.some(([base, bits]) => inIpv4Range(bytes, base.split('.').map(Number), bits));
}

function matchesIpv6Prefix(
  bytes: readonly number[],
  base: readonly number[],
  bits: number,
): boolean {
  const fullBytes = Math.floor(bits / 8);
  for (let index = 0; index < fullBytes; index += 1) {
    if (bytes[index] !== base[index]) return false;
  }
  if (bits % 8 === 0) return true;
  const mask = 0xff << (8 - (bits % 8));
  return ((bytes[fullBytes] ?? 0) & mask) === ((base[fullBytes] ?? 0) & mask);
}

function publicIpv6(address: string): boolean {
  const bytes = ipv6Bytes(address);
  if (bytes === undefined) return false;
  const zero = Array.from({ length: 16 }, () => 0);
  const prefix = (hex: string, bits: number): readonly [number[], number] => [
    ipv6Bytes(hex) ?? zero,
    bits,
  ];
  const blocked = [
    prefix('::', 128),
    prefix('::1', 128),
    prefix('::', 96),
    prefix('::ffff:0:0', 96),
    prefix('64:ff9b::', 96),
    prefix('64:ff9b:1::', 48),
    prefix('100::', 64),
    prefix('2001::', 32),
    prefix('2001:2::', 48),
    prefix('2001:db8::', 32),
    prefix('2001:10::', 28),
    prefix('2001:20::', 28),
    prefix('2002::', 16),
    prefix('fc00::', 7),
    prefix('fe80::', 10),
    prefix('ff00::', 8),
  ] as const;
  if (blocked.some(([base, bits]) => matchesIpv6Prefix(bytes, base, bits))) {
    // IPv4-mapped public addresses are also rejected: allowing them would make
    // policy depend on a downstream NAT implementation rather than this boundary.
    return false;
  }
  return true;
}

export function isPublicIpAddress(address: string): boolean {
  const normalized =
    address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
  return isIP(normalized) === 4 ? publicIpv4(normalized) : publicIpv6(normalized);
}

const defaultResolver: AddressResolver = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) reject(new OutboundDeliveryError('dns_failed', true));
      else
        resolve(
          addresses.flatMap((entry) =>
            entry.family === 4 || entry.family === 6
              ? [{ address: entry.address, family: entry.family }]
              : [],
          ),
        );
    });
  });

export function normalizeHttpsDestination(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OutboundDeliveryError('invalid_destination', false);
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    url.hostname.length === 0
  ) {
    throw new OutboundDeliveryError('invalid_destination', false);
  }
  return url;
}

export async function resolvePublicAddresses(
  hostname: string,
  resolver: AddressResolver = defaultResolver,
): Promise<readonly ResolvedAddress[]> {
  const normalized =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  let addresses: readonly ResolvedAddress[];
  try {
    addresses =
      isIP(normalized) === 0
        ? await resolver(normalized)
        : [{ address: normalized, family: isIP(normalized) as 4 | 6 }];
  } catch (error) {
    if (error instanceof OutboundDeliveryError) throw error;
    throw new OutboundDeliveryError('dns_failed', true);
  }
  if (
    addresses.length === 0 ||
    addresses.length > 32 ||
    addresses.some((entry) => !isPublicIpAddress(entry.address))
  ) {
    throw new OutboundDeliveryError('private_address', false);
  }
  return addresses;
}

export function signWebhookBody(secret: string, timestamp: string, body: string): string {
  if (!/^\d{1,12}$/.test(timestamp) || Buffer.byteLength(body) > 32_768) {
    throw new Error('Webhook signing input is outside its bounds.');
  }
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`, 'utf8').digest('hex')}`;
}

export interface OutboundRequest {
  readonly url: URL;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly address: ResolvedAddress;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export interface OutboundResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
}

export type OutboundTransport = (request: OutboundRequest) => Promise<OutboundResponse>;

const httpsTransport: OutboundTransport = (input) =>
  new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: OutboundDeliveryError): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const request = https.request(
      input.url,
      {
        method: 'POST',
        headers: input.headers,
        lookup: (_hostname, _options, callback) => {
          callback(null, input.address.address, input.address.family);
        },
        servername: input.url.hostname.replace(/^\[|\]$/g, ''),
        signal: input.signal,
      },
      (response) => {
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.byteLength;
          if (bytes > 16_384) {
            request.destroy(new OutboundDeliveryError('response_too_large', false));
          }
        });
        response.on('error', () => fail(new OutboundDeliveryError('transport_failed', true)));
        response.on('end', () => {
          if (settled) return;
          clearTimeout(totalTimer);
          settled = true;
          resolve({ status: response.statusCode ?? 0, headers: response.headers });
        });
      },
    );
    const totalTimer = setTimeout(() => {
      request.destroy(new OutboundDeliveryError('timeout', true));
    }, input.timeoutMs);
    totalTimer.unref();
    request.on('socket', (socket) => {
      const connectTimer = setTimeout(
        () => {
          request.destroy(new OutboundDeliveryError('timeout', true));
        },
        Math.min(input.timeoutMs, 5_000),
      );
      connectTimer.unref();
      socket.once('connect', () => clearTimeout(connectTimer));
    });
    request.setTimeout(input.timeoutMs, () => {
      request.destroy(new OutboundDeliveryError('timeout', true));
    });
    request.on('error', (error) => {
      clearTimeout(totalTimer);
      fail(
        error instanceof OutboundDeliveryError
          ? error
          : new OutboundDeliveryError('transport_failed', true),
      );
    });
    request.on('finish', () => {
      // The total timer remains active until headers and the bounded response end.
    });
    request.end(input.body);
  });

function remainingDeadlineMs(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new OutboundDeliveryError('timeout', true);
  return remaining;
}

async function withinDeadline<T>(operation: () => Promise<T>, deadline: number): Promise<T> {
  const remaining = remainingDeadlineMs(deadline);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new OutboundDeliveryError('timeout', true)), remaining);
    timer.unref();
  });
  try {
    return await Promise.race([operation(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function redirectLocation(response: OutboundResponse): string | undefined {
  const location = response.headers.location;
  return typeof location === 'string' ? location : location?.[0];
}

export async function sendOutboundJson(input: {
  readonly destination: string;
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signingSecret?: string;
  readonly timestamp?: string;
  readonly deliveryId: string;
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly allowCrossOriginSignature?: boolean;
  readonly resolver?: AddressResolver;
  readonly transport?: OutboundTransport;
}): Promise<OutboundResponse> {
  if (Buffer.byteLength(input.body, 'utf8') > 32_768) {
    throw new OutboundDeliveryError('invalid_destination', false);
  }
  const timeoutMs = input.timeoutMs ?? 10_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
    throw new OutboundDeliveryError('invalid_destination', false);
  }
  const timestamp = input.timestamp ?? String(Math.floor(Date.now() / 1_000));
  let url = normalizeHttpsDestination(input.destination);
  const deadline = Date.now() + timeoutMs;
  const abortController = new AbortController();
  const deadlineTimer = setTimeout(() => abortController.abort(), timeoutMs);
  deadlineTimer.unref();
  const originalOrigin = url.origin;
  const transport = input.transport ?? httpsTransport;
  const maxRedirects = input.maxRedirects ?? 0;
  try {
    for (let redirect = 0; redirect <= maxRedirects; redirect += 1) {
      if (url.origin !== originalOrigin && !input.allowCrossOriginSignature) {
        throw new OutboundDeliveryError('redirect_cross_origin', false);
      }
      // DNS consumes the same deadline as every later redirect and transport.
      // oxlint-disable-next-line no-await-in-loop -- every redirect target is resolved and validated before the next request.
      const addresses = await withinDeadline(
        () => resolvePublicAddresses(url.hostname, input.resolver),
        deadline,
      );
      const address = addresses[0];
      if (address === undefined) throw new OutboundDeliveryError('private_address', false);
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(input.body, 'utf8')),
        'user-agent': 'Spectro-Alerts/1',
        'x-spectro-delivery-id': input.deliveryId,
        ...input.headers,
      };
      if (input.signingSecret !== undefined) {
        headers['x-spectro-timestamp'] = timestamp;
        headers['x-spectro-signature'] = signWebhookBody(
          input.signingSecret,
          timestamp,
          input.body,
        );
      }
      // Each attempt uses one resolver result and the request lookup callback is
      // pinned to it. A later DNS answer cannot silently select another address.
      // oxlint-disable-next-line no-await-in-loop -- redirects are bounded and revalidated sequentially.
      const response = await withinDeadline(
        () =>
          transport({
            url,
            body: input.body,
            headers,
            address,
            timeoutMs: remainingDeadlineMs(deadline),
            signal: abortController.signal,
          }),
        deadline,
      );
      if (response.status < 300 || response.status >= 400) return response;
      const location = redirectLocation(response);
      if (location === undefined || redirect === maxRedirects) {
        throw new OutboundDeliveryError('redirect_rejected', false);
      }
      url = normalizeHttpsDestination(new URL(location, url).href);
    }
    throw new OutboundDeliveryError('redirect_rejected', false);
  } finally {
    clearTimeout(deadlineTimer);
  }
}
