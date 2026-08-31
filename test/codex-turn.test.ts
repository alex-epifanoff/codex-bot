import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import test from "node:test";

import type { CodexConnectionFactory } from "../src/codex/connection.js";
import {
  CodexBusyError,
  CodexProcessError,
  CodexProtocolError,
  CodexRpcError,
  CodexThreadAuthorizationError,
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
import {
  startCodexTurn,
  startNewCodexTurn,
  type CodexApprovalKind,
} from "../src/codex/turn.js";

const THREAD_ID = "01999999-4444-7444-8444-444444444444";
const TURN_ID = "01999999-5555-7555-8555-555555555555";

class TurnFakeConnection implements CodexRpcConnection {
  public readonly stderrTail = "";
  public readonly approvalResponses: unknown[] = [];
  public readonly requestMethods: string[] = [];
  public readonly requests: Array<{
    readonly method: string;
    readonly params: Readonly<Record<string, unknown>>;
  }> = [];
  public closed = false;
  public busy = false;
  public completeAutomatically = true;
  public completedNotificationEmitted = false;
  public deltaChunks: readonly string[] = ["hello ", "world"];
  public finalMessage = "hello world";
  public createdThreadId = THREAD_ID;
  public createdThreadSource: unknown = "vscode";
  public createdThreadCwd: string;
  public listVisible = true;
  public listRequestedBeforeCompletion = false;
  public onRequest: ((method: string) => void) | undefined;
  readonly #cwd: string;
  readonly #notificationListeners = new Set<RpcNotificationListener>();
  readonly #closeListeners = new Set<RpcCloseListener>();
  #serverRequestHandler: RpcServerRequestHandler | null = null;

  public constructor(cwd: string) {
    this.#cwd = cwd;
    this.createdThreadCwd = cwd;
  }

  public initialize(_clientInfo: CodexClientInfo): Promise<CodexInitializeResult> {
    return Promise.resolve({});
  }

  public async request<TResult>(
    method: string,
    params: Readonly<Record<string, unknown>> = {},
    _options: RpcRequestOptions = {},
  ): Promise<TResult> {
    this.requestMethods.push(method);
    this.requests.push({ method, params });
    this.onRequest?.(method);
    let result: unknown;
    switch (method) {
      case "thread/list":
        if (!this.completedNotificationEmitted) {
          this.listRequestedBeforeCompletion = true;
        }
        result = {
          data: this.listVisible
            ? [
                {
                  id: this.createdThreadId,
                  cwd: this.createdThreadCwd,
                  source: "vscode",
                  threadSource: null,
                  name: "Native thread",
                },
              ]
            : [],
          nextCursor: null,
        };
        break;
      case "thread/start":
        result = {
          thread: {
            id: this.createdThreadId,
            cwd: this.createdThreadCwd,
            source: this.createdThreadSource,
            threadSource: "user",
            status: { type: "idle" },
            historyMode: "paginated",
          },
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
              threadId: this.createdThreadId,
              turn: { id: TURN_ID, status: "interrupted", error: null },
            },
          });
          this.completedNotificationEmitted = true;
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
          threadId: this.createdThreadId,
          turnId: TURN_ID,
          itemId: "command-item",
          reason: "run command",
        },
      },
      {
        id: "file-approval",
        method: "item/fileChange/requestApproval",
        params: {
          threadId: this.createdThreadId,
          turnId: TURN_ID,
          itemId: "file-item",
          reason: "change file",
        },
      },
      {
        id: "permissions-approval",
        method: "item/permissions/requestApproval",
        params: {
          threadId: this.createdThreadId,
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
        params: { threadId: this.createdThreadId, turnId: TURN_ID, delta },
      });
    }
    this.#emit({
      method: "item/completed",
      params: {
        threadId: this.createdThreadId,
        turnId: TURN_ID,
        item: { id: "agent-item", type: "agentMessage", text: this.finalMessage },
      },
    });
    this.#emit({
      method: "turn/completed",
      params: {
        threadId: this.createdThreadId,
        turn: { id: TURN_ID, status: "completed", error: null },
      },
    });
    this.completedNotificationEmitted = true;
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

