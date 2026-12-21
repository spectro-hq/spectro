import net, { isIP, type LookupFunction, type Socket } from 'node:net';
import tls from 'node:tls';

import nodemailer, { type Transporter } from 'nodemailer';

export interface EmailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Transactional email boundary shared by alerts and workspace invitations. */
export interface EmailDeliveryPort {
  send(message: EmailMessage): Promise<void>;
}

export class SmtpTimeoutError extends Error {
  readonly code = 'ETIMEDOUT';

  constructor() {
    super('SMTP transaction timed out');
    this.name = 'SmtpTimeoutError';
  }
}

export interface SmtpEmailDeliveryPortOptions {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly requireTls: boolean;
  readonly from: string;
  readonly username?: string;
  readonly password?: string;
  readonly totalTimeoutMs?: number;
  readonly maxConnections?: number;
  readonly lookup?: LookupFunction;
}

interface SmtpQueueEntry {
  readonly deadline: number;
  readonly grant: () => void;
  readonly reject: (error: Error) => void;
  timer: NodeJS.Timeout | undefined;
}

interface SmtpTransaction {
  readonly abort: (error: Error) => void;
}

const DEFAULT_TOTAL_TIMEOUT_MS = 20_000;
const MAX_TOTAL_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_CONNECTIONS = 2;
const MAX_MAX_CONNECTIONS = 10;
const CONNECTION_TIMEOUT_MS = 10_000;
const GREETING_TIMEOUT_MS = 10_000;
const SOCKET_TIMEOUT_MS = 15_000;
const DNS_TIMEOUT_MS = 10_000;

function validAddress(value: string): boolean {
  return (
    value.length <= 320 &&
    !value.includes('\r') &&
    !value.includes('\n') &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
  );
}

function remainingDeadlineMs(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new SmtpTimeoutError();
  return remaining;
}

export class SmtpEmailDeliveryPort implements EmailDeliveryPort {
  readonly #options: SmtpEmailDeliveryPortOptions;
  readonly #totalTimeoutMs: number;
  readonly #maxConnections: number;
  readonly #queue: SmtpQueueEntry[] = [];
  readonly #transactions = new Set<SmtpTransaction>();
  readonly #pendingSends = new Set<Promise<void>>();
  #activeCount = 0;
  #closed = false;
  #closePromise: Promise<void> | undefined;

