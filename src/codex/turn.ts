import { realpath } from "node:fs/promises";

import type { CodexConnectionFactory } from "./connection.js";
import {
  CodexBusyError,
  CodexProcessError,
  CodexProtocolError,
  CodexRpcError,
  CodexRpcTimeoutError,
  CodexThreadAuthorizationError,
  isActiveWriterConflict,
} from "./errors.js";
import type {
  CodexRpcConnection,
  RpcNotification,
  RpcServerRequest,
} from "./rpc.js";
import {
  areEquivalentPaths,
  assertCodexThreadId,
  authorizeVscodeThread,
  canonicalizeWorkspaceRoot,
  type ListVscodeThreadsOptions,
} from "./sessions.js";

export type CodexApprovalKind = "commandExecution" | "fileChange" | "permissions";
export type CodexApprovalDecision = "allow_once" | "deny";

export interface CodexApprovalRequest {
  readonly requestId: number | string;
  readonly kind: CodexApprovalKind;
  readonly method: string;
  readonly threadId: string;
  readonly turnId: string | undefined;
  readonly itemId: string | undefined;
  readonly reason: string | undefined;
  readonly permissions: Readonly<Record<string, unknown>> | undefined;
  readonly rawParams: Readonly<Record<string, unknown>>;
}

export type CodexApprovalHandler = (
  request: CodexApprovalRequest,
) => Promise<CodexApprovalDecision> | CodexApprovalDecision;

export interface CodexTurnCallbacks {
  readonly onAgentDelta?: (delta: string) => void;
  readonly onAgentFinal?: (text: string) => void;
  readonly onApproval?: CodexApprovalHandler;
}

export interface StartCodexTurnOptions extends ListVscodeThreadsOptions, CodexTurnCallbacks {
  readonly connectionFactory: CodexConnectionFactory;
  readonly workspaceRoot: string;
  readonly threadId: string;
  readonly input: string;
  readonly requestTimeoutMs?: number;
  readonly completionTimeoutMs?: number;
  readonly approvalTimeoutMs?: number;
  /** Cancels setup/completion by closing the owned app-server connection. */
  readonly signal?: AbortSignal;
  /** May tighten, but never exceed, the hard 2 MiB native-output ceiling. */
  readonly maxAssistantOutputBytes?: number;
}

export type CodexThreadCreatedHandler = (threadId: string) => Promise<void> | void;

export interface StartNewCodexTurnOptions extends ListVscodeThreadsOptions, CodexTurnCallbacks {
  readonly connectionFactory: CodexConnectionFactory;
  readonly workspaceRoot: string;
  readonly input: string;
  /**
   * Persists the newly-created native thread binding before its first turn starts.
   * If this callback rejects, no turn is started and the owned connection is closed.
   */
  readonly onThreadCreated: CodexThreadCreatedHandler;
  readonly requestTimeoutMs?: number;
  readonly completionTimeoutMs?: number;
  readonly approvalTimeoutMs?: number;
  /** Cancels setup/completion by closing the owned app-server connection. */
  readonly signal?: AbortSignal;
  /** May tighten, but never exceed, the hard 2 MiB native-output ceiling. */
  readonly maxAssistantOutputBytes?: number;
}

export interface CodexTurnResult {
  readonly threadId: string;
  readonly turnId: string;
  readonly status: string;
  readonly streamedText: string;
  readonly finalText: string;
  readonly error: unknown;
}

export interface CodexTurnHandle {
  readonly threadId: string;
  readonly turnId: string;
  readonly completion: Promise<CodexTurnResult>;
  interrupt(): Promise<void>;
}

interface TurnCompletionEvent {
  readonly status: string;
  readonly error: unknown;
}

type CommonCodexTurnOptions =
  | StartCodexTurnOptions
  | StartNewCodexTurnOptions;

interface NormalizedTurnOptions {
  readonly requestTimeoutMs: number;
  readonly completionTimeoutMs: number;
  readonly approvalTimeoutMs: number;
  readonly maxAssistantOutputBytes: number;
}

interface PreparedThread {
  readonly threadId: string;
  readonly afterCompletion?: () => Promise<void>;
}

interface PrepareThreadContext {
  readonly connection: CodexRpcConnection;
  readonly workspaceRoot: string;
  readonly requestTimeoutMs: number;
}