test("startNewCodexTurn creates an honest VS Code thread before its first streamed turn", async () => {
  const cwd = await realpath(process.cwd());
  const connection = new TurnFakeConnection(cwd);
  const protocolOrder: string[] = [];
  const deltas: string[] = [];
  const approvalKinds: CodexApprovalKind[] = [];
  connection.onRequest = (method) => protocolOrder.push(method);

  const handle = await startNewCodexTurn({
    connectionFactory: factoryFor(connection),
    workspaceRoot: cwd,
    input: "first native prompt",
    completionTimeoutMs: 2_000,
    approvalTimeoutMs: 1_000,
    onThreadCreated: async (threadId) => {
      await Promise.resolve();
      assert.equal(threadId, THREAD_ID);
      protocolOrder.push("onThreadCreated");
    },
    onAgentDelta: (delta) => deltas.push(delta),
    onApproval: (request) => {
      approvalKinds.push(request.kind);
      return request.kind === "fileChange" ? "deny" : "allow_once";
    },
  });
  const result = await handle.completion;

  assert.equal(handle.threadId, THREAD_ID);
  assert.equal(handle.turnId, TURN_ID);
  assert.equal(result.threadId, THREAD_ID);
  assert.equal(result.status, "completed");
  assert.equal(result.streamedText, "hello world");
  assert.equal(result.finalText, "hello world");
  assert.deepEqual(deltas, ["hello ", "world"]);
  assert.deepEqual(approvalKinds, ["commandExecution", "fileChange", "permissions"]);
  assert.deepEqual(connection.approvalResponses, [
    { decision: "accept" },
    { decision: "decline" },
    { permissions: { network: true }, scope: "turn" },
  ]);
  assert.deepEqual(protocolOrder, [
    "thread/start",
    "onThreadCreated",
    "turn/start",
    "thread/list",
  ]);
  assert.deepEqual(connection.requests[0], {
    method: "thread/start",
    params: { cwd, ephemeral: false, threadSource: "user" },
  });
  assert.deepEqual(connection.requests[1], {
    method: "turn/start",
    params: {
      threadId: THREAD_ID,
      input: [{ type: "text", text: "first native prompt" }],
    },
  });
  assert.equal(connection.completedNotificationEmitted, true);
  assert.equal(connection.listRequestedBeforeCompletion, false);
  assert.equal(connection.closed, true);
});

test("startNewCodexTurn fails closed for an invalid native thread identity", async () => {
  const cwd = await realpath(process.cwd());
  const otherCwd = await realpath("..");
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly configure: (connection: TurnFakeConnection) => void;
    readonly error: typeof CodexProtocolError | typeof CodexThreadAuthorizationError;
  }> = [
    {
      name: "invalid ID",
      configure: (connection) => {
        connection.createdThreadId = "not-a-uuid";
      },
      error: CodexProtocolError,
    },
    {
      name: "non-VS-Code source",
      configure: (connection) => {
        connection.createdThreadSource = "cli";
      },
      error: CodexThreadAuthorizationError,
    },
    {
      name: "different cwd",
      configure: (connection) => {
        connection.createdThreadCwd = otherCwd;
      },
      error: CodexThreadAuthorizationError,
    },
  ];

  for (const candidate of cases) {
    const connection = new TurnFakeConnection(cwd);
    candidate.configure(connection);
    let callbackCalled = false;
    await assert.rejects(
      startNewCodexTurn({
        connectionFactory: factoryFor(connection),
        workspaceRoot: cwd,
        input: "must not start",
        onThreadCreated: () => {
          callbackCalled = true;
        },
      }),
      candidate.error,
      candidate.name,
    );
    assert.equal(callbackCalled, false, candidate.name);
    assert.deepEqual(connection.requestMethods, ["thread/start"], candidate.name);
    assert.equal(connection.closed, true, candidate.name);
  }
});

