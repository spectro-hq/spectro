import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export interface EncryptedSecret {
  readonly ciphertext: Buffer;
  readonly nonce: Buffer;
  readonly authenticationTag: Buffer;
  readonly keyVersion: number;
}

function decodeKey(value: string): Buffer {
  const trimmed = value.trim();
  const key = /^[0-9a-fA-F]{64}$/.test(trimmed)
    ? Buffer.from(trimmed, 'hex')
    : Buffer.from(trimmed, 'base64');
  if (key.byteLength !== 32) {
    throw new Error('SPECTRO_ALERT_SECRET_KEY must be a 32-byte base64 or hexadecimal key.');
  }
  return key;
}

/** AES-256-GCM envelope encryption for notification channel secrets. */
export class NotificationSecretBox {
  readonly #key: Buffer;
  readonly keyVersion: number;

  constructor(key: string | Buffer, keyVersion = 1) {
    this.#key = typeof key === 'string' ? decodeKey(key) : Buffer.from(key);
    if (this.#key.byteLength !== 32) throw new Error('A 32-byte notification key is required.');
    if (!Number.isInteger(keyVersion) || keyVersion < 1 || keyVersion > 2_147_483_647) {
      throw new Error('The notification key version is invalid.');
    }
    this.keyVersion = keyVersion;
  }

  static fromEnv(environment: NodeJS.ProcessEnv): NotificationSecretBox {
    const key = environment.SPECTRO_ALERT_SECRET_KEY;
    if (key === undefined || key.trim() === '') {
      throw new Error('SPECTRO_ALERT_SECRET_KEY is required for notification channels.');
    }
    const version = Number(environment.SPECTRO_ALERT_SECRET_KEY_VERSION ?? '1');
    return new NotificationSecretBox(key, version);
  }

  encrypt(plaintext: string, associatedData: string): EncryptedSecret {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce);
    cipher.setAAD(Buffer.from(associatedData, 'utf8'), { plaintextLength: 0 });
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
      ciphertext,
      nonce,
      authenticationTag: cipher.getAuthTag(),
      keyVersion: this.keyVersion,
    };
  }

  decrypt(secret: EncryptedSecret, associatedData: string): string {
    if (secret.nonce.byteLength !== 12 || secret.authenticationTag.byteLength !== 16) {
      throw new Error('The encrypted notification secret is malformed.');
    }
    const decipher = createDecipheriv('aes-256-gcm', this.#key, secret.nonce);
    decipher.setAAD(Buffer.from(associatedData, 'utf8'), { plaintextLength: 0 });
    decipher.setAuthTag(secret.authenticationTag);
    return Buffer.concat([decipher.update(secret.ciphertext), decipher.final()]).toString('utf8');
  }
}