const COMMAND_APPROVAL_METHOD = "item/commandExecution/requestApproval";
const FILE_APPROVAL_METHOD = "item/fileChange/requestApproval";
const PERMISSIONS_APPROVAL_METHOD = "item/permissions/requestApproval";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_COMPLETION_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60_000;
const MAX_INPUT_BYTES = 1024 * 1024;
export const maximumCodexAssistantOutputBytes = 2 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function positiveTimeout(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function promiseWithTimeout<T>(promise: Promise<T>, timeoutMs: number, error: Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(error), timeoutMs);
    timer.unref();
    void promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (reason: unknown) => {
        clearTimeout(timer);
        reject(reason);
      },
    );
  });
}

function approvalKind(method: string): CodexApprovalKind | null {
  switch (method) {
    case COMMAND_APPROVAL_METHOD:
      return "commandExecution";
    case FILE_APPROVAL_METHOD:
      return "fileChange";
    case PERMISSIONS_APPROVAL_METHOD:
      return "permissions";
    default:
      return null;
  }
}

async function resolveApproval(
  serverRequest: RpcServerRequest,
  expectedThreadId: string,
  currentTurnId: () => string | null,
  handler: CodexApprovalHandler | undefined,
  approvalTimeoutMs: number,
): Promise<unknown> {
  const kind = approvalKind(serverRequest.method);
  if (kind === null) {
    throw new CodexRpcError(-32_601, "Method not supported by Telegram proxy", {
      method: serverRequest.method,
    });
  }
  if (!isRecord(serverRequest.params)) {
    throw new CodexRpcError(-32_602, "Approval request parameters are invalid", {
      method: serverRequest.method,
    });
  }
  const params = serverRequest.params;
  const requestThreadId = optionalString(params.threadId);
  const requestTurnId = optionalString(params.turnId);
  const activeTurnId = currentTurnId();
  if (
    requestThreadId !== expectedThreadId ||
    (activeTurnId !== null && requestTurnId !== undefined && requestTurnId !== activeTurnId)
  ) {
    throw new CodexRpcError(-32_602, "Approval request does not belong to the active turn", {
      method: serverRequest.method,
    });
  }

  const permissions = isRecord(params.permissions) ? params.permissions : undefined;
  const approvalRequest: CodexApprovalRequest = {
    requestId: serverRequest.id,
    kind,
    method: serverRequest.method,
    threadId: expectedThreadId,
    turnId: requestTurnId,
    itemId: optionalString(params.itemId),
    reason: optionalString(params.reason),
    permissions,
    rawParams: params,
  };

  let decision: CodexApprovalDecision = "deny";
  if (handler !== undefined) {
    try {
      const candidate = await promiseWithTimeout(
        Promise.resolve(handler(approvalRequest)),
        approvalTimeoutMs,
        new CodexRpcTimeoutError(serverRequest.method, approvalTimeoutMs),
      );
      decision = candidate === "allow_once" ? "allow_once" : "deny";
    } catch {
      decision = "deny";
    }
  }

  if (kind === "permissions") {
    return {
      permissions: decision === "allow_once" ? (permissions ?? {}) : {},
      scope: "turn",
    };
  }
  return { decision: decision === "allow_once" ? "accept" : "decline" };
}

function notificationThreadId(notification: RpcNotification): string | undefined {
  return isRecord(notification.params) ? optionalString(notification.params.threadId) : undefined;
}

function notificationTurnId(notification: RpcNotification): string | undefined {
  if (!isRecord(notification.params)) {
    return undefined;
  }
  const direct = optionalString(notification.params.turnId);
  if (direct !== undefined) {
    return direct;
  }
  return isRecord(notification.params.turn)
    ? optionalString(notification.params.turn.id)
    : undefined;
}

async function closePreservingError(
  connection: CodexRpcConnection,
  primaryError: unknown,
): Promise<void> {
  try {
    await connection.close();
  } catch (closeError) {
    if (primaryError === undefined) {
      throw closeError;
    }
  }
}

function throwIfTurnAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new CodexProcessError("Codex turn was cancelled by the local proxy");
  }
}

