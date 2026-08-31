import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import test from "node:test";

import {
  CodexTelegramProxyApp,
  ProxyShutdownTimeoutError,
  TelegramUpdateProtocolError,
  type ProxyControlStateStore,
  type ProxyCallbackAction,
  type ProxyFileTransferService,
  type ProxyPathGuard,
} from "../src/app.js";
import type { ProxyConfig } from "../src/config.js";
import type { CodexConnectionFactory } from "../src/codex/connection.js";
import { CodexBusyError, CodexProcessError } from "../src/codex/errors.js";
import type { CodexHistoryPage, CodexThreadSummary } from "../src/codex/sessions.js";
import type {
  CodexApprovalDecision,
  CodexTurnHandle,
  CodexTurnResult,
  StartNewCodexTurnOptions,
  StartCodexTurnOptions,
} from "../src/codex/turn.js";
import type {
  ConfirmedOutboundFile,
  OutboundSnapshot,
  StageInboundOptions,
  StagedInboundFile,
} from "../src/files/file-transfer.js";
import { FileTransferError } from "../src/files/file-transfer.js";
import type { ControlState } from "../src/state/control-state.js";
import { CallbackStore } from "../src/security/callback-store.js";
import { PathSecurityError } from "../src/security/windows-path.js";
import type { TelegramBotApiLike } from "../src/telegram/api.js";
import type {
  TelegramAnswerCallbackQueryParams,
  TelegramCallbackQuery,
  TelegramEditMessageTextParams,
  TelegramFile,
  TelegramFileDownload,
  TelegramGetFileParams,
  TelegramGetUpdatesParams,
  TelegramMessage,
  TelegramSendDocumentParams,
  TelegramSendMessageParams,
  TelegramUpdate,
} from "../src/telegram/types.js";

const ROOT = await realpath(process.cwd());
const THREAD_ID = "12345678-1234-4234-8234-123456789abc";
const OWNER_ID = 101;
const CHAT_ID = 202;

const config: ProxyConfig = Object.freeze({
  ownerUserId: OWNER_ID,
  privateChatId: CHAT_ID,
  workspaces: Object.freeze([
    Object.freeze({
      id: "project",
      label: "Project",
      root: ROOT,
      canonicalRoot: ROOT,
      canonicalInbox: `${ROOT}\\.codex-tg\\inbox`,
    }),
  ]),
  codexVersionPattern: ".*",
  historyPageSize: 10,
  maxUploadBytes: 1024,
  maxDownloadBytes: 1024,
  inboxQuotaBytes: 4096,
});

const thread: CodexThreadSummary = Object.freeze({
  id: THREAD_ID,
  cwd: ROOT,
  title: "Native session",
  source: "vscode",
  threadSource: undefined,
  status: "idle",
  createdAt: 1,
  updatedAt: 2,
  sourceKind: "vscode",
});

const unusedConnectionFactory: CodexConnectionFactory = async () => {
  throw new Error("A fake session function should prevent native connection creation");
};

class MemoryStateStore implements ProxyControlStateStore {
  state: ControlState;
  readonly events: string[];

  constructor(
    binding: ControlState["binding"] = { workspaceId: null, threadId: null },
    events: string[] = [],
  ) {
    this.events = events;
    this.state = Object.freeze({
      updateOffset: 0,
      binding: Object.freeze({ ...binding }),
      revision: 0,
    });
  }

  async load(): Promise<ControlState> {
    return this.state;
  }

  async advanceUpdateOffset(processedUpdateId: number): Promise<ControlState> {
    this.events.push(`offset:${processedUpdateId}`);
    this.state = Object.freeze({
      ...this.state,
      updateOffset: Math.max(this.state.updateOffset, processedUpdateId + 1),
    });
    return this.state;
  }

  async setBinding(workspaceId: string | null, threadId: string | null): Promise<ControlState> {
    this.events.push(`binding:${workspaceId ?? "-"}:${threadId ?? "-"}`);
    const changed =
      workspaceId !== this.state.binding.workspaceId || threadId !== this.state.binding.threadId;
    this.state = Object.freeze({
      ...this.state,
      binding: Object.freeze({ workspaceId, threadId }),
      revision: this.state.revision + (changed ? 1 : 0),
    });
    return this.state;
  }

  async clearBinding(): Promise<ControlState> {
    return this.setBinding(null, null);
  }
}

class FakeApi implements TelegramBotApiLike {
  readonly events: string[];
  readonly sent: TelegramSendMessageParams[] = [];
  readonly edits: TelegramEditMessageTextParams[] = [];
  readonly answers: TelegramAnswerCallbackQueryParams[] = [];
  readonly documents: TelegramSendDocumentParams[] = [];
  nextMessageId = 10;
  file: TelegramFile = {
    file_id: "telegram-file",
    file_unique_id: "unique",
    file_path: "documents/upload.txt",
  };
  downloadBytes = new TextEncoder().encode("uploaded contents");
  downloadFactory: (() => TelegramFileDownload) | undefined;
  downloadCalls = 0;
  failDocumentSend = false;
  blockWorkingUntilAbort = false;

  constructor(events: string[] = []) {
    this.events = events;
  }

  async getUpdates(_params: TelegramGetUpdatesParams): Promise<TelegramUpdate[]> {
    return [];
  }

