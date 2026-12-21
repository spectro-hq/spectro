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

function validAddress(value: string): boolean {
  return (
    value.length <= 320 &&
    !value.includes('\r') &&
    !value.includes('\n') &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
  );
}

export class SmtpEmailDeliveryPort implements EmailDeliveryPort {
  readonly #transport: Transporter;
  readonly #from: string;

  constructor(input: {
    readonly host: string;
    readonly port: number;
    readonly secure: boolean;
    readonly requireTls: boolean;
    readonly from: string;
    readonly username?: string;
    readonly password?: string;
    readonly transport?: Transporter;
  }) {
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
    this.#from = input.from;
    this.#transport =
      input.transport ??
      nodemailer.createTransport({
        host: input.host,
        port: input.port,
        secure: input.secure,
        requireTLS: input.requireTls,
        pool: true,
        maxConnections: 2,
        maxMessages: 100,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
        ...(input.username === undefined
          ? {}
          : { auth: { user: input.username, pass: input.password ?? '' } }),
        disableFileAccess: true,
        disableUrlAccess: true,
      });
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
    await this.#transport.sendMail({
      from: this.#from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      ...(message.headers === undefined ? {} : { headers: message.headers }),
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  }

  async close(): Promise<void> {
    this.#transport.close();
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
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
  });
}
