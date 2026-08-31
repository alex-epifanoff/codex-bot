import assert from "node:assert/strict";
import test from "node:test";

import { shutdownResources } from "../src/main.js";

test("shutdown awaits the prestarted app shutdown and releases after native quiescence", async () => {
  const events: string[] = [];
  const fileError = new Error("discard failed");
  let watchdogFired = false;
  const watchdog = setTimeout(() => {
    watchdogFired = true;
  }, 10);
  const appShutdownPromise = Promise.resolve().then(() => {
    events.push("shutdown");
  });

  await assert.rejects(
    shutdownResources({
      runtimeStarted: true,
      hardExitTimer: watchdog,
      appShutdownPromise,
      app: {
        async shutdown() {
          events.push("unexpected-second-shutdown");
        },
        async waitForIdle() {
          events.push("idle");
        },
      },
      fileTransfer: {
        async discardAllOutbound() {
          events.push("discard");
          throw fileError;
        },
      },
      lock: {
        async release() {
          events.push("release");
        },
      },
    }),
    fileError,
  );

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(watchdogFired, false);
  assert.deepEqual(events, ["shutdown", "idle", "discard", "release"]);
});

test("shutdown retains the lock and watchdog when native work does not quiesce", async () => {
  const events: string[] = [];
  const nativeError = new Error("native still active");
  let watchdogFired = false;
  const watchdog = setTimeout(() => {
    watchdogFired = true;
    events.push("watchdog");
  }, 10);

  await assert.rejects(
    shutdownResources({
      runtimeStarted: true,
      hardExitTimer: watchdog,
      appShutdownPromise: Promise.resolve(),
      app: {
        async shutdown() {
          events.push("unexpected-second-shutdown");
        },
        async waitForIdle() {
          events.push("idle-failed");
          throw nativeError;
        },
      },
      fileTransfer: {
        async discardAllOutbound() {
          events.push("discard");
          return 0;
        },
      },
      lock: {
        async release() {
          events.push("release");
        },
      },
    }),
    nativeError,
  );

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(watchdogFired, true);
  assert.deepEqual(events, ["idle-failed", "watchdog"]);
});
