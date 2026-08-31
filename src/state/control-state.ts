import { randomBytes } from "node:crypto";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

const STATE_MAX_BYTES = 64 * 1024;
const WORKSPACE_ID = /^[a-z][a-z0-9_-]{0,31}$/u;
const THREAD_ID = /^[A-Za-z0-9._:-]{1,160}$/u;

export interface SessionBinding {
  readonly workspaceId: string | null;
  readonly threadId: string | null;
}

export interface ControlState {
  readonly updateOffset: number;
  readonly binding: SessionBinding;
  readonly revision: number;
}

export class ControlStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ControlStateError";
  }
}

export function createInitialControlState(): ControlState {
  return Object.freeze({
    updateOffset: 0,
    binding: Object.freeze({ workspaceId: null, threadId: null }),
    revision: 0,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertExactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const actual = Object.keys(value);
  if (actual.length !== allowed.length || actual.some((key) => !allowed.includes(key))) {
    throw new ControlStateError(`${label} has unexpected or missing properties`);
  }
}

function requireNonNegativeSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ControlStateError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function validateWorkspaceId(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !WORKSPACE_ID.test(value)) {
    throw new ControlStateError("binding.workspaceId is invalid");
  }
  return value;
}

function validateThreadId(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !THREAD_ID.test(value)) {
    throw new ControlStateError("binding.threadId is invalid");
  }
  return value;
}

export function validateControlState(value: unknown): ControlState {
  if (!isRecord(value)) {
    throw new ControlStateError("State must be an object");
  }
  assertExactKeys(value, ["updateOffset", "binding", "revision"], "State");
  if (!isRecord(value.binding)) {
    throw new ControlStateError("binding must be an object");
  }
  assertExactKeys(value.binding, ["workspaceId", "threadId"], "binding");

  const workspaceId = validateWorkspaceId(value.binding.workspaceId);
  const threadId = validateThreadId(value.binding.threadId);
  if (workspaceId === null && threadId !== null) {
    throw new ControlStateError("A thread cannot be bound without a workspace");
  }

  return Object.freeze({
    updateOffset: requireNonNegativeSafeInteger(value.updateOffset, "updateOffset"),
    binding: Object.freeze({ workspaceId, threadId }),
    revision: requireNonNegativeSafeInteger(value.revision, "revision"),
  });
}

async function fsyncDirectoryBestEffort(directory: string): Promise<void> {
  let handle;
  try {
    handle = await open(directory, "r");
    await handle.sync();
  } catch (error) {
    const code = isRecord(error) && typeof error.code === "string" ? error.code : undefined;
    // Windows commonly refuses opening or syncing directories. The file itself
    // is always synced; directory sync remains best-effort for portability.
    if (!["EACCES", "EBADF", "EISDIR", "ENOTSUP", "EPERM"].includes(code ?? "")) {
      throw error;
    }
  } finally {
    await handle?.close();
  }
}

async function atomicWriteState(statePath: string, state: ControlState): Promise<void> {
  const directory = dirname(statePath);
  const temporaryPath = `${statePath}.tmp-${process.pid}-${randomBytes(12).toString("hex")}`;
  let handle;
  try {
    await mkdir(directory, { recursive: true });
    handle = await open(temporaryPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(state)}\n`, { encoding: "utf8" });
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporaryPath, statePath);
    await fsyncDirectoryBestEffort(directory);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

export class AtomicControlStateStore {
  readonly #statePath: string;
  #current: ControlState | undefined;
  #queue: Promise<void> = Promise.resolve();

  constructor(statePath: string) {
    if (statePath.length === 0) {
      throw new TypeError("statePath must not be empty");
    }
    this.#statePath = statePath;
  }

  get path(): string {
    return this.#statePath;
  }

  async load(): Promise<ControlState> {
    let result: ControlState | undefined;
    const operation = this.#queue.then(async () => {
      result = await this.#loadCurrent();
    });
    this.#queue = operation.catch(() => undefined);
    await operation;
    if (result === undefined) {
      throw new ControlStateError("State load did not produce a result");
    }
    return result;
  }

  async #loadCurrent(): Promise<ControlState> {
    if (this.#current !== undefined) return this.#current;
    try {
      const handle = await open(this.#statePath, "r");
      let bytes: Buffer;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > STATE_MAX_BYTES) {
          throw new ControlStateError(`State must be a regular file no larger than ${STATE_MAX_BYTES} bytes`);
        }
        bytes = await handle.readFile();
      } finally {
        await handle.close();
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(bytes.toString("utf8")) as unknown;
      } catch (error) {
        throw new ControlStateError(error instanceof Error ? `Invalid state JSON: ${error.message}` : "Invalid state JSON");
      }
      this.#current = validateControlState(parsed);
    } catch (error) {
      const code = isRecord(error) && typeof error.code === "string" ? error.code : undefined;
      if (code !== "ENOENT") throw error;
      this.#current = createInitialControlState();
    }
    return this.#current;
  }

  async advanceUpdateOffset(processedUpdateId: number): Promise<ControlState> {
    if (!Number.isSafeInteger(processedUpdateId) || processedUpdateId < 0 || processedUpdateId === Number.MAX_SAFE_INTEGER) {
      throw new ControlStateError("processedUpdateId must be a non-negative safe integer below MAX_SAFE_INTEGER");
    }
    return this.#mutate((state) => ({
      ...state,
      updateOffset: Math.max(state.updateOffset, processedUpdateId + 1),
    }));
  }

  async setBinding(workspaceId: string | null, threadId: string | null): Promise<ControlState> {
    const binding = validateControlState({
      updateOffset: 0,
      binding: { workspaceId, threadId },
      revision: 0,
    }).binding;
    return this.#mutate((state) => {
      if (state.binding.workspaceId === binding.workspaceId && state.binding.threadId === binding.threadId) {
        return state;
      }
      if (state.revision === Number.MAX_SAFE_INTEGER) {
        throw new ControlStateError("State revision is exhausted");
      }
      return {
        ...state,
        binding,
        revision: state.revision + 1,
      };
    });
  }

  async clearBinding(): Promise<ControlState> {
    return this.setBinding(null, null);
  }

  async #mutate(transform: (state: ControlState) => ControlState): Promise<ControlState> {
    let result: ControlState | undefined;
    const operation = this.#queue.then(async () => {
      const current = await this.#loadCurrent();
      const next = validateControlState(transform(current));
      if (
        next.updateOffset === current.updateOffset &&
        next.revision === current.revision &&
        next.binding.workspaceId === current.binding.workspaceId &&
        next.binding.threadId === current.binding.threadId
      ) {
        result = current;
        return;
      }
      await atomicWriteState(this.#statePath, next);
      this.#current = next;
      result = next;
    });
    this.#queue = operation.catch(() => undefined);
    await operation;
    if (result === undefined) {
      throw new ControlStateError("State mutation did not produce a result");
    }
    return result;
  }
}