  constructor(input: SmtpEmailDeliveryPortOptions) {
    if (!validAddress(input.from)) throw new Error('SPECTRO_EMAIL_FROM must be an email address.');
    if (
      input.host.length === 0 ||
      input.host.length > 253 ||
      !Number.isInteger(input.port) ||
      input.port < 1 ||
      input.port > 65_535
    ) {
      throw new Error('The SMTP endpoint is invalid.');
    }
    this.#totalTimeoutMs = input.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
    this.#maxConnections = input.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    if (
      !Number.isInteger(this.#totalTimeoutMs) ||
      this.#totalTimeoutMs < 100 ||
      this.#totalTimeoutMs > MAX_TOTAL_TIMEOUT_MS ||
      !Number.isInteger(this.#maxConnections) ||
      this.#maxConnections < 1 ||
      this.#maxConnections > MAX_MAX_CONNECTIONS
    ) {
      throw new Error('The SMTP transaction bounds are invalid.');
    }
    // One total deadline stays well below the default 60-second delivery lease so a
    // slow or trickling server cannot outlive its claim and be sent by another worker.
    this.#options = input;
  }

  async send(message: EmailMessage): Promise<void> {
    if (!validAddress(message.to)) throw new Error('The email recipient is invalid.');
    if (
      message.subject.length === 0 ||
      message.subject.length > 200 ||
      /[\r\n]/.test(message.subject) ||
      Buffer.byteLength(message.text, 'utf8') > 32_768
    ) {
      throw new Error('The transactional email is outside its bounds.');
    }
    if (this.#closed) throw new Error('SMTP delivery port is closed.');
    const task = this.#send(message, Date.now() + this.#totalTimeoutMs);
    this.#pendingSends.add(task);
    try {
      await task;
    } finally {
      this.#pendingSends.delete(task);
    }
  }

  async #send(message: EmailMessage, deadline: number): Promise<void> {
    await this.#acquire(deadline);
    try {
      // close() may run synchronously after send() while await #acquire() is
      // yielding even though the slot is already granted. Re-check before any
      // connection is opened, and keep the slot release in this finally path.
      if (this.#closed) throw new Error('SMTP delivery port is closed.');
      await this.#sendWithConnection(message, deadline);
    } finally {
      this.#release();
    }
  }

  async #acquire(deadline: number): Promise<void> {
    if (this.#closed) throw new Error('SMTP delivery port is closed.');
    remainingDeadlineMs(deadline);
    if (this.#activeCount < this.#maxConnections) {
      this.#activeCount += 1;
      return;
    }
    return new Promise((resolve, reject) => {
      const entry: SmtpQueueEntry = {
        deadline,
        grant: () => {
          if (entry.timer !== undefined) clearTimeout(entry.timer);
          try {
            remainingDeadlineMs(deadline);
            this.#activeCount += 1;
            resolve();
          } catch (error) {
            reject(error instanceof Error ? error : new SmtpTimeoutError());
          }
        },
        reject: (error) => {
          if (entry.timer !== undefined) clearTimeout(entry.timer);
          reject(error);
        },
        timer: undefined,
      };
      entry.timer = setTimeout(() => {
        const index = this.#queue.indexOf(entry);
        if (index >= 0) this.#queue.splice(index, 1);
        entry.reject(new SmtpTimeoutError());
      }, remainingDeadlineMs(deadline));
      entry.timer.unref();
      this.#queue.push(entry);
    });
  }

  #release(): void {
    this.#activeCount = Math.max(0, this.#activeCount - 1);
    if (this.#closed) return;
    while (this.#activeCount < this.#maxConnections) {
      const next = this.#queue.shift();
      if (next === undefined) break;
      next.grant();
    }
  }

  async #sendWithConnection(message: EmailMessage, deadline: number): Promise<void> {
    const remaining = remainingDeadlineMs(deadline);
    const host = this.#options.host;
    const port = this.#options.port;
    const lookup = this.#options.lookup;
    const servername = isIP(host) === 0 ? host : undefined;
    const socket: Socket = this.#options.secure
      ? tls.connect({
          host,
          port,
          rejectUnauthorized: true,
          ...(servername === undefined ? {} : { servername }),
          ...(lookup === undefined ? {} : { lookup }),
        })
      : net.connect({
          host,
          port,
          ...(lookup === undefined ? {} : { lookup }),
        });
    // Keep an error listener through teardown so an aborted socket never becomes
    // an uncaught error between Nodemailer lifecycle stages.
    socket.on('error', () => undefined);
    const socketClosed = new Promise<void>((resolve) => {
      socket.once('close', () => resolve());
    });
    let transport: Transporter | undefined;
    let failure: Error | undefined;
    let finished = false;
    let rejectStop!: (error: Error) => void;
    const stop = new Promise<never>((_resolve, reject) => {
      rejectStop = reject;
    });
    // Avoid an unhandled rejection if the stop signal loses the race or is never observed.
    stop.catch(() => undefined);
    const abort = (error: Error): void => {
      if (failure !== undefined || finished) return;
      failure = error;
      transport?.close();
      // Destroying the socket aborts every in-flight phase. The stop signal only
      // makes the caller observe the failure promptly; it never replaces the abort.
      // A distinct socket error lets Nodemailer clear its stage timers without mutating
      // the failure surfaced to callers.
      socket.destroy(new Error('SMTP transaction aborted.'));
      rejectStop(error);
    };
    const transaction: SmtpTransaction = { abort };
    this.#transactions.add(transaction);
    const timer = setTimeout(() => abort(new SmtpTimeoutError()), remaining);
    timer.unref();
    try {
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          const connectedEvent = this.#options.secure ? 'secureConnect' : 'connect';
          const cleanup = (): void => {
            socket.removeListener(connectedEvent, onConnect);
            socket.removeListener('error', onError);
            socket.removeListener('close', onClose);
          };
          const onConnect = (): void => {
            cleanup();
            resolve();
          };
          const onError = (error: Error): void => {
            cleanup();
            reject(error);
          };
          const onClose = (): void => {
            cleanup();
            reject(new Error('SMTP connection closed before it was established.'));
          };
          socket.once(connectedEvent, onConnect);
          socket.once('error', onError);
          socket.once('close', onClose);
        }),
        stop,
      ]);
      remainingDeadlineMs(deadline);
      transport = nodemailer.createTransport({
        connection: socket,
        secured: this.#options.secure,
        secure: this.#options.secure,
        requireTLS: this.#options.requireTls,
        host,
        port,
        ...(servername === undefined ? {} : { servername }),
        tls: { rejectUnauthorized: true },
        connectionTimeout: CONNECTION_TIMEOUT_MS,
        greetingTimeout: GREETING_TIMEOUT_MS,
        socketTimeout: SOCKET_TIMEOUT_MS,
        dnsTimeout: DNS_TIMEOUT_MS,
        ...(this.#options.username === undefined
          ? {}
          : { auth: { user: this.#options.username, pass: this.#options.password ?? '' } }),
        disableFileAccess: true,
        disableUrlAccess: true,
      });
      const sending = transport.sendMail({
        from: this.#options.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        ...(message.headers === undefined ? {} : { headers: message.headers }),
        disableFileAccess: true,
        disableUrlAccess: true,
      });
      sending.catch(() => undefined);
      await Promise.race([sending, stop]);
      if (failure !== undefined) throw failure;
      remainingDeadlineMs(deadline);
    } catch (error) {
      if (failure !== undefined) throw failure;
      throw error;
    } finally {
      finished = true;
      clearTimeout(timer);
      this.#transactions.delete(transaction);
      transport?.close();
      socket.destroy();
      await socketClosed;
    }
  }

  async close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closed = true;
    const closedError = new Error('SMTP delivery port is closed.');
    for (const entry of this.#queue.splice(0)) entry.reject(closedError);
    for (const transaction of this.#transactions) transaction.abort(closedError);
    this.#closePromise = Promise.allSettled(this.#pendingSends).then(() => undefined);
    return this.#closePromise;
  }
}

/** Returns undefined only when no email settings are present; partial settings fail closed. */
export function createSmtpEmailDeliveryPortFromEnv(
  environment: NodeJS.ProcessEnv,
): SmtpEmailDeliveryPort | undefined {
  const names = [
    'SPECTRO_SMTP_HOST',
    'SPECTRO_SMTP_PORT',
    'SPECTRO_SMTP_SECURE',
    'SPECTRO_SMTP_REQUIRE_TLS',
    'SPECTRO_SMTP_USERNAME',
    'SPECTRO_SMTP_PASSWORD',
    'SPECTRO_SMTP_TOTAL_TIMEOUT_MS',
    'SPECTRO_EMAIL_FROM',
  ] as const;
  const configured = names.some((name) => environment[name]?.trim());
  if (!configured) return undefined;
  const optional = (name: (typeof names)[number]): string | undefined => {
    const value = environment[name];
    return value !== undefined && value.trim() !== '' ? value : undefined;
  };
  const host = optional('SPECTRO_SMTP_HOST')?.trim();
  const from = optional('SPECTRO_EMAIL_FROM')?.trim();
  if (!host || !from) {
    throw new Error('SMTP email requires SPECTRO_SMTP_HOST and SPECTRO_EMAIL_FROM.');
  }
  const secure = optional('SPECTRO_SMTP_SECURE')?.trim() === 'true';
  const requireTls = optional('SPECTRO_SMTP_REQUIRE_TLS')?.trim() !== 'false';
  const port = Number(optional('SPECTRO_SMTP_PORT')?.trim() ?? (secure ? 465 : 587));
  const totalTimeoutMs = Number(
    optional('SPECTRO_SMTP_TOTAL_TIMEOUT_MS')?.trim() ?? DEFAULT_TOTAL_TIMEOUT_MS,
  );
  const username = optional('SPECTRO_SMTP_USERNAME');
  const password = optional('SPECTRO_SMTP_PASSWORD');
  if ((username === undefined) !== (password === undefined)) {
    throw new Error('SMTP username and password must be configured together.');
  }
  if (environment.NODE_ENV === 'production' && !secure && !requireTls) {
    throw new Error('Production SMTP must use TLS.');
  }
  return new SmtpEmailDeliveryPort({
    host,
    port,
    secure,
    requireTls,
    from,
    totalTimeoutMs,
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
  });
}