test("startNewCodexTurn closes without starting a turn when binding persistence fails", async () => {
  const cwd = await realpath(process.cwd());
  const connection = new TurnFakeConnection(cwd);

  await assert.rejects(
    startNewCodexTurn({
      connectionFactory: factoryFor(connection),
      workspaceRoot: cwd,
      input: "must not start",
      onThreadCreated: async () => {
        throw new Error("binding persistence failed");
      },
    }),
    /binding persistence failed/u,
  );
  assert.deepEqual(connection.requestMethods, ["thread/start"]);
  assert.equal(connection.closed, true);
});

test("startNewCodexTurn verifies state-db visibility after completion and fails closed", async () => {
  const cwd = await realpath(process.cwd());
  const connection = new TurnFakeConnection(cwd);
  connection.listVisible = false;
  const handle = await startNewCodexTurn({
    connectionFactory: factoryFor(connection),
    workspaceRoot: cwd,
    input: "visibility check",
    completionTimeoutMs: 2_000,
    onThreadCreated: () => undefined,
  });

  await assert.rejects(handle.completion, CodexThreadAuthorizationError);
  assert.deepEqual(connection.requestMethods, ["thread/start", "turn/start", "thread/list"]);
  assert.equal(connection.completedNotificationEmitted, true);
  assert.equal(connection.listRequestedBeforeCompletion, false);
  assert.equal(connection.closed, true);
});

test("a new Codex turn can be interrupted and is verified before its writer closes", async () => {
  const cwd = await realpath(process.cwd());
  const connection = new TurnFakeConnection(cwd);
  connection.completeAutomatically = false;
  const handle = await startNewCodexTurn({
    connectionFactory: factoryFor(connection),
    workspaceRoot: cwd,
    input: "long first prompt",
    completionTimeoutMs: 2_000,
    onThreadCreated: () => undefined,
  });

  await handle.interrupt();
  const result = await handle.completion;
  assert.equal(result.status, "interrupted");
  assert.deepEqual(connection.requestMethods, [
    "thread/start",
    "turn/start",
    "turn/interrupt",
    "thread/list",
  ]);
  assert.equal(connection.closed, true);
});

test("new-turn input, output, and cancellation use the existing hard bounds", async () => {
  const cwd = await realpath(process.cwd());
  let factoryCalls = 0;
  await assert.rejects(
    startNewCodexTurn({
      connectionFactory: async () => {
        factoryCalls += 1;
        return new TurnFakeConnection(cwd);
      },
      workspaceRoot: cwd,
      input: "   ",
      onThreadCreated: () => undefined,
    }),
    CodexProtocolError,
  );
  assert.equal(factoryCalls, 0);

  const boundedConnection = new TurnFakeConnection(cwd);
  boundedConnection.deltaChunks = ["1234", "рџљЂрџљЂ"];
  const boundedHandle = await startNewCodexTurn({
    connectionFactory: factoryFor(boundedConnection),
    workspaceRoot: cwd,
    input: "bounded first response",
    completionTimeoutMs: 2_000,
    maxAssistantOutputBytes: 8,
    onThreadCreated: () => undefined,
  });
  await assert.rejects(boundedHandle.completion, CodexProtocolError);
  assert.equal(boundedConnection.closed, true);

  const cancelledConnection = new TurnFakeConnection(cwd);
  cancelledConnection.completeAutomatically = false;
  const controller = new AbortController();
  const cancelledHandle = await startNewCodexTurn({
    connectionFactory: factoryFor(cancelledConnection),
    workspaceRoot: cwd,
    input: "cancel first response",
    completionTimeoutMs: 30 * 60_000,
    signal: controller.signal,
    onThreadCreated: () => undefined,
  });
  controller.abort();
  await assert.rejects(cancelledHandle.completion, CodexProcessError);
  assert.equal(cancelledConnection.closed, true);
});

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