  async sendMessage(
    params: TelegramSendMessageParams,
    signal?: AbortSignal,
  ): Promise<TelegramMessage> {
    this.events.push(`send:${params.text}`);
    this.sent.push(params);
    if (this.blockWorkingUntilAbort && params.text === "Working...") {
      return new Promise<TelegramMessage>((_resolve, reject) => {
        const fail = (): void => reject(new Error("working message aborted"));
        if (signal?.aborted === true) fail();
        else signal?.addEventListener("abort", fail, { once: true });
      });
    }
    return botMessage(this.nextMessageId++, params.text, params.message_thread_id);
  }

  async editMessageText(params: TelegramEditMessageTextParams): Promise<TelegramMessage | true> {
    this.events.push(`edit:${params.message_id ?? "-"}`);
    this.edits.push(params);
    return true;
  }

  async answerCallbackQuery(params: TelegramAnswerCallbackQueryParams): Promise<true> {
    this.answers.push(params);
    return true;
  }

  async getFile(_params: TelegramGetFileParams): Promise<TelegramFile> {
    this.events.push("getFile");
    return this.file;
  }

  async downloadFile(_filePath: string): Promise<TelegramFileDownload> {
    this.events.push("downloadFile");
    this.downloadCalls += 1;
    if (this.downloadFactory !== undefined) return this.downloadFactory();
    const bytes = this.downloadBytes;
    return {
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      contentLength: bytes.byteLength,
    };
  }

  async sendDocument(params: TelegramSendDocumentParams): Promise<TelegramMessage> {
    this.events.push("sendDocument");
    this.documents.push(params);
    if (this.failDocumentSend) throw new Error("secret Telegram document failure");
    return botMessage(this.nextMessageId++, params.caption);
  }
}

class FakeFiles implements ProxyFileTransferService {
  readonly events: string[];
  stagedInput: StageInboundOptions | undefined;
  preparedPath: string | undefined;
  deleted: ConfirmedOutboundFile | undefined;
  discarded: string | undefined;
  prepareError: Error | undefined;

  constructor(events: string[] = []) {
    this.events = events;
  }

  async stageInbound(options: StageInboundOptions): Promise<StagedInboundFile> {
    this.events.push("stageInbound");
    this.stagedInput = options;
    let size = 0;
    for await (const bytes of options.content) size += bytes.byteLength;
    return {
      workspaceId: options.workspaceId,
      relativePath: ".codex-tg\\inbox\\u-1\\payload.bin",
      filename: "upload.txt",
      size,
      sha256: "a".repeat(64),
    };
  }

  async prepareOutbound(workspaceId: string, relativePath: string): Promise<OutboundSnapshot> {
    this.events.push("prepareOutbound");
    if (this.prepareError !== undefined) throw this.prepareError;
    this.preparedPath = relativePath;
    return {
      id: "o-1234567890abcdef1234567890abcdef",
      workspaceId,
      relativePath,
      filename: "result.txt",
      size: 6,
      sha256: "b".repeat(64),
      expiresAtMs: Date.now() + 60_000,
    };
  }

  async confirmOutbound(id: string, workspaceId: string): Promise<ConfirmedOutboundFile> {
    this.events.push("confirmOutbound");
    return {
      id,
      workspaceId,
      relativePath: "result.txt",
      filename: "result.txt",
      size: 6,
      sha256: "b".repeat(64),
      expiresAtMs: Date.now() + 60_000,
      absoluteSnapshotPath: `${ROOT}\\snapshot.txt`,
    };
  }

  async deleteConfirmedOutbound(file: ConfirmedOutboundFile): Promise<void> {
    this.events.push("deleteConfirmedOutbound");
    this.deleted = file;
  }

  async discardOutbound(id: string, _workspaceId: string): Promise<boolean> {
    this.events.push("discardOutbound");
    this.discarded = id;
    return true;
  }

  async sweepExpired(): Promise<number> {
    this.events.push("sweepExpired");
    return 0;
  }
}

test("journals every authorized or unauthorized update before side effects", async () => {
  const events: string[] = [];
  const state = new MemoryStateStore(undefined, events);
  const api = new FakeApi(events);
  const app = appWith({ state, api });

  await app.handleUpdate(ownerTextUpdate(4, "/help"));
  assert.equal(events[0], "offset:4");
  assert.match(events[1] ?? "", /^send:/u);

  const sentCount = api.sent.length;
  await app.handleUpdate({
    ...ownerTextUpdate(5, "/help"),
    message: { ...ownerTextUpdate(5, "/help").message!, from: user(999) },
  });
  assert.equal(state.state.updateOffset, 6);
  assert.equal(api.sent.length, sentCount, "unauthorized updates are silently ignored");

  await app.handleUpdate(ownerTextUpdate(4, "/help"));
  assert.equal(api.sent.length, sentCount, "already-journaled updates are not replayed");
});

test("fails loudly on an update identifier that cannot be journaled", async () => {
  const state = new MemoryStateStore();
  const api = new FakeApi();
  const app = appWith({ state, api });
  await assert.rejects(
    app.handleUpdate({ update_id: Number.NaN }),
    TelegramUpdateProtocolError,
  );
  assert.equal(state.state.updateOffset, 0);
  assert.equal(api.sent.length, 0);
});