function normalizeTurnOptions(options: CommonCodexTurnOptions): NormalizedTurnOptions {
  if (options.input.trim().length === 0) {
    throw new CodexProtocolError("Codex turn input cannot be empty");
  }
  if (Buffer.byteLength(options.input, "utf8") > MAX_INPUT_BYTES) {
    throw new CodexProtocolError(`Codex turn input exceeds ${MAX_INPUT_BYTES} bytes`);
  }
  const requestTimeoutMs = positiveTimeout(
    options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    "requestTimeoutMs",
  );
  const completionTimeoutMs = positiveTimeout(
    options.completionTimeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS,
    "completionTimeoutMs",
  );
  const approvalTimeoutMs = positiveTimeout(
    options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    "approvalTimeoutMs",
  );
  const maxAssistantOutputBytes = positiveTimeout(
    options.maxAssistantOutputBytes ?? maximumCodexAssistantOutputBytes,
    "maxAssistantOutputBytes",
  );
  if (maxAssistantOutputBytes > maximumCodexAssistantOutputBytes) {
    throw new RangeError(
      `maxAssistantOutputBytes cannot exceed ${maximumCodexAssistantOutputBytes}`,
    );
  }

  return {
    requestTimeoutMs,
    completionTimeoutMs,
    approvalTimeoutMs,
    maxAssistantOutputBytes,
  };
}

function threadListOptions(options: CommonCodexTurnOptions): ListVscodeThreadsOptions {
  return {
    ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
    ...(options.maxPages === undefined ? {} : { maxPages: options.maxPages }),
  };
}

interface StartTurnOnConnectionOptions extends CodexTurnCallbacks, NormalizedTurnOptions {
  readonly connection: CodexRpcConnection;
  readonly threadId: string;
  readonly input: string;
  readonly signal: AbortSignal | undefined;
  readonly removeAbortListener: () => void;
  readonly afterCompletion: (() => Promise<void>) | undefined;
}

