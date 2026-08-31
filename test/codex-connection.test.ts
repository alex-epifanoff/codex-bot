import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openCodexAppServer } from "../src/codex/connection.js";
import { CodexProcessError } from "../src/codex/errors.js";

const HANGING_APP_SERVER = String.raw`
const { writeFileSync } = require("node:fs");
writeFileSync(process.env.PROXY_CONNECTION_TEST_READY, String(process.pid));
process.stdin.resume();
setInterval(() => undefined, 1_000);
`;

async function eventually<T>(read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for the fake app-server");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("aborting app-server initialization closes the child and removes its listener", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-connection-"));
  const readyPath = join(directory, "ready.txt");
  const appServerPath = join(directory, "app-server");
  await writeFile(appServerPath, HANGING_APP_SERVER, "utf8");
  const controller = new AbortController();
  let childPid: number | undefined;
  context.after(async () => {
    controller.abort();
    if (childPid !== undefined && isProcessAlive(childPid)) process.kill(childPid);
    await rm(directory, { recursive: true, force: true });
  });

  const opening = openCodexAppServer({
    binaryPath: process.execPath,
    cwd: directory,
    environment: {
      ...process.env,
      PROXY_CONNECTION_TEST_READY: readyPath,
    },
    rpc: { requestTimeoutMs: 30_000, closeTimeoutMs: 50 },
    signal: controller.signal,
  });
  childPid = await eventually(async () => {
    try {
      return Number.parseInt(await readFile(readyPath, "utf8"), 10);
    } catch {
      return undefined;
    }
  });
  assert.equal(isProcessAlive(childPid), true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);

  controller.abort();
  await assert.rejects(opening, CodexProcessError);
  await eventually(async () => (isProcessAlive(childPid as number) ? undefined : true));
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("an already-aborted signal prevents app-server spawn", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    openCodexAppServer({
      binaryPath: process.execPath,
      cwd: process.cwd(),
      signal: controller.signal,
    }),
    CodexProcessError,
  );
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});
