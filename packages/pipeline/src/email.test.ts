import { once } from 'node:events';
import { createServer, type LookupFunction, type Server, type Socket } from 'node:net';
import tls from 'node:tls';

import { afterEach, describe, expect, it } from 'vitest';

import {
  createSmtpEmailDeliveryPortFromEnv,
  SmtpEmailDeliveryPort,
  SmtpTimeoutError,
} from './email.js';

const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgRIsCm621NZQdWsDh
rJ9TA8mnZNL7akxWIsNwVxVWYvqhRANCAARiRTic1piHw+TzOmPIECAnygXart0d
Nq/Uawk+QoI7o90h8jj6Cg1xDfE1WnWvDKkz0nB82tnnuULMGnxxu9H9
-----END PRIVATE KEY-----`;
const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIBeDCCAR6gAwIBAgIUdA9GP/HzXsZR5UfIaZ9b02Jh5PgwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIyMTA2MzEyM1oXDTM2MTIxODA2
MzEyM1owFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEYkU4nNaYh8Pk8zpjyBAgJ8oF2q7dHTav1GsJPkKCO6PdIfI4+goNcQ3x
NVp1rwypM9JwfNrZ57lCzBp8cbvR/aNOMEwwHQYDVR0OBBYEFMDL1M7V7r6cJW9T
ZUH8H59bv62OMA8GA1UdEwEB/wQFMAMBAf8wGgYDVR0RBBMwEYIJbG9jYWxob3N0
hwR/AAABMAoGCCqGSM49BAMCA0gAMEUCIQCPzIIRM6OCIcMrZ5vtW0U8lv1mqZro
43Mv6G5wgLfRSwIge9wJfxNohK5/14xy0FRUZ1XV1XgzGcVlT0zY+u5s3AU=
-----END CERTIFICATE-----`;

const servers = new Set<Server>();
const sockets = new Set<Socket>();
const ports = new Set<SmtpEmailDeliveryPort>();

function trackSocket<T extends Socket>(socket: T): T {
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
  return socket;
}

function trackPort(port: SmtpEmailDeliveryPort): SmtpEmailDeliveryPort {
  ports.add(port);
  return port;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for SMTP test condition.');
    // oxlint-disable-next-line no-await-in-loop -- short deterministic poll for local test state.
    await delay(5);
  }
}

async function listen(server: Server): Promise<number> {
  servers.add(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing SMTP test port');
  return address.port;
}

afterEach(async () => {
  await Promise.all([...ports].map((port) => port.close().catch(() => undefined)));
  ports.clear();
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await Promise.all(
    [...servers].map(async (server) => {
      server.close();
      await once(server, 'close').catch(() => undefined);
      servers.delete(server);
    }),
  );
});

async function localSmtpServer(): Promise<{ readonly port: number; readonly messages: string[] }> {
  const messages: string[] = [];
  const server = createServer((rawSocket: Socket) => {
    const socket = trackSocket(rawSocket);
    socket.on('error', () => undefined);
    socket.write('220 localhost ESMTP test\r\n');
    let buffer = '';
    let receivingData = false;
    let data = '';
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (receivingData) {
        data += chunk.toString('utf8');
        if (data.includes('\r\n.\r\n')) {
          messages.push(data.replace(/\r\n\.\r\n$/, ''));
          data = '';
          receivingData = false;
          buffer = '';
          socket.write('250 2.0.0 queued\r\n');
        }
        return;
      }
      let newline = buffer.indexOf('\r\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 2);
        if (/^(EHLO|HELO)/i.test(line)) socket.write('250-localhost\r\n250 PIPELINING\r\n');
        else if (/^(MAIL FROM|RCPT TO)/i.test(line)) socket.write('250 2.1.0 ok\r\n');
        else if (/^DATA/i.test(line)) {
          receivingData = true;
          data = '';
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (/^QUIT/i.test(line)) socket.end('221 2.0.0 bye\r\n');
        else socket.write('250 ok\r\n');
        newline = buffer.indexOf('\r\n');
      }
    });
  });
  const port = await listen(server);
  return { port, messages };
}