async function startTurnOnConnection(
  options: StartTurnOnConnectionOptions,
): Promise<CodexTurnHandle> {
  const {
    connection,
    threadId,
    requestTimeoutMs,
    completionTimeoutMs,
    approvalTimeoutMs,
    maxAssistantOutputBytes,
  } = options;
  let turnId: string | null = null;
  let streamedText = "";
  let streamedBytes = 0;
  let finalText = "";
  let completionSettled = false;
  let resolveCompletion!: (event: TurnCompletionEvent) => void;
  let rejectCompletion!: (error: Error) => void;
  const rawCompletion = new Promise<TurnCompletionEvent>((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });

  const removeNotificationListener = connection.onNotification((notification) => {
    const eventThreadId = notificationThreadId(notification);
    if (eventThreadId !== undefined && eventThreadId !== threadId) {
      return;
    }
    const eventTurnId = notificationTurnId(notification);
    if (turnId === null && eventTurnId !== undefined) {
      turnId = eventTurnId;
    }
    if (turnId !== null && eventTurnId !== undefined && eventTurnId !== turnId) {
      return;
    }

    if (notification.method === "item/agentMessage/delta" && isRecord(notification.params)) {
      const delta = optionalString(notification.params.delta);
      if (delta !== undefined) {
        const deltaBytes = Buffer.byteLength(delta, "utf8");
        if (streamedBytes + deltaBytes > maxAssistantOutputBytes) {
          if (!completionSettled) {
            completionSettled = true;
            rejectCompletion(
              new CodexProtocolError(
                `Codex assistant output exceeds ${maxAssistantOutputBytes} bytes`,
              ),
            );
          }
          return;
        }
        streamedBytes += deltaBytes;
        streamedText += delta;
        try {
          options.onAgentDelta?.(delta);
        } catch {
          // Transport callbacks are isolated from the native stream.
        }
      }
      return;
    }

    if (notification.method === "item/completed" && isRecord(notification.params)) {
      const item = notification.params.item;
      if (isRecord(item) && item.type === "agentMessage" && typeof item.text === "string") {
        if (Buffer.byteLength(item.text, "utf8") > maxAssistantOutputBytes) {
          if (!completionSettled) {
            completionSettled = true;
            rejectCompletion(
              new CodexProtocolError(
                `Codex final assistant message exceeds ${maxAssistantOutputBytes} bytes`,
              ),
            );
          }
          return;
        }
        finalText = item.text;
        try {
          options.onAgentFinal?.(item.text);
        } catch {
          // Transport callbacks are isolated from the native stream.
        }
      }
      return;
    }

    if (
      notification.method === "turn/completed" &&
      isRecord(notification.params) &&
      isRecord(notification.params.turn) &&
      !completionSettled
    ) {
      completionSettled = true;
      const turn = notification.params.turn;
      resolveCompletion({
        status: optionalString(turn.status) ?? "unknown",
        error: turn.error,
      });
    }
  });

  const removeCloseListener = connection.onClose((error) => {
    if (!completionSettled) {
      completionSettled = true;
      rejectCompletion(
        error ?? new CodexProcessError("Codex app-server closed before turn completion"),
      );
    }
  });

  connection.setServerRequestHandler((request) =>
    resolveApproval(
      request,
      threadId,
      () => turnId,
      options.onApproval,
      approvalTimeoutMs,
    ),
  );

  let startResponse: unknown;
  try {
    startResponse = await connection.request<unknown>(
      "turn/start",
      {
        threadId,
        input: [{ type: "text", text: options.input }],
      },
      { timeoutMs: requestTimeoutMs },
    );
    throwIfTurnAborted(options.signal);
  } catch (error) {
    removeNotificationListener();
    removeCloseListener();
    connection.setServerRequestHandler(null);
    if (isActiveWriterConflict(error)) {
      throw new CodexBusyError(threadId, { cause: error });
    }
    throw error;
  }
  if (
    !isRecord(startResponse) ||
    !isRecord(startResponse.turn) ||
    typeof startResponse.turn.id !== "string"
  ) {
    removeNotificationListener();
    removeCloseListener();
    connection.setServerRequestHandler(null);
    throw new CodexProtocolError("Codex turn/start returned an invalid response");
  }
  const responseTurnId = startResponse.turn.id;
  if (turnId !== null && turnId !== responseTurnId) {
    removeNotificationListener();
    removeCloseListener();
    connection.setServerRequestHandler(null);
    throw new CodexProtocolError("Codex turn/start returned a mismatched turn ID");
  }
  turnId = responseTurnId;

  const completion = (async (): Promise<CodexTurnResult> => {
    let completionError: unknown;
    try {
      const event = await promiseWithTimeout(
        rawCompletion,
        completionTimeoutMs,
        new CodexRpcTimeoutError("turn/completed", completionTimeoutMs),
      );
      await options.afterCompletion?.();
      return {
        threadId,
        turnId: responseTurnId,
        status: event.status,
        streamedText,
        finalText: finalText.length > 0 ? finalText : streamedText,
        error: event.error,
      };
    } catch (error) {
      completionError = error;
      throw error;
    } finally {
      options.removeAbortListener();
      removeNotificationListener();
      removeCloseListener();
      connection.setServerRequestHandler(null);
      await closePreservingError(connection, completionError);
    }
  })();

  return {
    threadId,
    turnId: responseTurnId,
    completion,
    interrupt: async () => {
      await connection.request<unknown>(
        "turn/interrupt",
        { threadId, turnId: responseTurnId },
        { timeoutMs: requestTimeoutMs },
      );
    },
  };
}

async function startOwnedCodexTurn(
  options: CommonCodexTurnOptions,
  prepareThread: (context: PrepareThreadContext) => Promise<PreparedThread>,
): Promise<CodexTurnHandle> {
  const normalized = normalizeTurnOptions(options);
  throwIfTurnAborted(options.signal);
  const workspaceRoot = await canonicalizeWorkspaceRoot(options.workspaceRoot);
  throwIfTurnAborted(options.signal);
  const connection =
    options.signal === undefined
      ? await options.connectionFactory(workspaceRoot)
      : await options.connectionFactory(workspaceRoot, { signal: options.signal });
  let setupError: unknown;
  const abortConnection = (): void => {
    try {
      void connection.close().catch(() => undefined);
    } catch {
      // Abort is best effort; the request/completion path retains its own error.
    }
  };
  const removeAbortListener = (): void => {
    options.signal?.removeEventListener("abort", abortConnection);
  };
  options.signal?.addEventListener("abort", abortConnection, { once: true });

  try {
    throwIfTurnAborted(options.signal);
    const prepared = await prepareThread({
      connection,
      workspaceRoot,
      requestTimeoutMs: normalized.requestTimeoutMs,
    });
    throwIfTurnAborted(options.signal);
    return await startTurnOnConnection({
      connection,
      threadId: prepared.threadId,
      input: options.input,
      signal: options.signal,
      removeAbortListener,
      afterCompletion: prepared.afterCompletion,
      ...normalized,
      ...(options.onAgentDelta === undefined ? {} : { onAgentDelta: options.onAgentDelta }),
      ...(options.onAgentFinal === undefined ? {} : { onAgentFinal: options.onAgentFinal }),
      ...(options.onApproval === undefined ? {} : { onApproval: options.onApproval }),
    });
  } catch (error) {
    setupError = error;
    throw error;
  } finally {
    if (setupError !== undefined) {
      removeAbortListener();
      connection.setServerRequestHandler(null);
      await closePreservingError(connection, setupError);
    }
  }
}

