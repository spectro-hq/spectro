import { serializedByteLength } from '@spectro/protocol';
import type { DurableEventQueue, EventQueueScope, QueuedEventRecord } from '@spectro/types';

const DATABASE_NAME = 'spectro-browser-outbox-v1';
const DATABASE_VERSION = 2;
const OBJECT_STORE_NAME = 'events';
const COOLDOWN_STORE_NAME = 'cooldowns';
const DEFAULT_MAX_EVENTS = 100;
const DEFAULT_MAX_BYTES = 1 * 1_024 * 1_024;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_ATTEMPTS = 8;
const MAX_PERSISTED_RETRY_AFTER_MS = 32 * 24 * 60 * 60 * 1_000 + 5_000;

interface StoredCooldown {
  scope: string;
  retryNotBefore: number;
}

export interface IndexedDbOutboxOptions {
  maxEvents?: number;
  maxBytes?: number;
  ttlMs?: number;
}

interface StoredEvent extends QueuedEventRecord {
  key: string;
  scope: string;
  storedAt: number;
  bytes: number;
}

function scopeKey(scope: EventQueueScope): string {
  return JSON.stringify([scope.projectId, scope.environment]);
}

function boundedLimit(value: number | undefined, fallback: number, maximum: number): number {
  const requested = value ?? fallback;
  if (!Number.isSafeInteger(requested) || requested < 1) {
    throw new Error('IndexedDB outbox limits must be positive safe integers');
  }
  return Math.min(requested, maximum);
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.addEventListener('success', () => resolve(request.result), { once: true });
    request.addEventListener(
      'error',
      () => reject(request.error ?? new Error('IndexedDB request failed')),
      {
        once: true,
      },
    );
  });
}

function transactionResult(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.addEventListener('complete', () => resolve(), { once: true });
    transaction.addEventListener(
      'abort',
      () => reject(transaction.error ?? new Error('IndexedDB transaction aborted')),
      {
        once: true,
      },
    );
    transaction.addEventListener(
      'error',
      () => reject(transaction.error ?? new Error('IndexedDB transaction failed')),
      {
        once: true,
      },
    );
  });
}

async function runTransaction<T>(
  database: IDBDatabase,
  storeName: string,
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => Promise<T>,
): Promise<T> {
  const transaction = database.transaction(storeName, mode);
  const completion = transactionResult(transaction);
  completion.catch(() => undefined);
  const store = transaction.objectStore(storeName);
  const result = await operation(store);
  await completion;
  return result;
}

function ordered<T>(values: readonly T[], compare: (left: T, right: T) => number): T[] {
  const result: T[] = [];
  for (const value of values) {
    let index = 0;
    while (index < result.length) {
      const current = result[index];
      if (current === undefined || compare(current, value) > 0) break;
      index += 1;
    }
    result.splice(index, 0, value);
  }
  return result;
}

export class IndexedDbEventOutbox implements DurableEventQueue {
  readonly #maxEvents: number;
  readonly #maxBytes: number;
  readonly #ttlMs: number;
  readonly #storedAt = new Map<string, number>();
  readonly #lastExpiredCount = new Map<string, number>();
  #database: Promise<IDBDatabase> | undefined;

  constructor(options: IndexedDbOutboxOptions = {}) {
    this.#maxEvents = boundedLimit(options.maxEvents, DEFAULT_MAX_EVENTS, DEFAULT_MAX_EVENTS);
    this.#maxBytes = boundedLimit(options.maxBytes, DEFAULT_MAX_BYTES, DEFAULT_MAX_BYTES);
    this.#ttlMs = boundedLimit(options.ttlMs, DEFAULT_TTL_MS, DEFAULT_TTL_MS);
  }

  getStoredAt(scope: EventQueueScope, eventId: string): number | undefined {
    return this.#storedAt.get(`${scopeKey(scope)}:${eventId}`);
  }

  consumeLastExpiredCount(scope: EventQueueScope): number {
    const key = scopeKey(scope);
    const count = this.#lastExpiredCount.get(key) ?? 0;
    this.#lastExpiredCount.delete(key);
    return count;
  }