type SmtpTestMode =
  | 'normal'
  | 'trickle'
  | 'delayed'
  | 'stall-greeting'
  | 'stall-final'
  | 'auth-stall'
  | 'starttls-stall'
  | 'starttls-self-signed';

interface SmtpTestServer {
  readonly port: number;
  readonly commands: string[];
  readonly commandsByConnection: string[][];
  readonly messages: string[];
  readonly connections: number;
  readonly closedConnections: number;
  readonly startTlsBytes: () => number;
  readonly startTlsFirstByte: () => number | undefined;
  readonly securedBytes: () => number;
}

async function startSmtpTestServer(input: {
  readonly mode?: SmtpTestMode;
  readonly connectionModes?: readonly SmtpTestMode[];
  readonly finalDelayMs?: number;
}): Promise<SmtpTestServer> {
  const defaultMode = input.mode ?? 'normal';
  const connectionModes = input.connectionModes;
  const finalDelayMs = input.finalDelayMs ?? 0;
  const secureContext = tls.createSecureContext({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT });
  const commands: string[] = [];
  const commandsByConnection: string[][] = [];
  const messages: string[] = [];
  let connectionCount = 0;
  let closedCount = 0;
  let startTlsBytes = 0;
  let startTlsFirstByte: number | undefined;
  let securedBytes = 0;
  const timers = new Set<NodeJS.Timeout>();

  const server = createServer((rawSocket: Socket) => {
    const socket = trackSocket(rawSocket);
    const connectionIndex = connectionCount;
    connectionCount += 1;
    const connectionCommands: string[] = [];
    commandsByConnection.push(connectionCommands);
    const mode = connectionModes?.[connectionIndex] ?? defaultMode;
    socket.on('error', () => undefined);
    socket.once('close', () => {
      closedCount += 1;
    });
    if (mode === 'stall-greeting') return;
    socket.write('220 localhost ESMTP test\r\n');
    let buffer = '';
    let receivingData = false;
    let data = '';
    let authStep = 0;

    const writeLine = (line: string): void => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };

    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('utf8');
      if (receivingData) {
        data += chunk.toString('utf8');
        if (data.includes('\r\n.\r\n')) {
          messages.push(data.replace(/\r\n\.\r\n$/, ''));
          data = '';
          receivingData = false;
          buffer = '';
          if (mode === 'delayed') {
            const timer = setTimeout(() => {
              timers.delete(timer);
              writeLine('250 2.0.0 queued');
            }, finalDelayMs);
            timers.add(timer);
            timer.unref();
          } else if (mode !== 'stall-final') {
            writeLine('250 2.0.0 queued');
          }
        }
        return;
      }
      let newline = buffer.indexOf('\r\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 2);
        commands.push(line);
        connectionCommands.push(line);
        if (authStep > 0) {
          if (authStep === 1) {
            authStep = 2;
            writeLine('334 UGFzc3dvcmQ6');
          } else {
            authStep = 3;
          }
        } else if (/^(EHLO|HELO)/i.test(line)) {
          if (mode === 'trickle') {
            writeLine('250-localhost');
            const interval = setInterval(() => {
              if (!socket.destroyed) socket.write('250-trickle\r\n');
            }, 10);
            timers.add(interval);
            interval.unref();
            socket.once('close', () => {
              clearInterval(interval);
              timers.delete(interval);
            });
          } else if (mode === 'auth-stall') {
            writeLine('250-localhost');
            writeLine('250 AUTH LOGIN');
          } else if (mode === 'starttls-stall' || mode === 'starttls-self-signed') {
            writeLine('250-localhost');
            writeLine('250 STARTTLS');
          } else {
            writeLine('250-localhost');
            writeLine('250 PIPELINING');
          }
        } else if (/^AUTH /i.test(line)) {
          authStep = 1;
          writeLine('334 VXNlcm5hbWU6');
        } else if (/^STARTTLS/i.test(line)) {
          if (mode === 'starttls-stall') {
            writeLine('220 2.0.0 Ready to start TLS');
            socket.removeListener('data', onData);
            socket.on('data', (nextChunk: Buffer) => {
              startTlsBytes += nextChunk.length;
              startTlsFirstByte ??= nextChunk[0];
            });
          } else if (mode === 'starttls-self-signed') {
            socket.removeListener('data', onData);
            socket.write('220 2.0.0 Ready to start TLS\r\n', () => {
              const secured = new tls.TLSSocket(socket, { isServer: true, secureContext });
              trackSocket(secured);
              secured.on('error', () => undefined);
              secured.on('data', (nextChunk: Buffer) => {
                securedBytes += nextChunk.length;
              });
            });
          }
          return;
        } else if (/^(MAIL FROM|RCPT TO)/i.test(line)) {
          writeLine('250 2.1.0 ok');
        } else if (/^DATA/i.test(line)) {
          receivingData = true;
          data = '';
          writeLine('354 End data with <CR><LF>.<CR><LF>');
        } else if (/^QUIT/i.test(line)) {
          socket.end('221 2.0.0 bye\r\n');
        } else {
          writeLine('250 ok');
        }
        newline = buffer.indexOf('\r\n');
      }
    };
    socket.on('data', onData);
  });
  const port = await listen(server);
  return {
    port,
    commands,
    commandsByConnection,
    messages,
    get connections() {
      return connectionCount;
    },
    get closedConnections() {
      return closedCount;
    },
    startTlsBytes: () => startTlsBytes,
    startTlsFirstByte: () => startTlsFirstByte,
    securedBytes: () => securedBytes,
  };
}