export async function startCodexTurn(options: StartCodexTurnOptions): Promise<CodexTurnHandle> {
  assertCodexThreadId(options.threadId);
  return startOwnedCodexTurn(options, async ({
    connection,
    workspaceRoot,
    requestTimeoutMs,
  }) => {
    await authorizeVscodeThread(
      connection,
      workspaceRoot,
      options.threadId,
      threadListOptions(options),
    );
    throwIfTurnAborted(options.signal);

    let resumeResponse: unknown;
    try {
      resumeResponse = await connection.request<unknown>(
        "thread/resume",
        { threadId: options.threadId },
        { timeoutMs: requestTimeoutMs },
      );
      throwIfTurnAborted(options.signal);
    } catch (error) {
      if (isActiveWriterConflict(error)) {
        throw new CodexBusyError(options.threadId, { cause: error });
      }
      throw error;
    }
    if (!isRecord(resumeResponse) || !isRecord(resumeResponse.thread)) {
      throw new CodexProtocolError("Codex thread/resume returned an invalid response");
    }
    const resumedThread = resumeResponse.thread;
    if (resumedThread.id !== options.threadId || typeof resumedThread.cwd !== "string") {
      throw new CodexThreadAuthorizationError(options.threadId, workspaceRoot);
    }
    let resumedCwd: string;
    try {
      resumedCwd = await realpath(resumedThread.cwd);
    } catch {
      throw new CodexThreadAuthorizationError(options.threadId, workspaceRoot);
    }
    if (!areEquivalentPaths(workspaceRoot, resumedCwd)) {
      throw new CodexThreadAuthorizationError(options.threadId, workspaceRoot);
    }

    return { threadId: options.threadId };
  });
}

export async function startNewCodexTurn(
  options: StartNewCodexTurnOptions,
): Promise<CodexTurnHandle> {
  return startOwnedCodexTurn(options, async ({
    connection,
    workspaceRoot,
    requestTimeoutMs,
  }) => {
    const startResponse = await connection.request<unknown>(
      "thread/start",
      {
        cwd: workspaceRoot,
        ephemeral: false,
        threadSource: "user",
      },
      { timeoutMs: requestTimeoutMs },
    );
    throwIfTurnAborted(options.signal);
    if (!isRecord(startResponse) || !isRecord(startResponse.thread)) {
      throw new CodexProtocolError("Codex thread/start returned an invalid response");
    }
    const createdThread = startResponse.thread;
    if (typeof createdThread.id !== "string") {
      throw new CodexProtocolError("Codex thread/start returned an invalid thread ID");
    }
    assertCodexThreadId(createdThread.id);
    const threadId = createdThread.id;
    if (createdThread.source !== "vscode" || typeof createdThread.cwd !== "string") {
      throw new CodexThreadAuthorizationError(threadId, workspaceRoot);
    }
    let createdCwd: string;
    try {
      createdCwd = await realpath(createdThread.cwd);
    } catch {
      throw new CodexThreadAuthorizationError(threadId, workspaceRoot);
    }
    if (!areEquivalentPaths(workspaceRoot, createdCwd)) {
      throw new CodexThreadAuthorizationError(threadId, workspaceRoot);
    }

    await options.onThreadCreated(threadId);
    throwIfTurnAborted(options.signal);

    return {
      threadId,
      afterCompletion: async () => {
        await authorizeVscodeThread(
          connection,
          workspaceRoot,
          threadId,
          threadListOptions(options),
        );
      },
    };
  });
}