  async load(scope: EventQueueScope): Promise<readonly QueuedEventRecord[]> {
    const database = await this.#open();
    const key = scopeKey(scope);
    const { loaded, expiredCount } = await runTransaction(
      database,
      OBJECT_STORE_NAME,
      'readwrite',
      async (store) => {
        const records = (await requestResult(
          store.index('scope').getAll(IDBKeyRange.only(key)),
        )) as StoredEvent[];
        const now = Date.now();
        let expired = 0;
        const valid = records.filter((record) => {
          const isValidUrgent =
            record.priority === 'immediate' &&
            Number.isSafeInteger(record.attempts) &&
            record.attempts >= 0 &&
            record.attempts < MAX_ATTEMPTS;
          if (isValidUrgent && record.storedAt + this.#ttlMs <= now) {
            expired += 1;
            return false;
          }
          return isValidUrgent;
        });
        const validKeys = new Set(valid.map((record) => record.key));
        for (const record of records) {
          if (!validKeys.has(record.key)) {
            store.delete(record.key);
            this.#storedAt.delete(record.key);
          } else {
            this.#storedAt.set(record.key, record.storedAt);
          }
        }
        return {
          loaded: ordered(valid, (left, right) => left.event.timestamp - right.event.timestamp).map(
            ({ event, priority, attempts }) => ({ event, priority, attempts }),
          ),
          expiredCount: expired,
        };
      },
    );
    this.#lastExpiredCount.set(key, expiredCount);
    return loaded;
  }

  async loadRetryNotBefore(scope: EventQueueScope): Promise<number> {
    const database = await this.#open();
    const key = scopeKey(scope);
    return runTransaction(database, COOLDOWN_STORE_NAME, 'readwrite', async (store) => {
      const existing = (await requestResult(store.get(key))) as StoredCooldown | undefined;
      const now = Date.now();
      if (existing === undefined) return 0;
      if (
        typeof existing.retryNotBefore !== 'number' ||
        !Number.isFinite(existing.retryNotBefore) ||
        existing.retryNotBefore <= now
      ) {
        store.delete(key);
        return 0;
      }
      const clamped = Math.min(
        Math.ceil(existing.retryNotBefore),
        now + MAX_PERSISTED_RETRY_AFTER_MS,
      );
      if (clamped !== existing.retryNotBefore) {
        store.put({ scope: key, retryNotBefore: clamped } satisfies StoredCooldown);
      }
      return clamped;
    });
  }

  async saveRetryNotBefore(scope: EventQueueScope, retryNotBefore: number): Promise<void> {
    const database = await this.#open();
    const key = scopeKey(scope);
    await runTransaction(database, COOLDOWN_STORE_NAME, 'readwrite', async (store) => {
      const existing = (await requestResult(store.get(key))) as StoredCooldown | undefined;
      const now = Date.now();
      const existingValid =
        existing !== undefined &&
        typeof existing.retryNotBefore === 'number' &&
        Number.isFinite(existing.retryNotBefore) &&
        existing.retryNotBefore > now
          ? Math.min(Math.ceil(existing.retryNotBefore), now + MAX_PERSISTED_RETRY_AFTER_MS)
          : 0;
      const incomingValid =
        Number.isFinite(retryNotBefore) && retryNotBefore > now
          ? Math.min(Math.ceil(retryNotBefore), now + MAX_PERSISTED_RETRY_AFTER_MS)
          : 0;
      const nextRetryNotBefore = Math.max(existingValid, incomingValid);
      if (nextRetryNotBefore <= now) {
        if (existing !== undefined) store.delete(key);
        return;
      }
      store.put({ scope: key, retryNotBefore: nextRetryNotBefore } satisfies StoredCooldown);
    });
  }

  async clearRetryNotBefore(scope: EventQueueScope): Promise<void> {
    const database = await this.#open();
    const key = scopeKey(scope);
    await runTransaction(database, COOLDOWN_STORE_NAME, 'readwrite', async (store) => {
      const existing = (await requestResult(store.get(key))) as StoredCooldown | undefined;
      if (existing === undefined) return;
      const now = Date.now();
      if (
        typeof existing.retryNotBefore !== 'number' ||
        !Number.isFinite(existing.retryNotBefore) ||
        existing.retryNotBefore <= now
      ) {
        store.delete(key);
      }
    });
  }