interface SilentTestServer {
  readonly port: number;
  readonly connections: number;
  readonly closedConnections: number;
}

async function startSilentTcpServer(): Promise<SilentTestServer> {
  let connections = 0;
  let closedConnections = 0;
  const server = createServer((rawSocket: Socket) => {
    const socket = trackSocket(rawSocket);
    connections += 1;
    socket.on('error', () => undefined);
    socket.on('data', () => undefined);
    socket.once('close', () => {
      closedConnections += 1;
    });
  });
  const port = await listen(server);
  return {
    port,
    get connections() {
      return connections;
    },
    get closedConnections() {
      return closedConnections;
    },
  };
}

async function startSelfSignedTlsServer(): Promise<{
  readonly port: number;
  readonly commands: string[];
  readonly messages: string[];
}> {
  const commands: string[] = [];
  const messages: string[] = [];
  const server = tls.createServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, (socket) => {
    trackSocket(socket);
    socket.on('error', () => undefined);
    socket.write('220 localhost ESMTP test\r\n');
    socket.on('data', (chunk: Buffer) => {
      commands.push(chunk.toString('utf8').trim());
    });
  });
  server.on('connection', (socket) => {
    trackSocket(socket);
    socket.on('error', () => undefined);
  });
  server.on('tlsClientError', () => undefined);
  const port = await listen(server);
  return { port, commands, messages };
}

function endpoint(port: number) {
  return {
    host: '127.0.0.1',
    port,
    secure: false,
    requireTls: false,
    from: 'alerts@spectro.test',
  } as const;
}

async function sendFailure(port: SmtpEmailDeliveryPort): Promise<unknown> {
  return port
    .send({ to: 'person@example.test', subject: 'Deadline test', text: 'bounded test body' })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
}

