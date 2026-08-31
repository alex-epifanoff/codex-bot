export class CodexError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class CodexDiscoveryError extends CodexError {}

export class CodexVersionError extends CodexDiscoveryError {}

export class CodexProtocolError extends CodexError {}

export class CodexProcessError extends CodexError {
  public readonly exitCode: number | null;
  public readonly signal: NodeJS.Signals | null;
  public readonly stderrTail: string;

  public constructor(
    message: string,
    options: {
      exitCode?: number | null;
      signal?: NodeJS.Signals | null;
      stderrTail?: string;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.exitCode = options.exitCode ?? null;
    this.signal = options.signal ?? null;
    this.stderrTail = options.stderrTail ?? "";
  }
}

export class CodexRpcError extends CodexError {
  public readonly code: number;
  public readonly data: unknown;
  public readonly method: string | undefined;

  public constructor(
    code: number,
    message: string,
    options: { data?: unknown; method?: string; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.data = options.data;
    this.method = options.method;
  }
}

export class CodexRpcTimeoutError extends CodexRpcError {
  public readonly timeoutMs: number;

  public constructor(method: string, timeoutMs: number) {
    super(-32_001, `Codex RPC request timed out: ${method}`, { method });
    this.timeoutMs = timeoutMs;
  }
}

export class CodexBusyError extends CodexError {
  public readonly threadId: string;

  public constructor(threadId: string, options?: ErrorOptions) {
    super(`Codex thread ${threadId} is busy in another client`, options);
    this.threadId = threadId;
  }
}

export class CodexThreadAuthorizationError extends CodexError {
  public readonly threadId: string;
  public readonly workspaceRoot: string;

  public constructor(threadId: string, workspaceRoot: string, options?: ErrorOptions) {
    super(`Codex thread ${threadId} is not authorized for workspace ${workspaceRoot}`, options);
    this.threadId = threadId;
    this.workspaceRoot = workspaceRoot;
  }
}

export function isActiveWriterConflict(error: unknown): boolean {
  if (error instanceof CodexRpcError) {
    return error.message.includes("already has an active writer");
  }

  return error instanceof Error && error.message.includes("already has an active writer");
}
