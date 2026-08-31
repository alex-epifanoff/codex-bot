import { realpath } from "node:fs/promises";
import path from "node:path";

import type { CodexConnectionFactory } from "./connection.js";
import { CodexProtocolError, CodexThreadAuthorizationError } from "./errors.js";
import type { CodexRpcConnection } from "./rpc.js";

export const VSCODE_SOURCE_KINDS = Object.freeze(["vscode"] as const);

export type CodexProtocolObject = Readonly<Record<string, unknown>>;

export interface CodexThreadSummary {
  readonly id: string;
  readonly cwd: string;
  readonly title: string;
  readonly source: unknown;
  readonly threadSource: string | undefined;
  readonly status: unknown;
  readonly createdAt: number | undefined;
  readonly updatedAt: number | undefined;
  readonly sourceKind: "vscode";
}

export interface AuthorizedCodexThread {
  readonly workspaceRoot: string;
  readonly thread: CodexThreadSummary;
}

export interface CodexThreadSnapshot {
  readonly id: string;
  readonly cwd: string;
  readonly title: string;
  readonly source: unknown;
  readonly threadSource: string | undefined;
  readonly status: unknown;
  readonly historyMode: string | undefined;
}

export interface CodexHistoryTurn {
  readonly id: string;
  readonly status: unknown;
  readonly items: readonly CodexProtocolObject[];
  readonly messages: readonly CodexHistoryMessage[];
}

export interface CodexHistoryMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
}

export interface CodexHistoryPage {
  readonly thread: CodexThreadSnapshot;
  readonly turns: readonly CodexHistoryTurn[];
  readonly nextCursor: string | null;
  readonly sortDirection: "asc" | "desc";
}

export interface ListVscodeThreadsOptions {
  readonly pageSize?: number;
  readonly maxPages?: number;
}

export interface ReadCodexHistoryOptions extends ListVscodeThreadsOptions {
  readonly cursor?: string | null;
  readonly limit?: number;
  readonly sortDirection?: "asc" | "desc";
}

const THREAD_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DEFAULT_LIST_PAGE_SIZE = 50;
const DEFAULT_MAX_LIST_PAGES = 20;
const MAX_LIST_PAGE_SIZE = 100;
const DEFAULT_HISTORY_PAGE_SIZE = 10;
const MAX_HISTORY_PAGE_SIZE = 50;
const MAX_CURSOR_LENGTH = 4_096;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function boundedInteger(value: number, minimum: number, maximum: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

export function assertCodexThreadId(threadId: string): void {
  if (!THREAD_ID_PATTERN.test(threadId)) {
    throw new CodexProtocolError("Invalid Codex thread ID");
  }
}

export async function canonicalizeWorkspaceRoot(workspaceRoot: string): Promise<string> {
  if (!path.isAbsolute(workspaceRoot)) {
    throw new CodexThreadAuthorizationError("<unknown>", workspaceRoot);
  }
  try {
    return await realpath(workspaceRoot);
  } catch (error) {
    throw new CodexThreadAuthorizationError("<unknown>", workspaceRoot, { cause: error });
  }
}

export function areEquivalentPaths(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalize = (value: string): string => {
    const resolved = path.normalize(path.resolve(value));
    return platform === "win32" ? resolved.toLocaleLowerCase("en-US") : resolved;
  };
  return normalize(left) === normalize(right);
}

function parseThreadSummary(value: unknown): CodexThreadSummary | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.cwd !== "string") {
    return null;
  }
  if (!THREAD_ID_PATTERN.test(value.id)) {
    return null;
  }

  // Fail closed if a future/broken server ignores sourceKinds. P0 confirmed that
  // native VS Code rows carry source: "vscode" and threadSource: null.
  if (value.source !== "vscode") {
    return null;
  }

  const title =
    optionalString(value.name) ??
    optionalString(value.title) ??
    optionalString(value.preview) ??
    "Untitled Codex conversation";
  const threadSource = optionalString(value.threadSource) ?? optionalString(value.thread_source);
  return {
    id: value.id,
    cwd: value.cwd,
    title,
    source: value.source,
    threadSource,
    status: value.status,
    createdAt: optionalNumber(value.createdAt) ?? optionalNumber(value.created_at),
    updatedAt: optionalNumber(value.updatedAt) ?? optionalNumber(value.updated_at),
    sourceKind: "vscode",
  };
}

