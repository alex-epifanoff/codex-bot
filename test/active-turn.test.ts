import assert from "node:assert/strict";
import test from "node:test";

import {
  ActiveTurnRegistry,
  TurnAlreadyActiveError,
} from "../src/runtime/active-turn.js";

test("holds one global turn and releases idempotently", () => {
  const registry = new ActiveTurnRegistry({
    now: () => 42,
    newId: () => "lease-1",
  });
  const lease = registry.acquire("thread-a");
  assert.deepEqual(registry.current, {
    leaseId: "lease-1",
    threadId: "thread-a",
    startedAt: 42,
  });
  assert.throws(() => registry.acquire("thread-b"), TurnAlreadyActiveError);
  lease.setThreadId("thread-new");
  assert.equal(registry.current?.threadId, "thread-new");
  lease.setNativeTurnId("turn-a");
  assert.equal(registry.current?.nativeTurnId, "turn-a");
  lease.release();
  lease.release();
  assert.equal(registry.current, undefined);
});

test("interrupt delegates only while a handler is registered", async () => {
  const registry = new ActiveTurnRegistry({ newId: () => "lease-1" });
  assert.equal(await registry.interrupt(), false);
  const lease = registry.acquire("thread-a");
  let calls = 0;
  lease.setInterrupt(async () => {
    calls += 1;
  });
  assert.equal(await registry.interrupt(), true);
  assert.equal(calls, 1);
  lease.release();
  assert.equal(await registry.interrupt(), false);
});

test("stale leases cannot mutate a newer turn", () => {
  const ids = ["lease-1", "lease-2"];
  const registry = new ActiveTurnRegistry({ newId: () => ids.shift() ?? "none" });
  const first = registry.acquire("thread-a");
  first.release();
  const second = registry.acquire("thread-b");
  assert.throws(() => first.setNativeTurnId("stale"), /no longer valid/u);
  assert.equal(registry.current?.threadId, "thread-b");
  second.release();
});
