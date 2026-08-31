import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import {
  acquireSingleInstanceLock,
  SingleInstanceLockError,
  type SingleInstanceLock,
} from "../src/state/single-instance-lock.js";

test("allows only one live process lock for an installation identity", async (t) => {
  const identity = `state-lock-test-${process.pid}-${randomUUID()}`;
  const first = await acquireSingleInstanceLock(identity);
  let replacement: SingleInstanceLock | undefined;
  t.after(async () => {
    await replacement?.release();
    await first.release();
  });

  await assert.rejects(
    () => acquireSingleInstanceLock(identity),
    (error: unknown) => {
      assert.ok(error instanceof SingleInstanceLockError);
      assert.equal(error.lockName, first.name);
      return true;
    },
  );

  await first.release();
  await first.release();
  replacement = await acquireSingleInstanceLock(identity);
  assert.equal(replacement.name, first.name);
});

test("separate installation identities receive independent locks", async (t) => {
  const suffix = `${process.pid}-${randomUUID()}`;
  const first = await acquireSingleInstanceLock(`one-${suffix}`);
  const second = await acquireSingleInstanceLock(`two-${suffix}`);
  t.after(async () => {
    await Promise.all([first.release(), second.release()]);
  });

  assert.notEqual(first.name, second.name);
});

test("rejects an empty lock identity", async () => {
  await assert.rejects(() => acquireSingleInstanceLock(""), TypeError);
});