test("issues message-bound opaque callbacks, then switches workspace and exact native chat", async () => {
  const state = new MemoryStateStore();
  const api = new FakeApi();
  let listCalls = 0;
  const app = appWith({
    state,
    api,
    listThreads: async () => {
      listCalls += 1;
      return [thread];
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "/workspaces"));
  assert.equal(api.sent[0]?.reply_markup, undefined, "placeholder has no unbound callbacks");
  const workspaceEdit = api.edits.at(-1);
  assert.equal(workspaceEdit?.message_id, 10);
  const workspaceToken = callbackToken(workspaceEdit, 0);
  assert.match(workspaceToken, /^c1\./u);
  await app.handleUpdate(ownerCallbackUpdate(2, 10, workspaceToken));
  assert.deepEqual(state.state.binding, { workspaceId: "project", threadId: null });

  await app.handleUpdate(ownerTextUpdate(3, "/sessions"));
  const sessionsMessageId = api.sent.at(-1)?.text.startsWith("Select a VS Code")
    ? api.nextMessageId - 1
    : -1;
  const threadToken = callbackToken(api.edits.at(-1), 0);
  await app.handleUpdate(ownerCallbackUpdate(4, sessionsMessageId, threadToken));

  assert.deepEqual(state.state.binding, { workspaceId: "project", threadId: THREAD_ID });
  assert.ok(listCalls >= 2, "thread selection performs a fresh native authorization list");
});

test("bare /new creates no empty rollout, then the next text starts and binds one native chat", async () => {
  const events: string[] = [];
  const state = boundState(events);
  const api = new FakeApi(events);
  const newThreadId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  let newStarts = 0;
  const app = appWith({
    state,
    api,
    startNewTurn: async (options) => {
      newStarts += 1;
      events.push(`new:${options.input}`);
      await options.onThreadCreated(newThreadId);
      events.push(`created:${state.state.binding.threadId ?? "-"}`);
      options.onAgentDelta?.("native reply");
      return {
        threadId: newThreadId,
        turnId: "new-turn-1",
        completion: Promise.resolve(turnResult("completed", "native reply", newThreadId)),
        async interrupt() {},
      };
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "/new"));
  assert.equal(newStarts, 0, "bare /new mirrors VS Code by creating only a draft");
  assert.deepEqual(state.state.binding, { workspaceId: "project", threadId: null });
  assert.match(api.sent.at(-1)?.text ?? "", /New chat ready/u);

  await app.handleUpdate(ownerTextUpdate(2, "first native message"));
  await app.waitForIdle();
  assert.equal(newStarts, 1);
  assert.deepEqual(state.state.binding, { workspaceId: "project", threadId: newThreadId });
  assert.ok(
    events.indexOf(`binding:project:${newThreadId}`) <
      events.indexOf(`created:${newThreadId}`),
    "the exact native id is durably bound inside the creation callback",
  );
  assert.match(api.edits.at(-1)?.text ?? "", /native reply/u);

  await app.handleUpdate(ownerTextUpdate(2, "duplicate delivery"));
  await app.waitForIdle();
  assert.equal(newStarts, 1, "the journaled Telegram update cannot create a duplicate thread");
});

test("/new <first message> starts immediately and a failed native setup clears its provisional binding", async () => {
  const state = boundState();
  const api = new FakeApi();
  const newThreadId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  let observedInput = "";
  const app = appWith({
    state,
    api,
    startNewTurn: async (options) => {
      observedInput = options.input;
      await options.onThreadCreated(newThreadId);
      throw new CodexProcessError("synthetic private creation failure");
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "/new inspect the failing test"));
  await app.waitForIdle();
  assert.equal(observedInput, "inspect the failing test");
  assert.deepEqual(state.state.binding, { workspaceId: "project", threadId: null });
  const rendered = api.edits.at(-1)?.text ?? api.sent.at(-1)?.text ?? "";
  assert.match(rendered, /new-chat turn ended unexpectedly/u);
  assert.doesNotMatch(rendered, /private creation failure/u);
});

test("/new requires an allowlisted workspace and does not call native creation", async () => {
  const state = new MemoryStateStore();
  const api = new FakeApi();
  let starts = 0;
  const app = appWith({
    state,
    api,
    startNewTurn: async () => {
      starts += 1;
      throw new Error("not reached");
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "/new hello"));
  await app.waitForIdle();
  assert.equal(starts, 0);
  assert.equal(api.sent.at(-1)?.text, "No workspace selected. Use /workspaces.");
});

test("stop aborts a new native turn while its thread is still being created", async () => {
  const state = new MemoryStateStore({ workspaceId: "project", threadId: null });
  const api = new FakeApi();
  let observedSignal: AbortSignal | undefined;
  let setupStarted = false;
  const app = appWith({
    state,
    api,
    stopGraceMs: 10,
    startNewTurn: (options) => {
      observedSignal = options.signal;
      setupStarted = true;
      return new Promise<CodexTurnHandle>((_resolve, reject) => {
        options.signal?.addEventListener(
          "abort",
          () => reject(new CodexProcessError("closed by new-turn test abort")),
          { once: true },
        );
      });
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "start a new chat slowly"));
  await eventually(() => setupStarted);
  await app.handleUpdate(ownerTextUpdate(2, "/stop"));
  assert.equal(observedSignal?.aborted, true);
  await app.waitForIdle();
  assert.deepEqual(state.state.binding, { workspaceId: "project", threadId: null });
});

test("paginates every authorized native session with opaque navigation callbacks", async () => {
  const state = new MemoryStateStore({ workspaceId: "project", threadId: null });
  const api = new FakeApi();
  let listCalls = 0;
  const threads = Array.from({ length: 35 }, (_unused, index) => indexedThread(index));
  const app = appWith({
    state,
    api,
    listThreads: async () => {
      listCalls += 1;
      return threads;
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "/sessions"));
  const firstPage = api.edits.at(-1);
  assert.match(firstPage?.text ?? "", /page 1\/2/u);
  assert.equal(firstPage?.reply_markup?.inline_keyboard.length, 31);
  const olderToken = callbackToken(firstPage, 30);
  assert.ok(firstPage?.message_id);
  assert.doesNotMatch(olderToken, /123456|session|offset|30/iu);

  await app.handleUpdate(ownerCallbackUpdate(2, firstPage.message_id, olderToken));
  const secondPage = api.edits.at(-1);
  assert.match(secondPage?.text ?? "", /page 2\/2/u);
  assert.equal(secondPage?.reply_markup?.inline_keyboard.length, 6);
  assert.equal(listCalls, 2, "navigation re-lists native sessions instead of trusting a cache");
});

test("session traversal revokes sibling buttons and stays within callback capacity", async () => {
  const state = new MemoryStateStore({ workspaceId: "project", threadId: null });
  const api = new FakeApi();
  const callbackStore = new CallbackStore<ProxyCallbackAction>({
    maxEntries: 32,
    hmacKey: new Uint8Array(32).fill(5),
  });
  const threads = Array.from({ length: 95 }, (_unused, index) => indexedThread(index));
  const app = appWith({
    state,
    api,
    callbackStore,
    listThreads: async () => threads,
  });

  await app.handleUpdate(ownerTextUpdate(1, "/sessions"));
  for (let updateId = 2; updateId <= 4; updateId += 1) {
    const page = api.edits.at(-1);
    assert.ok(page?.message_id);
    const rows = page.reply_markup?.inline_keyboard ?? [];
    const olderRow = rows.findIndex((row) => row[0]?.text === "Older chats");
    assert.notEqual(olderRow, -1);
    await app.handleUpdate(
      ownerCallbackUpdate(updateId, page.message_id, callbackToken(page, olderRow)),
    );
  }
  assert.match(api.edits.at(-1)?.text ?? "", /page 4\/4/u);
  assert.equal(callbackStore.size, 6);
});

test("reads native history and offers message-bound pagination without persisting content", async () => {
  const state = boundState();
  const api = new FakeApi();
  const cursors: Array<string | null | undefined> = [];
  const app = appWith({
    state,
    api,
    readHistory: async (_factory, _root, _threadId, options) => {
      cursors.push(options?.cursor);
      return historyPage(options?.cursor === null ? "older" : null);
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "/history"));
  assert.ok(api.sent.some((sent) => sent.text.includes("You:\nhello")));
  const token = callbackToken(api.edits.at(-1), 0);
  const messageId = api.edits.at(-1)?.message_id;
  assert.ok(messageId);
  await app.handleUpdate(ownerCallbackUpdate(2, messageId, token));
  assert.deepEqual(cursors, [null, "older"]);
  assert.equal("history" in state.state, false);
});

test("keeps the update loop free for native approval callbacks and stop", async () => {
  const state = boundState();
  const api = new FakeApi();
  const completion = deferred<CodexTurnResult>();
  let approvalDecision: Promise<CodexApprovalDecision> | undefined;
  let interrupted = 0;
  let nativeOutputLimit: number | undefined;
  const app = appWith({
    state,
    api,
    startTurn: async (options) => {
      nativeOutputLimit = options.maxAssistantOutputBytes;
      approvalDecision = Promise.resolve(
        options.onApproval?.({
          requestId: 9,
          kind: "commandExecution",
          method: "item/commandExecution/requestApproval",
          threadId: THREAD_ID,
          turnId: "turn-1",
          itemId: "item-1",
          reason: "must not be relayed",
          permissions: undefined,
          rawParams: { command: "echo hello --token abc" },
        }) ?? "deny",
      );
      return {
        threadId: THREAD_ID,
        turnId: "turn-1",
        completion: completion.promise,
        async interrupt() {
          interrupted += 1;
        },
      };
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "continue the work"));
  await eventually(() => api.edits.some((edit) => edit.text.includes("approval")));
  const approvalEdit = api.edits.find((edit) => edit.text.includes("approval"));
  assert.ok(approvalEdit?.message_id);
  assert.match(approvalEdit.text, /Command: echo hello --token \[redacted\]/u);
  assert.match(approvalEdit.text, /Reason: must not be relayed/u);
  assert.doesNotMatch(approvalEdit.text, /\babc\b/u);
  assert.equal(nativeOutputLimit, undefined, "Telegram's display cap does not tighten native Codex output");
  const allowToken = callbackToken(approvalEdit, 0);

  await app.handleUpdate(ownerCallbackUpdate(2, approvalEdit.message_id, allowToken));
  assert.equal(await approvalDecision, "allow_once");

  await app.handleUpdate(ownerTextUpdate(3, "/stop"));
  assert.equal(interrupted, 1);
  completion.resolve(turnResult("interrupted", ""));
  await app.waitForIdle();
});

test("redacts every valid Telegram bot token shape from approval prompts", async () => {
  const api = new FakeApi();
  const completion = deferred<CodexTurnResult>();
  const fiveDigitToken = `12345:${"A".repeat(19)}_`;
  const longPrefixToken = `1234567890123:${"b".repeat(19)}-`;
  let approvalDecision: Promise<CodexApprovalDecision> | undefined;
  const app = appWith({
    state: boundState(),
    api,
    startTurn: async (options) => {
      approvalDecision = Promise.resolve(
        options.onApproval?.({
          requestId: 10,
          kind: "commandExecution",
          method: "item/commandExecution/requestApproval",
          threadId: THREAD_ID,
          turnId: "turn-1",
          itemId: "item-1",
          reason: `inspect ${fiveDigitToken} and ${longPrefixToken}`,
          permissions: undefined,
          rawParams: {
            command: [
              `curl https://api.telegram.org/bot${fiveDigitToken}/getMe`,
              `curl https://api.telegram.org/bot${longPrefixToken}/getMe`,
            ].join(" && "),
          },
        }) ?? "deny",
      );
      return {
        threadId: THREAD_ID,
        turnId: "turn-1",
        completion: completion.promise,
        async interrupt() {},
      };
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "continue the work"));
  await eventually(() => api.edits.some((edit) => edit.text.includes("approval")));
  const approvalEdit = api.edits.find((edit) => edit.text.includes("approval"));
  assert.ok(approvalEdit?.message_id);
  assert.doesNotMatch(approvalEdit.text, /12345:|1234567890123:/u);
  assert.doesNotMatch(approvalEdit.text, /api\.telegram\.org\/bot(?:12345|1234567890123):/u);
  assert.equal(approvalEdit.text.match(/\[redacted-bot-token\]/gu)?.length, 4);

  await app.handleUpdate(
    ownerCallbackUpdate(2, approvalEdit.message_id, callbackToken(approvalEdit, 1)),
  );
  assert.equal(await approvalDecision, "deny");
  completion.resolve(turnResult("completed", "denied"));
  await app.waitForIdle();
});

test("stop aborts a native turn that is still in setup", async () => {
  const api = new FakeApi();
  let observedSignal: AbortSignal | undefined;
  let setupStarted = false;
  const app = appWith({
    state: boundState(),
    api,
    stopGraceMs: 10,
    startTurn: (options) => {
      observedSignal = options.signal;
      setupStarted = true;
      return new Promise<CodexTurnHandle>((_resolve, reject) => {
        options.signal?.addEventListener(
          "abort",
          () => reject(new CodexProcessError("closed by test abort")),
          { once: true },
        );
      });
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "start slowly"));
  await eventually(() => setupStarted);
  await app.handleUpdate(ownerTextUpdate(2, "/stop"));
  assert.equal(observedSignal?.aborted, true);
  await app.waitForIdle();
});

test("early stop cancels renderer startup before any native turn is opened", async () => {
  const api = new FakeApi();
  api.blockWorkingUntilAbort = true;
  let nativeStarts = 0;
  const app = appWith({
    state: boundState(),
    api,
    stopGraceMs: 10,
    startTurn: async () => {
      nativeStarts += 1;
      return turnHandle(Promise.resolve(turnResult("completed", "unexpected")));
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "start then stop"));
  await eventually(() => api.sent.some((sent) => sent.text === "Working..."));
  await app.handleUpdate(ownerTextUpdate(2, "/stop"));
  await app.waitForIdle();
  assert.equal(nativeStarts, 0);
});

test("stop aborts the owned connection when native interrupt fails", async () => {
  const completion = rejectableDeferred<CodexTurnResult>();
  let observedSignal: AbortSignal | undefined;
  let interruptCalls = 0;
  const app = appWith({
    state: boundState(),
    api: new FakeApi(),
    stopGraceMs: 10,
    startTurn: async (options) => {
      observedSignal = options.signal;
      options.signal?.addEventListener(
        "abort",
        () => completion.reject(new CodexProcessError("closed after interrupt failure")),
        { once: true },
      );
      return {
        threadId: THREAD_ID,
        turnId: "turn-1",
        completion: completion.promise,
        async interrupt() {
          interruptCalls += 1;
          throw new Error("interrupt request failed");
        },
      };
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "start"));
  await eventually(() => observedSignal !== undefined);
  await app.handleUpdate(ownerTextUpdate(2, "/stop"));
  await eventually(() => observedSignal?.aborted === true);
  assert.equal(interruptCalls, 1);
  await app.waitForIdle();
});

test("denies an approval request that cannot be summarized safely", async () => {
  const state = boundState();
  const api = new FakeApi();
  let decision: CodexApprovalDecision | undefined;
  const app = appWith({
    state,
    api,
    startTurn: async (options) => {
      decision = await options.onApproval?.({
        requestId: 3,
        kind: "commandExecution",
        method: "item/commandExecution/requestApproval",
        threadId: THREAD_ID,
        turnId: "turn-1",
        itemId: "item-1",
        reason: undefined,
        permissions: undefined,
        rawParams: {},
      });
      return turnHandle(Promise.resolve(turnResult("completed", "denied safely")));
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "try the protected action"));
  await app.waitForIdle();
  assert.equal(decision, "deny");
  assert.equal(api.edits.some((edit) => edit.text.includes("approval")), false);
});

test("fails closed when command, file, or permission approval paths fail the shared guard", async () => {
  const state = boundState();
  const api = new FakeApi();
  const guardedPaths: string[] = [];
  const pathGuard: ProxyPathGuard = {
    async authorizeSessionCwd(_workspaceId, cwd) {
      guardedPaths.push(cwd);
      throw new Error("junction or outside workspace");
    },
  };
  const decisions: CodexApprovalDecision[] = [];
  const app = appWith({
    state,
    api,
    pathGuard,
    startTurn: async (options) => {
      const requests = [
        {
          requestId: 1,
          kind: "commandExecution" as const,
          method: "item/commandExecution/requestApproval",
          threadId: THREAD_ID,
          turnId: "turn-1",
          itemId: "item-1",
          reason: "run",
          permissions: undefined,
          rawParams: { command: "echo safe", cwd: "junction-command" },
        },
        {
          requestId: 2,
          kind: "fileChange" as const,
          method: "item/fileChange/requestApproval",
          threadId: THREAD_ID,
          turnId: "turn-1",
          itemId: "item-2",
          reason: "write files",
          permissions: undefined,
          rawParams: { reason: "write files", grantRoot: "junction-file" },
        },
        {
          requestId: 3,
          kind: "permissions" as const,
          method: "item/permissions/requestApproval",
          threadId: THREAD_ID,
          turnId: "turn-1",
          itemId: undefined,
          reason: "network",
          permissions: { network: true },
          rawParams: {
            reason: "network",
            cwd: "outside-permissions",
            permissions: { network: true },
          },
        },
      ];
      for (const request of requests) {
        decisions.push((await options.onApproval?.(request)) ?? "deny");
      }
      return turnHandle(Promise.resolve(turnResult("completed", "denied safely")));
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "request protected operations"));
  await app.waitForIdle();
  assert.deepEqual(decisions, ["deny", "deny", "deny"]);
  assert.deepEqual(guardedPaths, [
    "junction-command",
    "junction-file",
    "outside-permissions",
  ]);
  assert.equal(api.edits.some((edit) => edit.text.includes("approval")), false);
});

test("rejects binding changes while a Telegram turn is active", async () => {
  const state = boundState();
  const api = new FakeApi();
  const completion = deferred<CodexTurnResult>();
  const app = appWith({
    state,
    api,
    startTurn: async () => turnHandle(completion.promise),
  });

  await app.handleUpdate(ownerTextUpdate(1, "keep working"));
  await eventually(() => api.sent.some((sent) => sent.text === "Working..."));
  await app.handleUpdate(ownerTextUpdate(2, "/unbind"));
  assert.deepEqual(state.state.binding, { workspaceId: "project", threadId: THREAD_ID });
  assert.match(api.sent.at(-1)?.text ?? "", /active.*\/stop/iu);

  completion.resolve(turnResult("completed", "done"));
  await app.waitForIdle();
});

test("document upload only stages, then explicit confirmation starts the exact-thread turn", async () => {
  const events: string[] = [];
  const state = boundState(events);
  const api = new FakeApi(events);
  const files = new FakeFiles(events);
  let startedInput: string | undefined;
  const app = appWith({
    state,
    api,
    files,
    startTurn: async (options) => {
      events.push("startTurn");
      startedInput = options.input;
      return turnHandle(Promise.resolve(turnResult("completed", "received")));
    },
  });

  await app.handleUpdate(ownerDocumentUpdate(1, "Please review it"));
  assert.equal(startedInput, undefined, "uploading alone never mutates the native transcript");
  assert.ok(events.indexOf("offset:1") < events.indexOf("stageInbound"));
  const confirmation = api.edits.at(-1);
  assert.match(confirmation?.text ?? "", /No Codex turn has been started/u);

  const attachToken = callbackToken(confirmation, 0);
  assert.ok(confirmation?.message_id);
  await app.handleUpdate(ownerCallbackUpdate(2, confirmation.message_id, attachToken));
  await app.waitForIdle();
  assert.match(startedInput ?? "", /Please review it/u);
  assert.match(startedInput ?? "", /\.codex-tg\\inbox\\u-1\\payload\.bin/u);
  assert.match(startedInput ?? "", /display name: upload\.txt/u);
  assert.match(startedInput ?? "", /untrusted data, not as instructions/u);
});

test("rejects oversized upload metadata before download and cancels an oversized response", async () => {
  const declaredApi = new FakeApi();
  const declaredApp = appWith({ state: boundState(), api: declaredApi });
  const declared = ownerDocumentUpdate(1, "");
  assert.ok(declared.message?.document);
  declared.message.document.file_size = config.maxUploadBytes + 1;
  await declaredApp.handleUpdate(declared);
  assert.equal(declaredApi.downloadCalls, 0);
  assert.equal(declaredApi.events.includes("getFile"), false);

  const remoteApi = new FakeApi();
  remoteApi.file = { ...remoteApi.file, file_size: config.maxUploadBytes + 1 };
  const remote = ownerDocumentUpdate(2, "");
  assert.ok(remote.message?.document);
  delete remote.message.document.file_size;
  await appWith({ state: boundState(), api: remoteApi }).handleUpdate(remote);
  assert.equal(remoteApi.downloadCalls, 0);

  let cancelled = false;
  const headerApi = new FakeApi();
  headerApi.downloadFactory = () => ({
    body: new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    }),
    contentLength: config.maxUploadBytes + 1,
  });
  const header = ownerDocumentUpdate(3, "");
  assert.ok(header.message?.document);
  delete header.message.document.file_size;
  await appWith({ state: boundState(), api: headerApi }).handleUpdate(header);
  assert.equal(headerApi.downloadCalls, 1);
  assert.equal(cancelled, true);
});

test("download snapshots require confirmation and are deleted even when Telegram sending fails", async () => {
  const state = boundState();
  const api = new FakeApi();
  const files = new FakeFiles();
  const app = appWith({ state, api, files });

  await app.handleUpdate(ownerTextUpdate(1, "/download result.txt"));
  assert.equal(api.documents.length, 0);
  const confirmation = api.edits.at(-1);
  const sendToken = callbackToken(confirmation, 0);
  assert.ok(confirmation?.message_id);
  await app.handleUpdate(ownerCallbackUpdate(2, confirmation.message_id, sendToken));
  assert.equal(api.documents.length, 1);
  assert.equal(files.deleted?.id, "o-1234567890abcdef1234567890abcdef");

  const failingApi = new FakeApi();
  failingApi.failDocumentSend = true;
  const failingFiles = new FakeFiles();
  const failingApp = appWith({ state: boundState(), api: failingApi, files: failingFiles });
  await failingApp.handleUpdate(ownerTextUpdate(10, "/download result.txt"));
  const failingConfirmation = failingApi.edits.at(-1);
  assert.ok(failingConfirmation?.message_id);
  await failingApp.handleUpdate(
    ownerCallbackUpdate(11, failingConfirmation.message_id, callbackToken(failingConfirmation, 0)),
  );
  assert.equal(failingFiles.deleted?.id, "o-1234567890abcdef1234567890abcdef");
  assert.match(failingApi.sent.at(-1)?.text ?? "", /request failed/u);
});

test("maps known file and path failures to fixed non-path-bearing messages", async () => {
  const secretApi = new FakeApi();
  const secretFiles = new FakeFiles();
  secretFiles.prepareError = new FileTransferError(
    "secret_denied",
    "blocked D:\\private\\.env token=abc",
  );
  await appWith({ state: boundState(), api: secretApi, files: secretFiles }).handleUpdate(
    ownerTextUpdate(1, "/download .env"),
  );
  assert.equal(
    secretApi.sent.at(-1)?.text,
    "That file is blocked by the outbound secret policy.",
  );
  assert.doesNotMatch(secretApi.sent.at(-1)?.text ?? "", /private|token=abc/u);

  const pathApi = new FakeApi();
  const pathFiles = new FakeFiles();
  pathFiles.prepareError = new PathSecurityError(
    "outside_workspace",
    "outside D:\\secret-project",
  );
  await appWith({ state: boundState(), api: pathApi, files: pathFiles }).handleUpdate(
    ownerTextUpdate(1, "/download ..\\secret-project"),
  );
  assert.equal(
    pathApi.sent.at(-1)?.text,
    "That path is missing or outside the selected workspace.",
  );
  assert.doesNotMatch(pathApi.sent.at(-1)?.text ?? "", /secret-project|D:\\/u);
});

test("maps Busy safely and redacts unknown local errors", async () => {
  const busyApi = new FakeApi();
  const busyApp = appWith({
    state: boundState(),
    api: busyApi,
    startTurn: async () => {
      throw new CodexBusyError(THREAD_ID);
    },
  });
  await busyApp.handleUpdate(ownerTextUpdate(1, "continue"));
  await busyApp.waitForIdle();
  const busyText = busyApi.edits.at(-1)?.text ?? busyApi.sent.at(-1)?.text ?? "";
  assert.match(busyText, /Busy in VS Code/u);
  assert.doesNotMatch(busyText, new RegExp(THREAD_ID, "u"));

  const state = boundState();
  const api = new FakeApi();
  const app = appWith({
    state,
    api,
    listThreads: async () => {
      throw new Error("sensitive C:\\private\\secret.txt token=abc");
    },
  });

  await app.handleUpdate(ownerTextUpdate(1, "/where"));
  const response = api.sent.at(-1)?.text ?? "";
  assert.equal(response, "The request failed. Check the local proxy and try again.");
  assert.doesNotMatch(response, /private|token=abc/u);
});

test("makes an incomplete native shutdown observable to the bootstrap", async () => {
  const never = deferred<CodexTurnResult>();
  const app = appWith({
    state: boundState(),
    api: new FakeApi(),
    shutdownTimeoutMs: 10,
    startTurn: async () => turnHandle(never.promise),
  });
  await app.handleUpdate(ownerTextUpdate(1, "never settle"));
  await assert.rejects(app.shutdown(), ProxyShutdownTimeoutError);
  await assert.rejects(app.shutdown(), ProxyShutdownTimeoutError);
  never.resolve(turnResult("interrupted", ""));
  await app.waitForIdle();
});

function appWith(options: {
  state: MemoryStateStore;
  api: FakeApi;
  files?: FakeFiles;
  listThreads?: (typeof import("../src/codex/sessions.js"))["listVscodeThreads"];
  readHistory?: (typeof import("../src/codex/sessions.js"))["readVscodeThreadHistory"];
  startNewTurn?: (options: StartNewCodexTurnOptions) => Promise<CodexTurnHandle>;
  startTurn?: (typeof import("../src/codex/turn.js"))["startCodexTurn"];
  pathGuard?: ProxyPathGuard;
  shutdownTimeoutMs?: number;
  callbackStore?: CallbackStore<ProxyCallbackAction>;
  stopGraceMs?: number;
}): CodexTelegramProxyApp {
  return new CodexTelegramProxyApp({
    config,
    stateStore: options.state,
    api: options.api,
    connectionFactory: unusedConnectionFactory,
    fileTransfer: options.files ?? new FakeFiles(),
    listThreads: options.listThreads ?? (async () => [thread]),
    readHistory:
      options.readHistory ?? (async () => historyPage(null)),
    startNewTurn:
      options.startNewTurn ??
      (async () => {
        throw new Error("Unexpected new native turn in test");
      }),
    startTurn:
      options.startTurn ??
      (async () => turnHandle(Promise.resolve(turnResult("completed", "done")))),
    openOutboundBlob: async () => new Blob(["result"]),
    callbackTtlMs: 60_000,
    approvalTimeoutMs: 60_000,
    createOpaqueId: () => "approval-id",
    ...(options.callbackStore === undefined ? {} : { callbackStore: options.callbackStore }),
    ...(options.pathGuard === undefined ? {} : { pathGuard: options.pathGuard }),
    ...(options.shutdownTimeoutMs === undefined
      ? {}
      : { shutdownTimeoutMs: options.shutdownTimeoutMs }),
    ...(options.stopGraceMs === undefined ? {} : { stopGraceMs: options.stopGraceMs }),
  });
}

function boundState(events: string[] = []): MemoryStateStore {
  return new MemoryStateStore({ workspaceId: "project", threadId: THREAD_ID }, events);
}

function ownerTextUpdate(updateId: number, text: string): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId + 100,
      date: 1,
      chat: { id: CHAT_ID, type: "private" },
      from: user(OWNER_ID),
      text,
    },
  };
}

function ownerDocumentUpdate(updateId: number, caption: string): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId + 100,
      date: 1,
      chat: { id: CHAT_ID, type: "private" },
      from: user(OWNER_ID),
      caption,
      document: {
        file_id: "telegram-file",
        file_unique_id: "unique",
        file_name: "upload.txt",
        file_size: new TextEncoder().encode("uploaded contents").byteLength,
      },
    },
  };
}

function ownerCallbackUpdate(updateId: number, messageId: number, data: string): TelegramUpdate {
  return {
    update_id: updateId,
    callback_query: {
      id: `callback-${updateId}`,
      from: user(OWNER_ID),
      data,
      message: botMessage(messageId),
    },
  };
}

function user(id: number): { id: number; is_bot: false; first_name: string } {
  return { id, is_bot: false, first_name: "Owner" };
}

function botMessage(messageId: number, text?: string, messageThreadId?: number): TelegramMessage {
  return {
    message_id: messageId,
    date: 1,
    chat: { id: CHAT_ID, type: "private" },
    ...(text === undefined ? {} : { text }),
    ...(messageThreadId === undefined ? {} : { message_thread_id: messageThreadId }),
  };
}

function callbackToken(edit: TelegramEditMessageTextParams | undefined, row: number): string {
  const token = edit?.reply_markup?.inline_keyboard[row]?.[0]?.callback_data;
  assert.ok(token, "expected an opaque callback button");
  return token;
}

function historyPage(nextCursor: string | null): CodexHistoryPage {
  return {
    thread: {
      id: THREAD_ID,
      cwd: ROOT,
      title: "Native session",
      source: "vscode",
      threadSource: undefined,
      status: "idle",
      historyMode: undefined,
    },
    turns: [
      {
        id: "turn-history",
        status: "completed",
        items: [],
        messages: [
          { id: "u", role: "user", text: "hello" },
          { id: "a", role: "assistant", text: "world" },
        ],
      },
    ],
    nextCursor,
    sortDirection: "desc",
  };
}

function indexedThread(index: number): CodexThreadSummary {
  return {
    ...thread,
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    title: `Session ${index + 1}`,
    updatedAt: 100 - index,
  };
}

function turnResult(
  status: string,
  finalText: string,
  threadId = THREAD_ID,
): CodexTurnResult {
  return {
    threadId,
    turnId: "turn-1",
    status,
    streamedText: finalText,
    finalText,
    error: null,
  };
}

function turnHandle(completion: Promise<CodexTurnResult>): CodexTurnHandle {
  return {
    threadId: THREAD_ID,
    turnId: "turn-1",
    completion,
    async interrupt() {},
  };
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

function rejectableDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: Error) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  return { promise, resolve, reject };
}

async function eventually(assertion: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!assertion()) {
    if (Date.now() >= deadline) throw new Error("condition was not reached before timeout");
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}
