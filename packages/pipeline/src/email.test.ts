import { createServer, type Server, type Socket } from 'node:net';
import { once } from 'node:events';

import { afterEach, describe, expect, it } from 'vitest';

import { createSmtpEmailDeliveryPortFromEnv, SmtpEmailDeliveryPort } from './email.js';

const servers = new Set<Server>();
afterEach(async () => {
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
  const server = createServer((socket: Socket) => {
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
  servers.add(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing SMTP test port');
  return { port: address.port, messages };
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

  it('delivers through a real local SMTP exchange with bounded text and closes cleanly', async () => {
    const smtp = await localSmtpServer();
    const port = new SmtpEmailDeliveryPort({
      host: '127.0.0.1',
      port: smtp.port,
      secure: false,
      requireTls: false,
      from: 'alerts@spectro.test',
    });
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
    const port = new SmtpEmailDeliveryPort({
      host: '127.0.0.1',
      port: 25,
      secure: false,
      requireTls: false,
      from: 'alerts@spectro.test',
    });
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
});
