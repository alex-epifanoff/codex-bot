import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import test from "node:test";

import type { CodexConnectionFactory } from "../src/codex/connection.js";
import {
  CodexBusyError,
  CodexProcessError,
  CodexProtocolError,
  CodexRpcError,
} from "../src/codex/errors.js";
import type {
  CodexClientInfo,
  CodexInitializeResult,
  CodexRpcConnection,
  RpcCloseListener,
  RpcNotification,
  RpcNotificationListener,
  RpcRequestOptions,
  RpcServerRequest,
  RpcServerRequestHandler,
} from "../src/codex/rpc.js";
import { startCodexTurn, type CodexApprovalKind } from "../src/codex/turn.js";

const THREAD_ID = "01999999-4444-7444-8444-444444444444";
const TURN_ID = "01999999-5555-7555-8555-555555555555";

class TurnFakeConnection implements CodexRpcConnection {
  public readonly stderrTail = "";
  public readonly approvalResponses: unknown[] = [];
  public readonly requestMethods: string[] = [];
  public closed = false;
  public busy = false;
  public completeAutomatically = true;
  public deltaChunks: readonly string[] = ["hello ", "world"];
  public finalMessage = "hello world";
  readonly #cwd: string;
  readonly #notificationListeners = new Set<RpcNotificationListener>();
  readonly #closeListeners = new Set<RpcCloseListener>();
  #serverRequestHandler: RpcServerRequestHandler | null = null;

  public constructor(cwd: string) {
    this.#cwd = cwd;
  }

  public initialize(_clientInfo: CodexClientInfo): Promise<CodexInitializeResult> {
    return Promise.resolve({});
  }

  public async request<TResult>(
    method: string,
    _params: Readonly<Record<string, unknown>> = {},
    _options: RpcRequestOptions = {},
  ): Promise<TResult> {
    this.requestMethods.push(method);
    let result: unknown;
    switch (method) {
      case "thread/list":
        result = {
          data: [
            {
              id: THREAD_ID,
              cwd: this.#cwd,
              source: "vscode",
              threadSource: null,
              name: "Native thread",
            },
          ],
          nextCursor: null,
        };
        break;
      case "thread/resume":
        if (this.busy) {
          throw new CodexRpcError(-32_600, `thread ${THREAD_ID} already has an active writer`);
        }
        result = {
          thread: {
            id: THREAD_ID,
            cwd: this.#cwd,
            source: "vscode",
            threadSource: null,
            status: { type: "idle" },
            historyMode: "paginated",
          },
        };
        break;
      case "turn/start":
        result = { turn: { id: TURN_ID, status: "inProgress" } };
        if (this.completeAutomatically) {
          queueMicrotask(() => void this.#finishTurn());
        }
        break;
      case "turn/interrupt":
        queueMicrotask(() => {
          this.#emit({
            method: "turn/completed",
            params: {
              threadId: THREAD_ID,
              turn: { id: TURN_ID, status: "interrupted", error: null },
            },
          });
        });
        result = {};
        break;
      default:
        throw new Error(`Unexpected request ${method}`);
    }
    return result as TResult;
  }

  public notify(): Promise<void> {
    return Promise.resolve();
  }

  public onNotification(listener: RpcNotificationListener): () => void {
    this.#notificationListeners.add(listener);
    return () => this.#notificationListeners.delete(listener);
  }

  public onClose(listener: RpcCloseListener): () => void {
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  public setServerRequestHandler(handler: RpcServerRequestHandler | null): void {
    this.#serverRequestHandler = handler;
  }

  public close(): Promise<void> {
    this.closed = true;
    for (const listener of [...this.#closeListeners]) {
      listener(null);
    }
    this.#closeListeners.clear();
    return Promise.resolve();
  }

  async #finishTurn(): Promise<void> {
    const handler = this.#serverRequestHandler;
    if (handler === null) {
      return;
    }
    const requests: RpcServerRequest[] = [
      {
        id: "command-approval",
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          itemId: "command-item",
          reason: "run command",
        },
      },
      {
        id: "file-approval",
        method: "item/fileChange/requestApproval",
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          itemId: "file-item",
          reason: "change file",
        },
      },
      {
        id: "permissions-approval",
        method: "item/permissions/requestApproval",
        params: {
          threadId: THREAD_ID,
          turnId: TURN_ID,
          reason: "network access",
          permissions: { network: true },
        },
      },
    ];
    for (const request of requests) {
      this.approvalResponses.push(await handler(request));
    }
    for (const delta of this.deltaChunks) {
      this.#emit({
        method: "item/agentMessage/delta",
        params: { threadId: THREAD_ID, turnId: TURN_ID, delta },
      });
    }
    this.#emit({
      method: "item/completed",
      params: {
        threadId: THREAD_ID,
        turnId: TURN_ID,
        item: { id: "agent-item", type: "agentMessage", text: this.finalMessage },
      },
    });
    this.#emit({
      method: "turn/completed",
      params: {
        threadId: THREAD_ID,
        turn: { id: TURN_ID, status: "completed", error: null },
      },
    });
  }

  #emit(notification: RpcNotification): void {
    for (const listener of [...this.#notificationListeners]) {
      listener(notification);
    }
  }
}

function factoryFor(connection: TurnFakeConnection): CodexConnectionFactory {
  return async () => connection;
}

