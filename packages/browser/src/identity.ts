import { normalizeProperties } from '@spectro/core';
import {
  serializedByteLength,
  type JSONObject,
  type JSONValue,
  type UserContext,
} from '@spectro/protocol';
import { v7 as uuidv7 } from 'uuid';

export const MAX_USER_TRAITS_BYTES = 4_096;
const IDENTITY_STORAGE_VERSION = 1;
const ANONYMOUS_ID_PATTERN =
  /^anon_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export interface BrowserIdentityOptions {
  storage?: 'session' | 'memory';
  userTraitAllowlist?: readonly string[];
}

interface BrowserIdentityConfiguration extends BrowserIdentityOptions {
  projectId: string;
  environment: string;
  initialUser?: UserContext;
  report: (error: unknown) => void;
  idFactory?: () => string;
}

interface Identification {
  changed: boolean;
  context: UserContext;
  traits: JSONObject;
}

export class BrowserIdentity {
  readonly #storageKey: string;
  readonly #storageScope: 'session' | 'memory';
  readonly #allowlist: readonly string[];
  readonly #report: (error: unknown) => void;
  readonly #idFactory: () => string;
  #anonymousId: string;
  #userId: string | undefined;
  #traits: JSONObject = {};
  #identificationSnapshot: string | undefined;

  constructor(options: BrowserIdentityConfiguration) {
    if (
      options.storage !== undefined &&
      options.storage !== 'session' &&
      options.storage !== 'memory'
    ) {
      throw new TypeError("Spectro identity storage must be 'session' or 'memory'");
    }
    this.#storageKey = `spectro.identity.v${IDENTITY_STORAGE_VERSION}:${options.projectId}:${options.environment}`;
    this.#storageScope = options.storage ?? 'session';
    this.#allowlist = [...new Set(options.userTraitAllowlist ?? [])].slice(0, 100);
    this.#report = options.report;
    this.#idFactory = options.idFactory ?? (() => `anon_${uuidv7()}`);
    this.#anonymousId = this.#readAnonymousId() ?? this.#idFactory();
    this.#writeAnonymousId();
    if (options.initialUser !== undefined) this.#restoreInitialUser(options.initialUser);
  }

  context(): UserContext {
    const traits = this.#allowedTraits();
    return {
      anonymousId: this.#anonymousId,
      ...(this.#userId === undefined ? {} : { id: this.#userId }),
      ...(Object.keys(traits).length === 0 ? {} : { traits }),
    };
  }

  identify(userId: string, traits: JSONObject = {}): Identification | undefined {
    try {
      const normalizedId = normalizeUserId(userId);
      const normalizedTraits = normalizeTraits(traits);
      const snapshot = stableSnapshot(normalizedId, normalizedTraits);
      const changed = snapshot !== this.#identificationSnapshot;
      this.#userId = normalizedId;
      this.#traits = normalizedTraits;
      this.#identificationSnapshot = snapshot;
      return { changed, context: this.context(), traits: normalizedTraits };
    } catch (error) {
      this.#report(error);
      return undefined;
    }
  }

  reset(): UserContext {
    this.#userId = undefined;
    this.#traits = {};
    this.#identificationSnapshot = undefined;
    this.#anonymousId = this.#idFactory();
    this.#writeAnonymousId();
    return this.context();
  }

  #allowedTraits(): JSONObject {
    return Object.fromEntries(
      this.#allowlist.flatMap((key) => {
        const value = this.#traits[key];
        return value === undefined ? [] : [[key, value]];
      }),
    );
  }

  #readAnonymousId(): string | undefined {
    if (this.#storageScope === 'memory') return undefined;
    try {
      const stored = window.sessionStorage.getItem(this.#storageKey);
      return stored !== null && ANONYMOUS_ID_PATTERN.test(stored) ? stored : undefined;
    } catch {
      return undefined;
    }
  }

  #writeAnonymousId(): void {
    if (this.#storageScope === 'memory') return;
    try {
      window.sessionStorage.setItem(this.#storageKey, this.#anonymousId);
    } catch {
      // Memory identity remains valid when Web Storage is blocked or unavailable.
    }
  }

  #restoreInitialUser(user: UserContext): void {
    try {
      const traits = normalizeTraits(user.traits ?? {});
      this.#userId = user.id === undefined ? undefined : normalizeUserId(user.id);
      this.#traits = traits;
    } catch (error) {
      this.#report(error);
    }
  }
}

function normalizeUserId(userId: string): string {
  if (typeof userId !== 'string') throw new TypeError('Spectro userId must be a string');
  const normalized = userId.trim();
  if (normalized.length === 0 || normalized.length > 256) {
    throw new TypeError('Spectro userId must contain between 1 and 256 characters');
  }
  return normalized;
}

function normalizeTraits(traits: JSONObject): JSONObject {
  const normalized = normalizeProperties(traits);
  if (serializedByteLength(normalized) > MAX_USER_TRAITS_BYTES) {
    throw new TypeError(`Spectro user traits exceed the ${MAX_USER_TRAITS_BYTES}-byte limit`);
  }
  return normalized;
}

function stableSnapshot(userId: string, traits: JSONObject): string {
  return JSON.stringify({ id: userId, traits: sortJson(traits) });
}

function sortJson(value: JSONValue): JSONValue {
  if (Array.isArray(value)) return value.map(sortJson);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(sortedEntries(value).map(([key, child]) => [key, sortJson(child)]));
}

function sortedEntries(value: JSONObject): Array<[string, JSONValue]> {
  const sorted: Array<[string, JSONValue]> = [];
  for (const entry of Object.entries(value)) {
    let index = 0;
    while (index < sorted.length && (sorted[index]?.[0] ?? '') < entry[0]) index += 1;
    sorted.splice(index, 0, entry);
  }
  return sorted;
}
