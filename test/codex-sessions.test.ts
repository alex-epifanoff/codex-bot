import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import test from "node:test";

import type { CodexConnectionFactory } from "../src/codex/connection.js";
import { CodexThreadAuthorizationError } from "../src/codex/errors.js";
import type {
  CodexClientInfo,
  CodexInitializeResult,
  CodexRpcConnection,
  RpcCloseListener,
  RpcNotificationListener,
  RpcRequestOptions,
  RpcServerRequestHandler,
} from "../src/codex/rpc.js";
import {
  authorizeVscodeThread,
  listVscodeThreads,
  readVscodeThreadHistory,
} from "../src/codex/sessions.js";

const THREAD_ID = "01999999-1111-7111-8111-111111111111";
const OTHER_ID = "01999999-2222-7222-8222-222222222222";

interface RecordedRequest {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
}

class FakeConnection implements CodexRpcConnection {
  public readonly requests: RecordedRequest[] = [];
  public closed = false;
  public readonly stderrTail = "";
  #handler: RpcServerRequestHandler | null = null;

  public constructor(
    private readonly responder: (
      method: string,
      params: Readonly<Record<string, unknown>>,
    ) => unknown,
  ) {}

  public initialize(_clientInfo: CodexClientInfo): Promise<CodexInitializeResult> {
    return Promise.resolve({});
  }

  public request<TResult>(
    method: string,
    params: Readonly<Record<string, unknown>> = {},
    _options: RpcRequestOptions = {},
  ): Promise<TResult> {
    this.requests.push({ method, params });
    return Promise.resolve(this.responder(method, params) as TResult);
  }

  public notify(): Promise<void> {
    return Promise.resolve();
  }

  public onNotification(_listener: RpcNotificationListener): () => void {
    return () => undefined;
  }

  public onClose(_listener: RpcCloseListener): () => void {
    return () => undefined;
  }

  public setServerRequestHandler(handler: RpcServerRequestHandler | null): void {
    this.#handler = handler;
  }

  public close(): Promise<void> {
    this.closed = true;
    this.#handler = null;
    return Promise.resolve();
  }
}

function factoryFor(connection: FakeConnection): CodexConnectionFactory {
  return async () => connection;
}

test("listVscodeThreads requests only vscode and rejects rows with a non-vscode source", async () => {
  const cwd = await realpath(process.cwd());
  const connection = new FakeConnection((method) => {
    assert.equal(method, "thread/list");
    return {
      data: [
        {
          id: THREAD_ID,
          cwd,
          source: "vscode",
          threadSource: null,
          name: "Native thread",
          status: { type: "idle" },
        },
        {
          id: OTHER_ID,
          cwd,
          source: "appServer",
          threadSource: "user",
          name: "Must not escape source filter",
        },
      ],
      nextCursor: null,
    };
  });

  const threads = await listVscodeThreads(factoryFor(connection), cwd);
  assert.deepEqual(threads.map((thread) => thread.id), [THREAD_ID]);
  assert.equal(threads[0]?.sourceKind, "vscode");
  assert.equal(connection.closed, true);
  assert.deepEqual(connection.requests[0]?.params.sourceKinds, ["vscode"]);
  assert.equal(connection.requests[0]?.params.cwd, cwd);
});

test("readVscodeThreadHistory authorizes exact cwd and normalizes proven message shapes", async () => {
  const cwd = await realpath(process.cwd());
  const connection = new FakeConnection((method) => {
    switch (method) {
      case "thread/list":
        return {
          data: [
            {
              id: THREAD_ID,
              cwd,
              source: "vscode",
              threadSource: null,
              name: "History thread",
            },
          ],
          nextCursor: null,
        };
      case "thread/read":
        return {
          thread: {
            id: THREAD_ID,
            cwd,
            source: "vscode",
            threadSource: null,
            name: "History thread",
            historyMode: "paginated",
            status: { type: "notLoaded" },
          },
        };
      case "thread/turns/list":
        return {
          data: [
            {
              id: "01999999-3333-7333-8333-333333333333",
              status: "completed",
              items: [
                {
                  id: "user-1",
                  type: "userMessage",
                  clientId: null,
                  content: [
                    { type: "text", text: "previous prompt", text_elements: [] },
                  ],
                },
                {
                  id: "agent-1",
                  type: "agentMessage",
                  text: "previous response",
                  phase: "final_answer",
                  delivery: "final",
                  memoryCitation: null,
                },
              ],
            },
          ],
          nextCursor: "older-page",
        };
      default:
        throw new Error(`Unexpected method ${method}`);
    }
  });

  const history = await readVscodeThreadHistory(factoryFor(connection), cwd, THREAD_ID, {
    limit: 5,
    sortDirection: "desc",
  });
  assert.equal(history.thread.historyMode, "paginated");
  assert.equal(history.nextCursor, "older-page");
  assert.deepEqual(history.turns[0]?.messages, [
    { id: "user-1", role: "user", text: "previous prompt" },
    { id: "agent-1", role: "assistant", text: "previous response" },
  ]);
  assert.equal(connection.closed, true);
  assert.deepEqual(
    connection.requests.map((request) => request.method),
    ["thread/list", "thread/read", "thread/turns/list"],
  );
});

test("authorizeVscodeThread fails closed when an appServer row leaks through filtering", async () => {
  const cwd = await realpath(process.cwd());
  const connection = new FakeConnection(() => ({
    data: [
      {
        id: THREAD_ID,
        cwd,
        source: "appServer",
        threadSource: "user",
      },
    ],
    nextCursor: null,
  }));

  await assert.rejects(
    authorizeVscodeThread(connection, cwd, THREAD_ID),
    CodexThreadAuthorizationError,
  );
});