test("startCodexTurn streams final output, relays modern approvals, and closes the writer", async () => {
  const cwd = await realpath(process.cwd());
  const connection = new TurnFakeConnection(cwd);
  const deltas: string[] = [];
  const finals: string[] = [];
  const approvalKinds: CodexApprovalKind[] = [];

  const handle = await startCodexTurn({
    connectionFactory: factoryFor(connection),
    workspaceRoot: cwd,
    threadId: THREAD_ID,
    input: "test prompt",
    completionTimeoutMs: 2_000,
    approvalTimeoutMs: 1_000,
    onAgentDelta: (delta) => deltas.push(delta),
    onAgentFinal: (text) => finals.push(text),
    onApproval: (request) => {
      approvalKinds.push(request.kind);
      return request.kind === "fileChange" ? "deny" : "allow_once";
    },
  });
  const result = await handle.completion;

  assert.equal(handle.turnId, TURN_ID);
  assert.equal(result.status, "completed");
  assert.equal(result.streamedText, "hello world");
  assert.equal(result.finalText, "hello world");
  assert.deepEqual(deltas, ["hello ", "world"]);
  assert.deepEqual(finals, ["hello world"]);
  assert.deepEqual(approvalKinds, ["commandExecution", "fileChange", "permissions"]);
  assert.deepEqual(connection.approvalResponses, [
    { decision: "accept" },
    { decision: "decline" },
    { permissions: { network: true }, scope: "turn" },
  ]);
  assert.equal(connection.closed, true);
});

test("startCodexTurn maps active-writer conflicts to CodexBusyError and closes", async () => {
  const cwd = await realpath(process.cwd());
  const connection = new TurnFakeConnection(cwd);
  connection.busy = true;

  await assert.rejects(
    startCodexTurn({
      connectionFactory: factoryFor(connection),
      workspaceRoot: cwd,
      threadId: THREAD_ID,
      input: "test prompt",
    }),
    CodexBusyError,
  );
  assert.equal(connection.closed, true);
});

test("CodexTurnHandle exposes native turn/interrupt and still closes", async () => {
  const cwd = await realpath(process.cwd());
  const connection = new TurnFakeConnection(cwd);
  connection.completeAutomatically = false;
  const handle = await startCodexTurn({
    connectionFactory: factoryFor(connection),
    workspaceRoot: cwd,
    threadId: THREAD_ID,
    input: "long-running prompt",
    completionTimeoutMs: 2_000,
  });

  await handle.interrupt();
  const result = await handle.completion;
  assert.equal(result.status, "interrupted");
  assert.ok(connection.requestMethods.includes("turn/interrupt"));
  assert.equal(connection.closed, true);
});

test("aborting a never-settling native turn closes its owned app-server connection", async () => {
  const cwd = await realpath(process.cwd());
  const connection = new TurnFakeConnection(cwd);
  connection.completeAutomatically = false;
  const controller = new AbortController();
  const handle = await startCodexTurn({
    connectionFactory: factoryFor(connection),
    workspaceRoot: cwd,
    threadId: THREAD_ID,
    input: "long-running prompt",
    completionTimeoutMs: 30 * 60_000,
    signal: controller.signal,
  });

  controller.abort();
  await assert.rejects(handle.completion, CodexProcessError);
  assert.equal(connection.closed, true);
});

test("aborting native setup is forwarded into connection creation", async () => {
  const cwd = await realpath(process.cwd());
  const controller = new AbortController();
  let observedSignal: AbortSignal | undefined;
  let aborts = 0;
  let resolveFactoryEntered!: () => void;
  const factoryEntered = new Promise<void>((resolve) => {
    resolveFactoryEntered = resolve;
  });
  const connectionFactory: CodexConnectionFactory = (_workspaceRoot, openOptions = {}) => {
    observedSignal = openOptions.signal;
    resolveFactoryEntered();
    return new Promise((_resolve, reject) => {
      const signal = openOptions.signal;
      assert.ok(signal);
      const onAbort = (): void => {
        aborts += 1;
        signal.removeEventListener("abort", onAbort);
        reject(new CodexProcessError("cancelled during fake initialization"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };

  const setup = startCodexTurn({
    connectionFactory,
    workspaceRoot: cwd,
    threadId: THREAD_ID,
    input: "cancel setup",
    signal: controller.signal,
  });
  await factoryEntered;
  controller.abort();

  await assert.rejects(setup, CodexProcessError);
  assert.equal(observedSignal, controller.signal);
  assert.equal(aborts, 1);
});

test("startCodexTurn rejects bounded UTF-8 output overflow and releases the writer", async () => {
  const cwd = await realpath(process.cwd());
  const connection = new TurnFakeConnection(cwd);
  connection.deltaChunks = ["1234", "🚀🚀"];
  connection.finalMessage = "not reached";
  const observed: string[] = [];
  const handle = await startCodexTurn({
    connectionFactory: factoryFor(connection),
    workspaceRoot: cwd,
    threadId: THREAD_ID,
    input: "bounded output",
    completionTimeoutMs: 2_000,
    maxAssistantOutputBytes: 8,
    onAgentDelta: (delta) => observed.push(delta),
  });

  await assert.rejects(handle.completion, CodexProtocolError);
  assert.deepEqual(observed, ["1234"]);
  assert.equal(connection.closed, true);
});