  async save(
    scope: EventQueueScope,
    records: readonly QueuedEventRecord[],
    resolveStoredAt?: (eventId: string) => number | undefined,
  ): Promise<number> {
    if (records.length === 0) return 0;
    const database = await this.#open();
    const key = scopeKey(scope);
    return runTransaction(database, OBJECT_STORE_NAME, 'readwrite', async (store) => {
      const existing = (await requestResult(
        store.index('scope').getAll(IDBKeyRange.only(key)),
      )) as StoredEvent[];
      const byKey = new Map(existing.map((record) => [record.key, record]));
      const now = Date.now();

      for (const record of records) {
        const recordKey = `${key}:${record.event.id}`;
        const existingStoredAt = byKey.get(recordKey)?.storedAt;
        const providedStoredAt = resolveStoredAt?.(record.event.id);
        const candidate =
          existingStoredAt !== undefined && providedStoredAt !== undefined
            ? Math.min(existingStoredAt, providedStoredAt)
            : (existingStoredAt ?? providedStoredAt ?? now);
        const storedAt =
          Number.isFinite(candidate) && candidate > 0 ? Math.min(candidate, now) : now;
        byKey.set(recordKey, {
          ...record,
          key: recordKey,
          scope: key,
          storedAt,
          bytes: serializedByteLength(record.event),
        });
      }

      const candidates = ordered(
        [...byKey.values()].filter(
          (record) => record.storedAt + this.#ttlMs > now && record.attempts < MAX_ATTEMPTS,
        ),
        (left, right) => left.storedAt - right.storedAt,
      );
      const retained: StoredEvent[] = [];
      let retainedBytes = 0;
      for (let recordIndex = candidates.length - 1; recordIndex >= 0; recordIndex -= 1) {
        const record = candidates[recordIndex];
        if (record === undefined) continue;
        if (retained.length >= this.#maxEvents || retainedBytes + record.bytes > this.#maxBytes) {
          continue;
        }
        retained.push(record);
        retainedBytes += record.bytes;
      }
      const retainedKeys = new Set(retained.map((record) => record.key));
      for (const record of existing) {
        if (!retainedKeys.has(record.key)) {
          store.delete(record.key);
          this.#storedAt.delete(record.key);
        }
      }
      for (const record of retained) {
        store.put(record);
        this.#storedAt.set(record.key, record.storedAt);
      }
      return Math.max(0, candidates.length - retained.length);
    });
  }

  async remove(scope: EventQueueScope, eventIds: readonly string[]): Promise<void> {
    if (eventIds.length === 0) return;
    const database = await this.#open();
    const key = scopeKey(scope);
    await runTransaction(database, OBJECT_STORE_NAME, 'readwrite', async (store) => {
      for (const eventId of eventIds) {
        const recordKey = `${key}:${eventId}`;
        store.delete(recordKey);
        this.#storedAt.delete(recordKey);
      }
    });
  }

  #open(): Promise<IDBDatabase> {
    if (this.#database !== undefined) return this.#database;
    this.#database = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB is not available'));
        return;
      }
      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      request.addEventListener(
        'upgradeneeded',
        () => {
          const database = request.result;
          if (!database.objectStoreNames.contains(OBJECT_STORE_NAME)) {
            const store = database.createObjectStore(OBJECT_STORE_NAME, { keyPath: 'key' });
            store.createIndex('scope', 'scope', { unique: false });
          }
          if (!database.objectStoreNames.contains(COOLDOWN_STORE_NAME)) {
            database.createObjectStore(COOLDOWN_STORE_NAME, { keyPath: 'scope' });
          }
        },
        { once: true },
      );
      request.addEventListener('success', () => resolve(request.result), { once: true });
      request.addEventListener(
        'error',
        () => reject(request.error ?? new Error('IndexedDB open failed')),
        {
          once: true,
        },
      );
      request.addEventListener('blocked', () => reject(new Error('IndexedDB open was blocked')), {
        once: true,
      });
    });
    this.#database.catch(() => undefined);
    return this.#database;
  }
}