describe('SMTP EmailDeliveryPort', () => {
  it('normalizes blank Compose optionals, applies port defaults, and omits blank credentials', async () => {
    const minimal = {
      SPECTRO_SMTP_HOST: 'smtp.example.test',
      SPECTRO_EMAIL_FROM: 'alerts@spectro.test',
      SPECTRO_SMTP_PORT: '',
      SPECTRO_SMTP_SECURE: '',
      SPECTRO_SMTP_REQUIRE_TLS: '',
      SPECTRO_SMTP_USERNAME: '',
      SPECTRO_SMTP_PASSWORD: '',
      SPECTRO_SMTP_TOTAL_TIMEOUT_MS: '',
    };
    const defaultPort = createSmtpEmailDeliveryPortFromEnv(minimal);
    expect(defaultPort).toBeDefined();
    await defaultPort?.close();
    const implicitTls = createSmtpEmailDeliveryPortFromEnv({
      ...minimal,
      SPECTRO_SMTP_SECURE: 'true',
    });
    expect(implicitTls).toBeDefined();
    await implicitTls?.close();

    const smtp = await localSmtpServer();
    const port = createSmtpEmailDeliveryPortFromEnv({
      ...minimal,
      SPECTRO_SMTP_HOST: '127.0.0.1',
      SPECTRO_SMTP_PORT: String(smtp.port),
      SPECTRO_SMTP_REQUIRE_TLS: 'false',
    });
    expect(port).toBeDefined();
    if (port === undefined) throw new Error('SMTP adapter was not configured');
    await port.send({ to: 'person@example.test', subject: 'Minimal configuration', text: 'test' });
    await port.close();
    expect(smtp.messages).toHaveLength(1);
  });

  it('rejects invalid transaction timeout bounds and partial timeout configuration', async () => {
    const base = endpoint(25);
    expect(() => new SmtpEmailDeliveryPort({ ...base, totalTimeoutMs: 99 })).toThrow('bounds');
    expect(() => new SmtpEmailDeliveryPort({ ...base, totalTimeoutMs: 30_001 })).toThrow('bounds');
    expect(() => new SmtpEmailDeliveryPort({ ...base, totalTimeoutMs: Number.NaN })).toThrow(
      'bounds',
    );
    expect(() => new SmtpEmailDeliveryPort({ ...base, maxConnections: 0 })).toThrow('bounds');
    expect(() => new SmtpEmailDeliveryPort({ ...base, maxConnections: 11 })).toThrow('bounds');
    expect(() =>
      createSmtpEmailDeliveryPortFromEnv({
        SPECTRO_SMTP_HOST: 'smtp.example.test',
        SPECTRO_EMAIL_FROM: 'alerts@spectro.test',
        SPECTRO_SMTP_TOTAL_TIMEOUT_MS: '30001',
      }),
    ).toThrow('bounds');
    expect(() =>
      createSmtpEmailDeliveryPortFromEnv({ SPECTRO_SMTP_TOTAL_TIMEOUT_MS: '1000' }),
    ).toThrow('requires SPECTRO_SMTP_HOST');
    const configured = createSmtpEmailDeliveryPortFromEnv({
      SPECTRO_SMTP_HOST: 'smtp.example.test',
      SPECTRO_EMAIL_FROM: 'alerts@spectro.test',
      SPECTRO_SMTP_TOTAL_TIMEOUT_MS: '30000',
    });
    expect(configured).toBeDefined();
    await configured?.close();
  });

  it('delivers through a real local SMTP exchange with bounded text and closes cleanly', async () => {
    const smtp = await localSmtpServer();
    const port = trackPort(new SmtpEmailDeliveryPort(endpoint(smtp.port)));
    await port.send({
      to: 'invitee@example.test',
      subject: 'Workspace invitation',
      text: 'Single-use test link: https://console.test/app/invite#token=synthetic-only',
    });
    await port.close();
    expect(smtp.messages).toHaveLength(1);
    expect(smtp.messages[0]).toContain('Subject: Workspace invitation');
    expect(smtp.messages[0]).toContain('synthetic-only');
  });

  it('rejects header injection and oversized messages before contacting SMTP', async () => {
    const port = trackPort(
      new SmtpEmailDeliveryPort({
        host: '127.0.0.1',
        port: 25,
        secure: false,
        requireTls: false,
        from: 'alerts@spectro.test',
      }),
    );
    await expect(
      port.send({
        to: 'person@example.test',
        subject: 'bad\r\nBcc: other@example.test',
        text: 'x',
      }),
    ).rejects.toThrow('bounds');
    await expect(
      port.send({ to: 'person@example.test', subject: 'valid', text: 'x'.repeat(32_769) }),
    ).rejects.toThrow('bounds');
    await port.close();
  });

  it('aborts a trickling SMTP response at the total deadline without late DATA', async () => {
    const smtp = await startSmtpTestServer({ mode: 'trickle' });
    const port = trackPort(
      new SmtpEmailDeliveryPort({ ...endpoint(smtp.port), totalTimeoutMs: 400 }),
    );
    const startedAt = Date.now();
    const failure = await sendFailure(port);
    const elapsed = Date.now() - startedAt;
    expect(failure).toBeInstanceOf(SmtpTimeoutError);
    if (!(failure instanceof SmtpTimeoutError)) throw new Error('Expected SmtpTimeoutError');
    expect(failure.code).toBe('ETIMEDOUT');
    expect(failure.message).toBe('SMTP transaction timed out');
    expect(elapsed).toBeGreaterThanOrEqual(300);
    expect(elapsed).toBeLessThan(1_500);
    await waitFor(() => smtp.connections === 1 && smtp.closedConnections === 1);
    expect(smtp.commands.some((line) => /^EHLO /i.test(line))).toBe(true);
    expect(smtp.commands.some((line) => /^(MAIL FROM|RCPT TO|DATA)/i.test(line))).toBe(false);
    expect(smtp.messages).toHaveLength(0);
    const commandsAtTimeout = [...smtp.commands];
    await delay(120);
    expect(smtp.commands).toEqual(commandsAtTimeout);
    expect(smtp.messages).toHaveLength(0);
    await port.close();
  });

  it('keeps concurrent sends isolated when another SMTP connection times out', async () => {
    const smtp = await startSmtpTestServer({ connectionModes: ['trickle', 'normal'] });
    const port = trackPort(
      new SmtpEmailDeliveryPort({
        ...endpoint(smtp.port),
        totalTimeoutMs: 600,
        maxConnections: 2,
      }),
    );
    let firstSettled = false;
    let firstFailure: unknown;
    const first = port
      .send({ to: 'first@example.test', subject: 'Trickled', text: 'never delivered' })
      .then(
        () => {
          firstSettled = true;
        },
        (error: unknown) => {
          firstSettled = true;
          firstFailure = error;
        },
      );
    await waitFor(() => smtp.commands.some((line) => /^EHLO /i.test(line)));
    await port.send({ to: 'second@example.test', subject: 'Healthy', text: 'delivered' });
    expect(firstSettled).toBe(false);
    await first;
    expect(firstFailure).toBeInstanceOf(SmtpTimeoutError);
    expect(smtp.messages).toHaveLength(1);
    expect(smtp.messages[0]).toContain('Subject: Healthy');
    expect(smtp.messages[0]).not.toContain('Trickled');
    await waitFor(() => smtp.closedConnections === 2);
    await delay(80);
    expect(smtp.messages).toHaveLength(1);
  });

  it('counts queue wait toward the total deadline', async () => {
    const smtp = await startSmtpTestServer({
      connectionModes: ['delayed', 'trickle'],
      finalDelayMs: 400,
    });
    const port = trackPort(
      new SmtpEmailDeliveryPort({
        ...endpoint(smtp.port),
        totalTimeoutMs: 600,
        maxConnections: 1,
      }),
    );
    const first = port.send({ to: 'first@example.test', subject: 'First', text: 'first body' });
    await waitFor(() => smtp.commands.some((line) => /^DATA\b/i.test(line)));
    const queuedStartedAt = Date.now();
    const second = port.send({
      to: 'second@example.test',
      subject: 'Second',
      text: 'second body',
    });
    await expect(first).resolves.toBeUndefined();
    const secondFailure = await second.then(
      () => undefined,
      (error: unknown) => error,
    );
    const queuedElapsed = Date.now() - queuedStartedAt;
    expect(secondFailure).toBeInstanceOf(SmtpTimeoutError);
    expect(queuedElapsed).toBeGreaterThanOrEqual(450);
    expect(queuedElapsed).toBeLessThan(850);
    expect(smtp.connections).toBe(2);
    await waitFor(() => smtp.closedConnections === 2);
    expect(smtp.messages).toHaveLength(1);
    expect(smtp.messages[0]).toContain('Subject: First');
    await delay(80);
    expect(smtp.messages).toHaveLength(1);
  });

  it('close aborts in-flight and queued SMTP sends promptly without late DATA', async () => {
    const smtp = await startSmtpTestServer({ mode: 'trickle' });
    const port = trackPort(
      new SmtpEmailDeliveryPort({
        ...endpoint(smtp.port),
        totalTimeoutMs: 5_000,
        maxConnections: 1,
      }),
    );
    let firstFailure: unknown;
    let secondFailure: unknown;
    const first = port
      .send({ to: 'first@example.test', subject: 'In flight', text: 'never delivered' })
      .then(
        () => undefined,
        (error: unknown) => {
          firstFailure = error;
        },
      );
    await waitFor(() => smtp.commands.some((line) => /^EHLO /i.test(line)));
    const second = port
      .send({ to: 'second@example.test', subject: 'Queued', text: 'never delivered' })
      .then(
        () => undefined,
        (error: unknown) => {
          secondFailure = error;
        },
      );
    await delay(20);
    expect(smtp.connections).toBe(1);
    const startedAt = Date.now();
    const closing = port.close();
    await Promise.all([first, second]);
    await closing;
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(firstFailure).toBeInstanceOf(Error);
    expect(secondFailure).toBeInstanceOf(Error);
    if (!(firstFailure instanceof Error) || !(secondFailure instanceof Error)) {
      throw new Error('Expected closed delivery errors');
    }
    expect(firstFailure.message).toBe('SMTP delivery port is closed.');
    expect(secondFailure.message).toBe('SMTP delivery port is closed.');
    await waitFor(() => smtp.closedConnections === 1);
    expect(smtp.connections).toBe(1);
    expect(smtp.commands.some((line) => /^(MAIL FROM|RCPT TO|DATA)/i.test(line))).toBe(false);
    const commandsAtClose = [...smtp.commands];
    await delay(100);
    expect(smtp.commands).toEqual(commandsAtClose);
    expect(smtp.messages).toHaveLength(0);
    await expect(
      port.send({ to: 'person@example.test', subject: 'After close', text: 'rejected' }),
    ).rejects.toThrow('SMTP delivery port is closed.');
    await expect(port.close()).resolves.toBeUndefined();
  });

  it('rejects a send racing close synchronously before any connection or late delivery', async () => {
    const smtp = await startSmtpTestServer({ mode: 'delayed', finalDelayMs: 2_000 });
    const port = trackPort(
      new SmtpEmailDeliveryPort({
        ...endpoint(smtp.port),
        totalTimeoutMs: 5_000,
      }),
    );
    const startedAt = Date.now();
    const pending = port.send({
      to: 'race@example.test',
      subject: 'Synchronous close race',
      text: 'must not be delivered',
    });
    const closing = port.close();
    const failure = await pending.then(
      () => undefined,
      (error: unknown) => error,
    );
    await closing;
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(failure).toBeInstanceOf(Error);
    if (!(failure instanceof Error)) throw new Error('Expected closed delivery error');
    expect(failure.message).toBe('SMTP delivery port is closed.');
    expect(smtp.connections).toBe(0);
    expect(smtp.commands).toHaveLength(0);
    expect(smtp.messages).toHaveLength(0);
    await delay(120);
    expect(smtp.connections).toBe(0);
    expect(smtp.commands).toHaveLength(0);
    expect(smtp.messages).toHaveLength(0);
  });

  it('enforces the total deadline while the server withholds its greeting', async () => {
    const silent = await startSilentTcpServer();
    const port = trackPort(
      new SmtpEmailDeliveryPort({ ...endpoint(silent.port), totalTimeoutMs: 250 }),
    );
    const startedAt = Date.now();
    const failure = await sendFailure(port);
    const elapsed = Date.now() - startedAt;
    expect(failure).toBeInstanceOf(SmtpTimeoutError);
    expect(elapsed).toBeGreaterThanOrEqual(200);
    expect(elapsed).toBeLessThan(900);
    await waitFor(() => silent.connections === 1 && silent.closedConnections === 1);
  });

  it('enforces the total deadline during DNS resolution and ignores a late lookup answer', async () => {
    const silent = await startSilentTcpServer();
    let releaseLookup!: () => void;
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let lookupFinished = false;
    const lookup: LookupFunction = (_hostname, _options, callback) => {
      void lookupGate.then(() => {
        lookupFinished = true;
        callback(null, '127.0.0.1', 4);
      });
    };
    const port = trackPort(
      new SmtpEmailDeliveryPort({
        ...endpoint(silent.port),
        host: 'smtp.test.invalid',
        lookup,
        totalTimeoutMs: 200,
      }),
    );
    const startedAt = Date.now();
    const failure = await sendFailure(port);
    const elapsed = Date.now() - startedAt;
    expect(failure).toBeInstanceOf(SmtpTimeoutError);
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(900);
    expect(lookupFinished).toBe(false);
    releaseLookup();
    await waitFor(() => lookupFinished);
    await delay(80);
    expect(silent.connections).toBe(0);
  });

  it('enforces the total deadline during the implicit TLS handshake', async () => {
    const silent = await startSilentTcpServer();
    const port = trackPort(
      new SmtpEmailDeliveryPort({
        ...endpoint(silent.port),
        secure: true,
        requireTls: true,
        totalTimeoutMs: 250,
      }),
    );
    const startedAt = Date.now();
    const failure = await sendFailure(port);
    expect(failure).toBeInstanceOf(SmtpTimeoutError);
    expect(Date.now() - startedAt).toBeLessThan(900);
    await waitFor(() => silent.connections === 1 && silent.closedConnections === 1);
  });

  it('enforces the total deadline during the STARTTLS upgrade', async () => {
    const smtp = await startSmtpTestServer({ mode: 'starttls-stall' });
    const port = trackPort(
      new SmtpEmailDeliveryPort({
        ...endpoint(smtp.port),
        requireTls: true,
        totalTimeoutMs: 250,
      }),
    );
    const startedAt = Date.now();
    const failure = await sendFailure(port);
    expect(failure).toBeInstanceOf(SmtpTimeoutError);
    expect(Date.now() - startedAt).toBeLessThan(900);
    await waitFor(() => smtp.closedConnections === 1);
    expect(smtp.commands.some((line) => /^EHLO /i.test(line))).toBe(true);
    expect(smtp.commands.some((line) => /^STARTTLS$/i.test(line))).toBe(true);
    expect(smtp.commands.some((line) => /^(MAIL FROM|RCPT TO|DATA)/i.test(line))).toBe(false);
    expect(smtp.startTlsBytes()).toBeGreaterThan(0);
    expect(smtp.startTlsFirstByte()).toBe(0x16);
    expect(smtp.messages).toHaveLength(0);
  });

  it('enforces the total deadline during authentication without exposing credentials', async () => {
    const smtp = await startSmtpTestServer({ mode: 'auth-stall' });
    const port = trackPort(
      new SmtpEmailDeliveryPort({
        ...endpoint(smtp.port),
        username: 'synthetic-user',
        password: 'synthetic-secret',
        totalTimeoutMs: 300,
      }),
    );
    const startedAt = Date.now();
    const failure = await sendFailure(port);
    expect(failure).toBeInstanceOf(SmtpTimeoutError);
    if (!(failure instanceof SmtpTimeoutError)) throw new Error('Expected SmtpTimeoutError');
    expect(failure.message).not.toContain('synthetic-user');
    expect(failure.message).not.toContain('synthetic-secret');
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    await waitFor(() => smtp.closedConnections === 1);
    expect(smtp.commands.some((line) => /^AUTH LOGIN$/i.test(line))).toBe(true);
    expect(smtp.commands.some((line) => /^(MAIL FROM|RCPT TO|DATA)/i.test(line))).toBe(false);
    expect(smtp.messages).toHaveLength(0);
  });

  it('enforces the total deadline through DATA and the final SMTP response', async () => {
    const smtp = await startSmtpTestServer({ mode: 'stall-final' });
    const port = trackPort(
      new SmtpEmailDeliveryPort({ ...endpoint(smtp.port), totalTimeoutMs: 300 }),
    );
    const startedAt = Date.now();
    const failure = await sendFailure(port);
    expect(failure).toBeInstanceOf(SmtpTimeoutError);
    expect(Date.now() - startedAt).toBeLessThan(1_200);
    await waitFor(() => smtp.closedConnections === 1);
    expect(smtp.commands.some((line) => /^DATA\b/i.test(line))).toBe(true);
    expect(smtp.commands.some((line) => /^QUIT\b/i.test(line))).toBe(false);
    expect(smtp.messages).toHaveLength(1);
    const commandsAtTimeout = [...smtp.commands];
    await delay(100);
    expect(smtp.commands).toEqual(commandsAtTimeout);
    expect(smtp.messages).toHaveLength(1);
  });

  it('rejects an untrusted implicit TLS certificate without sending mail', async () => {
    const smtp = await startSelfSignedTlsServer();
    const port = trackPort(
      new SmtpEmailDeliveryPort({
        ...endpoint(smtp.port),
        secure: true,
        requireTls: true,
        totalTimeoutMs: 2_000,
      }),
    );
    const startedAt = Date.now();
    const failure = await sendFailure(port);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(SmtpTimeoutError);
    if (!(failure instanceof Error)) throw new Error('Expected TLS verification error');
    expect(failure.message).toMatch(/self-signed|certificate/i);
    expect(Date.now() - startedAt).toBeLessThan(1_500);
    expect(smtp.commands).toHaveLength(0);
    expect(smtp.messages).toHaveLength(0);
  });

  it('rejects an untrusted STARTTLS certificate without sending mail', async () => {
    const smtp = await startSmtpTestServer({ mode: 'starttls-self-signed' });
    const port = trackPort(
      new SmtpEmailDeliveryPort({
        ...endpoint(smtp.port),
        requireTls: true,
        totalTimeoutMs: 2_000,
      }),
    );
    const startedAt = Date.now();
    const failure = await sendFailure(port);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(SmtpTimeoutError);
    if (!(failure instanceof Error)) throw new Error('Expected TLS verification error');
    expect(failure.message).toMatch(/self-signed|certificate|TLS/i);
    expect(Date.now() - startedAt).toBeLessThan(1_500);
    expect(smtp.commands.some((line) => /^STARTTLS$/i.test(line))).toBe(true);
    expect(smtp.commands.some((line) => /^(MAIL FROM|RCPT TO|DATA)/i.test(line))).toBe(false);
    expect(smtp.securedBytes()).toBe(0);
    expect(smtp.messages).toHaveLength(0);
  });
});
