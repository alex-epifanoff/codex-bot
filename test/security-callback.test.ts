import assert from "node:assert/strict";
import test from "node:test";

import {
  CallbackStore,
  CallbackTokenError,
  type CallbackBinding,
} from "../src/security/callback-store.js";

const binding: CallbackBinding = {
  ownerUserId: 10,
  privateChatId: 20,
  messageId: 30,
  revision: 40,
};

function callbackError(code: CallbackTokenError["code"]): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof CallbackTokenError);
    assert.equal(error.code, code);
    return true;
  };
}

test("issues compact opaque callbacks bound to owner, chat, message, and revision", () => {
  const store = new CallbackStore<{ command: string }>({ hmacKey: new Uint8Array(32).fill(7) });
  const action = { command: "resume" };
  const token = store.issue(action, binding, 1_000);
  action.command = "mutated-after-issue";

  assert.match(token, /^c1\.[A-Za-z0-9_-]{22}$/u);
  assert.ok(Buffer.byteLength(token, "utf8") <= 64);
  assert.equal(store.size, 1);
  assert.deepEqual(store.consume(token, binding), { command: "resume" });
  assert.equal(store.size, 0);
  assert.throws(() => store.consume(token, binding), callbackError("unknown_or_replayed"));
});

test("burns a callback on a binding mismatch", () => {
  const store = new CallbackStore<string>();
  const token = store.issue("switch", binding, 1_000);

  assert.throws(
    () => store.consume(token, { ...binding, revision: binding.revision + 1 }),
    callbackError("binding_mismatch"),
  );
  assert.throws(() => store.consume(token, binding), callbackError("unknown_or_replayed"));
});

test("expires, prunes, and rejects malformed callbacks", () => {
  let now = 1_000;
  const store = new CallbackStore<string>({ now: () => now });
  const expiredAtConsumption = store.issue("one", binding, 5);
  now += 5;
  assert.throws(
    () => store.consume(expiredAtConsumption, binding),
    callbackError("expired"),
  );

  const expiredForPrune = store.issue("two", binding, 5);
  now += 5;
  assert.equal(store.pruneExpired(), 1);
  assert.equal(store.size, 0);
  assert.throws(
    () => store.consume(expiredForPrune, binding),
    callbackError("unknown_or_replayed"),
  );
  assert.throws(() => store.consume("resume:thread-secret", binding), callbackError("malformed"));
});

test("enforces TTL and bounded in-memory capacity", () => {
  const store = new CallbackStore<string>({ maxEntries: 1 });
  store.issue("first", binding, 1_000);
  assert.throws(() => store.issue("second", binding, 1_000), /capacity/u);
  assert.throws(() => store.issue("invalid", binding, 0), /TTL/u);
});

test("issues callback batches atomically and revokes sibling buttons on consumption", () => {
  const store = new CallbackStore<string>({
    maxEntries: 2,
    hmacKey: new Uint8Array(32).fill(9),
  });
  assert.throws(() => store.issueBatch(["one", "two", "three"], binding, 1_000), /capacity/u);
  assert.equal(store.size, 0, "a failed batch never commits a partial keyboard");

  const [first, second] = store.issueBatch(["one", "two"], binding, 1_000);
  assert.ok(first);
  assert.ok(second);
  assert.equal(store.size, 2);
  assert.equal(store.consume(first, binding), "one");
  assert.equal(store.size, 0, "consuming one button revokes its exact-message siblings");
  assert.throws(() => store.consume(second, binding), callbackError("unknown_or_replayed"));
});
