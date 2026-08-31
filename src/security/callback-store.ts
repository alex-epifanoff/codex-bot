import { createHmac, randomBytes } from "node:crypto";

export interface CallbackBinding {
  readonly ownerUserId: number;
  readonly privateChatId: number;
  readonly messageId: number;
  readonly revision: number;
}

interface CallbackRecord<T> {
  readonly action: T;
  readonly binding: CallbackBinding;
  readonly expiresAtMs: number;
}

export type CallbackTokenErrorCode =
  | "malformed"
  | "unknown_or_replayed"
  | "expired"
  | "binding_mismatch";

export class CallbackTokenError extends Error {
  readonly code: CallbackTokenErrorCode;

  constructor(code: CallbackTokenErrorCode, message: string) {
    super(message);
    this.name = "CallbackTokenError";
    this.code = code;
  }
}

export interface CallbackStoreOptions {
  readonly now?: () => number;
  readonly maxEntries?: number;
  readonly hmacKey?: Uint8Array;
}

const TOKEN_PATTERN = /^c1\.[A-Za-z0-9_-]{22}$/u;

export class CallbackStore<T> {
  readonly #records = new Map<string, CallbackRecord<T>>();
  readonly #now: () => number;
  readonly #maxEntries: number;
  readonly #hmacKey: Uint8Array;

  constructor(options: CallbackStoreOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#maxEntries = options.maxEntries ?? 1_000;
    this.#hmacKey = options.hmacKey === undefined ? randomBytes(32) : new Uint8Array(options.hmacKey);
    if (!Number.isSafeInteger(this.#maxEntries) || this.#maxEntries < 1) {
      throw new TypeError("maxEntries must be a positive safe integer");
    }
    if (this.#hmacKey.byteLength < 32) {
      throw new TypeError("hmacKey must contain at least 32 bytes");
    }
  }

  get size(): number {
    return this.#records.size;
  }

  issue(action: T, binding: CallbackBinding, ttlMs: number): string {
    const token = this.issueBatch([action], binding, ttlMs)[0];
    if (token === undefined) throw new Error("Callback batch did not allocate a token");
    return token;
  }

  /** Preflights capacity and cloning before committing any token in the batch. */
  issueBatch(actions: readonly T[], binding: CallbackBinding, ttlMs: number): string[] {
    assertCallbackBinding(binding);
    if (actions.length === 0) throw new TypeError("Callback batch must not be empty");
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 86_400_000) {
      throw new TypeError("Callback TTL must be between 1 ms and 24 hours");
    }
    this.pruneExpired();
    if (actions.length > this.#maxEntries - this.#records.size) {
      throw new Error("Callback store capacity reached");
    }

    const clonedActions = actions.map((action) => structuredClone(action));
    const allocated: Array<{ readonly token: string; readonly digest: string }> = [];
    const batchDigests = new Set<string>();
    for (let index = 0; index < actions.length; index += 1) {
      let allocation: { readonly token: string; readonly digest: string } | undefined;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const token = `c1.${randomBytes(16).toString("base64url")}`;
        const digest = this.#digest(token);
        if (!this.#records.has(digest) && !batchDigests.has(digest)) {
          allocation = { token, digest };
          batchDigests.add(digest);
          break;
        }
      }
      if (allocation === undefined) throw new Error("Could not allocate a unique callback token");
      allocated.push(allocation);
    }

    const expiresAtMs = this.#now() + ttlMs;
    for (const [index, allocation] of allocated.entries()) {
      const action = clonedActions[index];
      if (action === undefined) throw new Error("Callback batch allocation mismatch");
      this.#records.set(allocation.digest, {
        action,
        binding: { ...binding },
        expiresAtMs,
      });
    }
    return allocated.map((allocation) => allocation.token);
  }

  consume(token: string, binding: CallbackBinding): T {
    assertCallbackBinding(binding);
    if (!TOKEN_PATTERN.test(token)) {
      throw new CallbackTokenError("malformed", "Malformed callback token");
    }
    const digest = this.#digest(token);
    const record = this.#records.get(digest);
    if (record === undefined) {
      throw new CallbackTokenError("unknown_or_replayed", "Unknown, expired, or replayed callback token");
    }

    // Burn before validation so every presented bearer is one-use, including a
    // stale button or a binding mismatch.
    this.#records.delete(digest);
    if (record.expiresAtMs <= this.#now()) {
      throw new CallbackTokenError("expired", "Callback token has expired");
    }
    if (
      record.binding.ownerUserId !== binding.ownerUserId ||
      record.binding.privateChatId !== binding.privateChatId ||
      record.binding.messageId !== binding.messageId ||
      record.binding.revision !== binding.revision
    ) {
      throw new CallbackTokenError("binding_mismatch", "Callback token does not match this chat state");
    }
    this.revokeBinding(binding);
    return structuredClone(record.action);
  }

  /** Revokes a keyboard/menu as a unit without exposing or returning its actions. */
  revokeBinding(binding: CallbackBinding): number {
    assertCallbackBinding(binding);
    let removed = 0;
    for (const [digest, record] of this.#records) {
      if (sameBinding(record.binding, binding)) {
        this.#records.delete(digest);
        removed += 1;
      }
    }
    return removed;
  }

  pruneExpired(): number {
    const now = this.#now();
    let removed = 0;
    for (const [digest, record] of this.#records) {
      if (record.expiresAtMs <= now) {
        this.#records.delete(digest);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.#records.clear();
  }

  #digest(token: string): string {
    return createHmac("sha256", this.#hmacKey).update(token, "utf8").digest("base64url");
  }
}

function sameBinding(left: CallbackBinding, right: CallbackBinding): boolean {
  return (
    left.ownerUserId === right.ownerUserId &&
    left.privateChatId === right.privateChatId &&
    left.messageId === right.messageId &&
    left.revision === right.revision
  );
}

function assertCallbackBinding(binding: CallbackBinding): void {
  for (const [label, value, minimum] of [
    ["ownerUserId", binding.ownerUserId, 1],
    ["privateChatId", binding.privateChatId, 1],
    ["messageId", binding.messageId, 1],
    ["revision", binding.revision, 0],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < minimum) {
      throw new TypeError(`${label} must be a safe integer of at least ${minimum}`);
    }
  }
}
