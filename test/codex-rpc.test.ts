import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";

import { CodexProtocolError, CodexRpcTimeoutError } from "../src/codex/errors.js";
import { NdjsonRpcClient, type RpcNotification } from "../src/codex/rpc.js";

const FAKE_SERVER = String.raw`
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
let pendingOuter = null;
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === "approval-1" && Object.prototype.hasOwnProperty.call(message, "result")) {
    send({ jsonrpc: "2.0", id: pendingOuter, result: { approval: message.result } });
    pendingOuter = null;
    return;
  }
  switch (message.method) {
    case "initialize":
      send({ jsonrpc: "2.0", id: message.id, result: { userAgent: "fake/1", codexHome: "C:/fake" } });
      break;
    case "initialized":
      break;
    case "echo":
      send({ jsonrpc: "2.0", id: message.id, result: message.params });
      break;
    case "emit":
      send({ jsonrpc: "2.0", method: "test/notification", params: { value: 7 } });
      break;
    case "approval":
      pendingOuter = message.id;
      send({
        jsonrpc: "2.0",
        id: "approval-1",
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thread", turnId: "turn", reason: "test" },
      });
      break;
    case "hang":
      break;
    case "oversize":
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: "x".repeat(2048) }) + "\n");
      break;
  }
});
`;

function createFakeClient(options: ConstructorParameters<typeof NdjsonRpcClient>[1] = {}): NdjsonRpcClient {
  const child = spawn(process.execPath, ["-e", FAKE_SERVER], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  return new NdjsonRpcClient(child, options);
}

test("NDJSON client initializes, sends requests, and receives notifications", async (context) => {
  const client = createFakeClient();
  context.after(async () => client.close());
  const initialized = await client.initialize({ name: "test", title: "Test", version: "1" });
  assert.equal(initialized.userAgent, "fake/1");

  const echoed = await client.request<{ value: number }>("echo", { value: 42 });
  assert.deepEqual(echoed, { value: 42 });

  const notification = new Promise<RpcNotification>((resolve) => {
    const remove = client.onNotification((candidate) => {
      if (candidate.method === "test/notification") {
        remove();
        resolve(candidate);
      }
    });
  });
  await client.notify("emit", {});
  assert.deepEqual((await notification).params, { value: 7 });
});

test("NDJSON client relays bounded server requests", async (context) => {
  const client = createFakeClient({ serverRequestTimeoutMs: 1_000 });
  context.after(async () => client.close());
  await client.initialize({ name: "test", title: "Test", version: "1" });
  client.setServerRequestHandler((request) => {
    assert.equal(request.method, "item/commandExecution/requestApproval");
    return { decision: "accept" };
  });

  const result = await client.request<{ approval: { decision: string } }>("approval", {});
  assert.deepEqual(result, { approval: { decision: "accept" } });
});

test("NDJSON client times out requests without retrying", async (context) => {
  const client = createFakeClient({ requestTimeoutMs: 1_000 });
  context.after(async () => client.close());
  await client.initialize({ name: "test", title: "Test", version: "1" });
  await assert.rejects(client.request("hang", {}, { timeoutMs: 30 }), CodexRpcTimeoutError);
});

test("NDJSON client terminates on an oversized incoming line", async () => {
  const client = createFakeClient({ maxLineBytes: 256 });
  await client.initialize({ name: "test", title: "Test", version: "1" });
  await assert.rejects(client.request("oversize", {}), CodexProtocolError);
  await client.close();
});
