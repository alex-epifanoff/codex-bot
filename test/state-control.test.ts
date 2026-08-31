import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  AtomicControlStateStore,
  ControlStateError,
  createInitialControlState,
  validateControlState,
} from "../src/state/control-state.js";

test("starts empty and atomically persists only offset, binding, and revision", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-tg-state-"));
  t.after(async () => rm(directory, { force: true, recursive: true }));
  const statePath = join(directory, "control-state.json");
  const store = new AtomicControlStateStore(statePath);

  assert.deepEqual(await store.load(), createInitialControlState());
  assert.deepEqual(await store.advanceUpdateOffset(41), {
    updateOffset: 42,
    binding: { workspaceId: null, threadId: null },
    revision: 0,
  });
  assert.deepEqual(await store.setBinding("primary", "thread_123"), {
    updateOffset: 42,
    binding: { workspaceId: "primary", threadId: "thread_123" },
    revision: 1,
  });

  const persisted = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(persisted).sort(), ["binding", "revision", "updateOffset"]);
  assert.deepEqual(persisted, {
    updateOffset: 42,
    binding: { workspaceId: "primary", threadId: "thread_123" },
    revision: 1,
  });
  assert.equal("prompt" in persisted, false);
  assert.equal("transcript" in persisted, false);
  assert.deepEqual(await readdir(directory), ["control-state.json"]);

  const reloaded = await new AtomicControlStateStore(statePath).load();
  assert.deepEqual(reloaded, persisted);
  assert.ok(Object.isFrozen(reloaded));
  assert.ok(Object.isFrozen(reloaded.binding));
});

test("never regresses update offset and increments revision only when binding changes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-tg-state-revision-"));
  t.after(async () => rm(directory, { force: true, recursive: true }));
  const store = new AtomicControlStateStore(join(directory, "control-state.json"));

  await store.advanceUpdateOffset(20);
  const unchangedOffset = await store.advanceUpdateOffset(2);
  assert.equal(unchangedOffset.updateOffset, 21);

  const bound = await store.setBinding("primary", "thread-1");
  const sameBinding = await store.setBinding("primary", "thread-1");
  assert.equal(bound.revision, 1);
  assert.equal(sameBinding.revision, 1);

  const cleared = await store.clearBinding();
  assert.deepEqual(cleared.binding, { workspaceId: null, threadId: null });
  assert.equal(cleared.revision, 2);
});

test("serializes concurrent state mutations", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-tg-state-queue-"));
  t.after(async () => rm(directory, { force: true, recursive: true }));
  const statePath = join(directory, "control-state.json");
  const store = new AtomicControlStateStore(statePath);

  await Promise.all([
    store.advanceUpdateOffset(3),
    store.advanceUpdateOffset(99),
    store.setBinding("primary", "thread:queued"),
  ]);

  const state = await new AtomicControlStateStore(statePath).load();
  assert.equal(state.updateOffset, 100);
  assert.deepEqual(state.binding, { workspaceId: "primary", threadId: "thread:queued" });
  assert.equal(state.revision, 1);
});

test("serializes a first load racing the first mutation", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-tg-state-load-race-"));
  t.after(async () => rm(directory, { force: true, recursive: true }));
  const statePath = join(directory, "control-state.json");
  const store = new AtomicControlStateStore(statePath);

  await Promise.all([store.load(), store.setBinding("primary", "thread-race")]);
  assert.deepEqual(await store.load(), {
    updateOffset: 0,
    binding: { workspaceId: "primary", threadId: "thread-race" },
    revision: 1,
  });
  assert.deepEqual(await new AtomicControlStateStore(statePath).load(), await store.load());
});

test("strictly rejects corrupt, expansive, and inconsistent persisted state", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-tg-state-invalid-"));
  t.after(async () => rm(directory, { force: true, recursive: true }));

  assert.throws(
    () => validateControlState({
      updateOffset: 1,
      binding: { workspaceId: "primary", threadId: "thread-1" },
      revision: 2,
      prompt: "must never be persisted",
    }),
    ControlStateError,
  );
  assert.throws(
    () => validateControlState({
      updateOffset: 1,
      binding: { workspaceId: null, threadId: "orphaned-thread" },
      revision: 2,
    }),
    ControlStateError,
  );

  const malformedPath = join(directory, "malformed.json");
  await writeFile(malformedPath, "{not-json", "utf8");
  await assert.rejects(
    () => new AtomicControlStateStore(malformedPath).load(),
    ControlStateError,
  );
});