function parseCursor(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CURSOR_LENGTH) {
    throw new CodexProtocolError("Codex returned an invalid pagination cursor");
  }
  return value;
}

async function listVscodeThreadsOnConnection(
  connection: CodexRpcConnection,
  workspaceRoot: string,
  options: ListVscodeThreadsOptions = {},
): Promise<readonly CodexThreadSummary[]> {
  const pageSize = boundedInteger(
    options.pageSize ?? DEFAULT_LIST_PAGE_SIZE,
    1,
    MAX_LIST_PAGE_SIZE,
    "pageSize",
  );
  const maxPages = boundedInteger(
    options.maxPages ?? DEFAULT_MAX_LIST_PAGES,
    1,
    100,
    "maxPages",
  );
  const threads: CodexThreadSummary[] = [];
  const seenThreadIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;

  for (let page = 0; page < maxPages; page += 1) {
    const response = await connection.request<unknown>("thread/list", {
      cursor,
      limit: pageSize,
      sortKey: "updated_at",
      archived: false,
      sourceKinds: VSCODE_SOURCE_KINDS,
      cwd: workspaceRoot,
      useStateDbOnly: true,
    });
    if (!isRecord(response) || !Array.isArray(response.data)) {
      throw new CodexProtocolError("Codex thread/list returned an invalid response");
    }

    for (const candidate of response.data) {
      const thread = parseThreadSummary(candidate);
      if (thread !== null && !seenThreadIds.has(thread.id)) {
        seenThreadIds.add(thread.id);
        threads.push(thread);
      }
    }

    const nextCursor = parseCursor(response.nextCursor);
    if (nextCursor === null) {
      return threads;
    }
    if (seenCursors.has(nextCursor)) {
      throw new CodexProtocolError("Codex thread/list repeated a pagination cursor");
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  throw new CodexProtocolError(`Codex thread/list exceeded ${maxPages} pages`);
}

async function closePreservingPrimaryError(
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

export async function listVscodeThreads(
  connectionFactory: CodexConnectionFactory,
  workspaceRoot: string,
  options: ListVscodeThreadsOptions = {},
): Promise<readonly CodexThreadSummary[]> {
  const canonicalRoot = await canonicalizeWorkspaceRoot(workspaceRoot);
  const connection = await connectionFactory(canonicalRoot);
  let primaryError: unknown;
  try {
    return await listVscodeThreadsOnConnection(connection, canonicalRoot, options);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    await closePreservingPrimaryError(connection, primaryError);
  }
}

export async function authorizeVscodeThread(
  connection: CodexRpcConnection,
  workspaceRoot: string,
  threadId: string,
  options: ListVscodeThreadsOptions = {},
): Promise<AuthorizedCodexThread> {
  assertCodexThreadId(threadId);
  const canonicalRoot = await canonicalizeWorkspaceRoot(workspaceRoot);
  const threads = await listVscodeThreadsOnConnection(connection, canonicalRoot, options);
  const thread = threads.find((candidate) => candidate.id === threadId);
  if (thread === undefined) {
    throw new CodexThreadAuthorizationError(threadId, canonicalRoot);
  }

  let canonicalThreadCwd: string;
  try {
    canonicalThreadCwd = await realpath(thread.cwd);
  } catch {
    throw new CodexThreadAuthorizationError(threadId, canonicalRoot);
  }
  if (!areEquivalentPaths(canonicalRoot, canonicalThreadCwd)) {
    throw new CodexThreadAuthorizationError(threadId, canonicalRoot);
  }

  return { workspaceRoot: canonicalRoot, thread };
}

function parseThreadSnapshot(value: unknown, fallbackTitle: string): CodexThreadSnapshot {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.cwd !== "string") {
    throw new CodexProtocolError("Codex thread/read returned an invalid thread");
  }
  return {
    id: value.id,
    cwd: value.cwd,
    title:
      optionalString(value.name) ??
      optionalString(value.title) ??
      optionalString(value.preview) ??
      fallbackTitle,
    source: value.source,
    threadSource: optionalString(value.threadSource) ?? optionalString(value.thread_source),
    status: value.status,
    historyMode: optionalString(value.historyMode) ?? optionalString(value.history_mode),
  };
}

function parseHistoryTurns(value: unknown): readonly CodexHistoryTurn[] {
  if (!Array.isArray(value)) {
    throw new CodexProtocolError("Codex thread/turns/list returned invalid turn data");
  }
  return value.map((candidate) => {
    if (!isRecord(candidate) || typeof candidate.id !== "string" || !Array.isArray(candidate.items)) {
      throw new CodexProtocolError("Codex thread/turns/list returned an invalid turn");
    }
    const items = candidate.items.map((item) => {
      if (!isRecord(item)) {
        throw new CodexProtocolError("Codex history contains an invalid item");
      }
      return item;
    });
    const messages: CodexHistoryMessage[] = [];
    for (const item of items) {
      if (item.type === "agentMessage" && typeof item.text === "string") {
        messages.push({
          id: optionalString(item.id) ?? `${candidate.id}:assistant:${messages.length}`,
          role: "assistant",
          text: item.text,
        });
        continue;
      }
      if (item.type !== "userMessage" || !Array.isArray(item.content)) {
        continue;
      }
      const text = item.content
        .filter((part): part is Record<string, unknown> => isRecord(part))
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text as string)
        .join("");
      if (text.length > 0) {
        messages.push({
          id: optionalString(item.id) ?? `${candidate.id}:user:${messages.length}`,
          role: "user",
          text,
        });
      }
    }
    return { id: candidate.id, status: candidate.status, items, messages };
  });
}

export async function readVscodeThreadHistory(
  connectionFactory: CodexConnectionFactory,
  workspaceRoot: string,
  threadId: string,
  options: ReadCodexHistoryOptions = {},
): Promise<CodexHistoryPage> {
  assertCodexThreadId(threadId);
  const canonicalRoot = await canonicalizeWorkspaceRoot(workspaceRoot);
  const limit = boundedInteger(
    options.limit ?? DEFAULT_HISTORY_PAGE_SIZE,
    1,
    MAX_HISTORY_PAGE_SIZE,
    "limit",
  );
  const sortDirection = options.sortDirection ?? "desc";
  const cursor = options.cursor ?? null;
  if (cursor !== null && (cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH)) {
    throw new CodexProtocolError("Invalid Codex history cursor");
  }

  const connection = await connectionFactory(canonicalRoot);
  let primaryError: unknown;
  try {
    const authorized = await authorizeVscodeThread(connection, canonicalRoot, threadId, options);
    const readResponse = await connection.request<unknown>("thread/read", {
      threadId,
      includeTurns: false,
    });
    if (!isRecord(readResponse) || !isRecord(readResponse.thread)) {
      throw new CodexProtocolError("Codex thread/read returned an invalid response");
    }
    const thread = parseThreadSnapshot(readResponse.thread, authorized.thread.title);
    let canonicalReadCwd: string;
    try {
      canonicalReadCwd = await realpath(thread.cwd);
    } catch {
      throw new CodexThreadAuthorizationError(threadId, canonicalRoot);
    }
    if (thread.id !== threadId || !areEquivalentPaths(canonicalRoot, canonicalReadCwd)) {
      throw new CodexThreadAuthorizationError(threadId, canonicalRoot);
    }

    const historyResponse = await connection.request<unknown>("thread/turns/list", {
      threadId,
      cursor,
      limit,
      sortDirection,
      itemsView: "full",
    });
    if (!isRecord(historyResponse)) {
      throw new CodexProtocolError("Codex thread/turns/list returned an invalid response");
    }
    return {
      thread,
      turns: parseHistoryTurns(historyResponse.data),
      nextCursor: parseCursor(historyResponse.nextCursor),
      sortDirection,
    };
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    await closePreservingPrimaryError(connection, primaryError);
  }
}
