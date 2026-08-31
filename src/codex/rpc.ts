import type { ChildProcessWithoutNullStreams } from "node:child_process";

import {
  CodexProcessError,
  CodexProtocolError,
  CodexRpcError,
  CodexRpcTimeoutError,
} from "./errors.js";

export type RpcId = number | string;

export interface RpcNotification {
  readonly method: string;
  readonly params: unknown;
}

export interface RpcServerRequest extends RpcNotification {
  readonly id: RpcId;
}

export type RpcServerRequestHandler = (request: RpcServerRequest) => Promise<unknown> | unknown;
export type RpcNotificationListener = (notification: RpcNotification) => void;
export type RpcCloseListener = (error: Error | null) => void;

export interface RpcRequestOptions {
  readonly timeoutMs?: number;
}

export interface CodexClientInfo {
  readonly name: string;
  readonly title: string;
  readonly version: string;
}

export interface CodexInitializeResult {
  readonly userAgent?: string;
  readonly codexHome?: string;
  readonly platformFamily?: string;
  readonly platformOs?: string;
  readonly [key: string]: unknown;
}

export interface CodexRpcConnection {
  readonly stderrTail: string;
  initialize(clientInfo: CodexClientInfo): Promise<CodexInitializeResult>;
  request<TResult>(
    method: string,
    params?: Readonly<Record<string, unknown>>,
    options?: RpcRequestOptions,
  ): Promise<TResult>;
  notify(method: string, params?: Readonly<Record<string, unknown>>): Promise<void>;
  onNotification(listener: RpcNotificationListener): () => void;
  onClose(listener: RpcCloseListener): () => void;
  setServerRequestHandler(handler: RpcServerRequestHandler | null): void;
  close(): Promise<void>;
}

export interface NdjsonRpcClientOptions {
  readonly requestTimeoutMs?: number;
  readonly serverRequestTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly maxLineBytes?: number;
  readonly maxPendingRequests?: number;
  readonly maxConcurrentServerRequests?: number;
  readonly maxStderrBytes?: number;
}

interface PendingRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

interface RpcErrorShape {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_SERVER_REQUEST_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_PENDING_REQUESTS = 64;
const DEFAULT_MAX_CONCURRENT_SERVER_REQUESTS = 16;
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRpcId(value: unknown): value is RpcId {
  return typeof value === "number" || typeof value === "string";
}

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function rpcErrorFromShape(shape: RpcErrorShape, method: string | undefined): CodexRpcError {
  const options: { data?: unknown; method?: string } = {};
  if (shape.data !== undefined) {
    options.data = shape.data;
  }
  if (method !== undefined) {
    options.method = method;
  }
  return new CodexRpcError(shape.code, shape.message, options);
}

function parseRpcError(value: unknown): RpcErrorShape | null {
  if (!isRecord(value) || typeof value.code !== "number" || typeof value.message !== "string") {
    return null;
  }
  return hasOwn(value, "data")
    ? { code: value.code, message: value.message, data: value.data }
    : { code: value.code, message: value.message };
}

function timeout<T>(promise: Promise<T>, timeoutMs: number, error: Error): Promise<T> {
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

export class NdjsonRpcClient implements CodexRpcConnection {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #requestTimeoutMs: number;
  readonly #serverRequestTimeoutMs: number;
  readonly #closeTimeoutMs: number;
  readonly #maxLineBytes: number;
  readonly #maxPendingRequests: number;
  readonly #maxConcurrentServerRequests: number;
  readonly #maxStderrBytes: number;
  readonly #pending = new Map<number, PendingRequest>();
  readonly #notificationListeners = new Set<RpcNotificationListener>();
  readonly #closeListeners = new Set<RpcCloseListener>();
  readonly #exited: Promise<void>;
  #resolveExited!: () => void;
  #nextId = 1;
  #stdoutBuffer = Buffer.alloc(0);
  #stderrBuffer = Buffer.alloc(0);
  #writeQueue: Promise<void> = Promise.resolve();
  #serverRequestHandler: RpcServerRequestHandler | null = null;
  #activeServerRequests = 0;
  #state: "open" | "closing" | "closed" = "open";
  #failure: Error | null = null;
  #closeNotified = false;
  #processFinalized = false;

  public constructor(child: ChildProcessWithoutNullStreams, options: NdjsonRpcClientOptions = {}) {
    this.#child = child;
    this.#requestTimeoutMs = positiveInteger(
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      "requestTimeoutMs",
    );
    this.#serverRequestTimeoutMs = positiveInteger(
      options.serverRequestTimeoutMs ?? DEFAULT_SERVER_REQUEST_TIMEOUT_MS,
      "serverRequestTimeoutMs",
    );
    this.#closeTimeoutMs = positiveInteger(
      options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS,
      "closeTimeoutMs",
    );
    this.#maxLineBytes = positiveInteger(
      options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
      "maxLineBytes",
    );
    this.#maxPendingRequests = positiveInteger(
      options.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS,
      "maxPendingRequests",
    );
    this.#maxConcurrentServerRequests = positiveInteger(
      options.maxConcurrentServerRequests ?? DEFAULT_MAX_CONCURRENT_SERVER_REQUESTS,
      "maxConcurrentServerRequests",
    );
    this.#maxStderrBytes = positiveInteger(
      options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES,
      "maxStderrBytes",
    );
    this.#exited = new Promise<void>((resolve) => {
      this.#resolveExited = resolve;
    });

    child.stdout.on("data", (chunk: Buffer | string) => this.#onStdout(chunk));
    child.stderr.on("data", (chunk: Buffer | string) => this.#onStderr(chunk));
    child.once("error", (error) => {
      const failure = new CodexProcessError("Could not start Codex app-server", {
        cause: error,
        stderrTail: this.stderrTail,
      });
      this.#failure ??= failure;
      this.#fatal(failure);
    });
    child.once("exit", (exitCode, signal) => this.#onExit(exitCode, signal));
    child.once("close", (exitCode, signal) => this.#onExit(exitCode, signal));
  }

  public get stderrTail(): string {
    return this.#stderrBuffer.toString("utf8");
  }

  public async initialize(clientInfo: CodexClientInfo): Promise<CodexInitializeResult> {
    const result = await this.request<CodexInitializeResult>("initialize", {
      clientInfo,
      capabilities: { experimentalApi: true },
    });
    await this.notify("initialized", {});
    return result;
  }

  public request<TResult>(
    method: string,
    params: Readonly<Record<string, unknown>> = {},
    options: RpcRequestOptions = {},
  ): Promise<TResult> {
    this.#assertOpen();
    if (this.#pending.size >= this.#maxPendingRequests) {
      return Promise.reject(
        new CodexProtocolError(
          `Codex RPC pending-request limit reached (${this.#maxPendingRequests})`,
        ),
      );
    }

    const timeoutMs = positiveInteger(options.timeoutMs ?? this.#requestTimeoutMs, "timeoutMs");
    const id = this.#nextRequestId();
    return new Promise<TResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending.delete(id)) {
          reject(new CodexRpcTimeoutError(method, timeoutMs));
        }
      }, timeoutMs);
      timer.unref();

      this.#pending.set(id, {
        method,
        resolve: (value) => resolve(value as TResult),
        reject,
        timer,
      });

      void this.#send({ jsonrpc: "2.0", id, method, params }).catch((error: unknown) => {
        const pending = this.#pending.get(id);
        if (pending !== undefined) {
          this.#pending.delete(id);
          clearTimeout(pending.timer);
          pending.reject(error instanceof Error ? error : new CodexProcessError("RPC write failed"));
        }
      });
    });
  }

  public notify(
    method: string,
    params: Readonly<Record<string, unknown>> = {},
  ): Promise<void> {
    this.#assertOpen();
    return this.#send({ jsonrpc: "2.0", method, params });
  }

  public onNotification(listener: RpcNotificationListener): () => void {
    this.#notificationListeners.add(listener);
    return () => this.#notificationListeners.delete(listener);
  }

  public onClose(listener: RpcCloseListener): () => void {
    if (this.#state === "closed") {
      queueMicrotask(() => listener(this.#failure));
      return () => undefined;
    }
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  public setServerRequestHandler(handler: RpcServerRequestHandler | null): void {
    this.#serverRequestHandler = handler;
  }

  public async close(): Promise<void> {
    if (this.#state === "closed") {
      return;
    }
    if (this.#state === "open") {
      this.#state = "closing";
      this.#child.stdin.end();
    }

    const firstWait = await Promise.race([
      this.#exited.then(() => true),
      new Promise<false>((resolve) => {
        const timer = setTimeout(() => resolve(false), this.#closeTimeoutMs);
        timer.unref();
      }),
    ]);
    if (firstWait) {
      return;
    }

    this.#child.kill();
    const killed = await Promise.race([
      this.#exited.then(() => true),
      new Promise<false>((resolve) => {
        const timer = setTimeout(() => resolve(false), this.#closeTimeoutMs);
        timer.unref();
      }),
    ]);
    if (!killed) {
      throw new CodexProcessError("Codex app-server did not exit after termination", {
        stderrTail: this.stderrTail,
      });
    }
  }

  #assertOpen(): void {
    if (this.#state !== "open") {
      throw new CodexProcessError("Codex app-server connection is closed", {
        stderrTail: this.stderrTail,
      });
    }
  }

  #nextRequestId(): number {
    if (this.#nextId >= Number.MAX_SAFE_INTEGER) {
      if (this.#pending.size > 0) {
        throw new CodexProtocolError("Codex RPC request ID space exhausted");
      }
      this.#nextId = 1;
    }
    return this.#nextId++;
  }

  #send(message: Readonly<Record<string, unknown>>): Promise<void> {
    let encoded: Buffer;
    try {
      encoded = Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
    } catch (error) {
      return Promise.reject(new CodexProtocolError("Could not serialize Codex RPC message", {
        cause: error,
      }));
    }
    if (encoded.byteLength > this.#maxLineBytes) {
      return Promise.reject(
        new CodexProtocolError(`Outgoing Codex RPC message exceeds ${this.#maxLineBytes} bytes`),
      );
    }

    const operation = this.#writeQueue.then(
      () =>
        new Promise<void>((resolve, reject) => {
          if (this.#state === "closed" || this.#child.stdin.destroyed) {
            reject(
              new CodexProcessError("Codex app-server stdin is closed", {
                stderrTail: this.stderrTail,
              }),
            );
            return;
          }
          this.#child.stdin.write(encoded, (error?: Error | null) => {
            if (error === undefined || error === null) {
              resolve();
            } else {
              reject(
                new CodexProcessError("Could not write to Codex app-server", {
                  cause: error,
                  stderrTail: this.stderrTail,
                }),
              );
            }
          });
        }),
    );
    this.#writeQueue = operation.catch(() => undefined);
    return operation;
  }

  #onStdout(chunk: Buffer | string): void {
    if (this.#state === "closed") {
      return;
    }
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.#stdoutBuffer = Buffer.concat([this.#stdoutBuffer, bytes]);

    let newline = this.#stdoutBuffer.indexOf(0x0a);
    while (newline >= 0) {
      if (newline > this.#maxLineBytes) {
        this.#fatal(
          new CodexProtocolError(`Incoming Codex RPC line exceeds ${this.#maxLineBytes} bytes`),
        );
        return;
      }
      let line = this.#stdoutBuffer.subarray(0, newline);
      this.#stdoutBuffer = this.#stdoutBuffer.subarray(newline + 1);
      if (line.at(-1) === 0x0d) {
        line = line.subarray(0, line.byteLength - 1);
      }
      if (line.byteLength > 0) {
        this.#parseLine(line.toString("utf8"));
      }
      newline = this.#stdoutBuffer.indexOf(0x0a);
    }

    if (this.#stdoutBuffer.byteLength > this.#maxLineBytes) {
      this.#fatal(
        new CodexProtocolError(`Incoming Codex RPC line exceeds ${this.#maxLineBytes} bytes`),
      );
    }
  }

  #onStderr(chunk: Buffer | string): void {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.#stderrBuffer = Buffer.concat([this.#stderrBuffer, bytes]);
    if (this.#stderrBuffer.byteLength > this.#maxStderrBytes) {
      this.#stderrBuffer = this.#stderrBuffer.subarray(
        this.#stderrBuffer.byteLength - this.#maxStderrBytes,
      );
    }
  }

  #parseLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line) as unknown;
    } catch (error) {
      this.#fatal(new CodexProtocolError("Codex app-server emitted invalid JSON", { cause: error }));
      return;
    }
    if (!isRecord(message)) {
      this.#fatal(new CodexProtocolError("Codex app-server emitted a non-object RPC message"));
      return;
    }

    if (typeof message.method === "string") {
      const params = hasOwn(message, "params") ? message.params : {};
      if (hasOwn(message, "id")) {
        if (!isRpcId(message.id)) {
          this.#fatal(new CodexProtocolError("Codex server request has an invalid ID"));
          return;
        }
        this.#handleServerRequest({ id: message.id, method: message.method, params });
      } else {
        const notification: RpcNotification = { method: message.method, params };
        for (const listener of [...this.#notificationListeners]) {
          try {
            listener(notification);
          } catch {
            // A consumer callback must not corrupt the protocol stream.
          }
        }
      }
      return;
    }

    if (!isRpcId(message.id)) {
      this.#fatal(new CodexProtocolError("Codex RPC response has an invalid ID"));
      return;
    }
    if (typeof message.id !== "number") {
      return;
    }
    const pending = this.#pending.get(message.id);
    if (pending === undefined) {
      return;
    }
    this.#pending.delete(message.id);
    clearTimeout(pending.timer);

    if (hasOwn(message, "error")) {
      const errorShape = parseRpcError(message.error);
      if (errorShape === null) {
        pending.reject(new CodexProtocolError("Codex RPC response contains an invalid error"));
      } else {
        pending.reject(rpcErrorFromShape(errorShape, pending.method));
      }
      return;
    }
    if (!hasOwn(message, "result")) {
      pending.reject(new CodexProtocolError("Codex RPC response has neither result nor error"));
      return;
    }
    pending.resolve(message.result);
  }

  #handleServerRequest(request: RpcServerRequest): void {
    if (this.#activeServerRequests >= this.#maxConcurrentServerRequests) {
      void this.#sendRpcError(request.id, -32_000, "Too many concurrent server requests");
      return;
    }

    const handler = this.#serverRequestHandler;
    if (handler === null) {
      void this.#sendRpcError(request.id, -32_601, "Method not supported by proxy");
      return;
    }

    this.#activeServerRequests += 1;
    void (async () => {
      try {
        const result = await timeout(
          Promise.resolve(handler(request)),
          this.#serverRequestTimeoutMs,
          new CodexRpcTimeoutError(request.method, this.#serverRequestTimeoutMs),
        );
        await this.#send({ jsonrpc: "2.0", id: request.id, result: result ?? null });
      } catch (error) {
        if (error instanceof CodexRpcError) {
          await this.#sendRpcError(request.id, error.code, error.message, error.data);
        } else {
          await this.#sendRpcError(request.id, -32_000, "Server request rejected by proxy");
        }
      } finally {
        this.#activeServerRequests -= 1;
      }
    })();
  }

  #sendRpcError(id: RpcId, code: number, message: string, data?: unknown): Promise<void> {
    const error: Record<string, unknown> = { code, message };
    if (data !== undefined) {
      error.data = data;
    }
    return this.#send({ jsonrpc: "2.0", id, error }).catch(() => undefined);
  }

  #fatal(error: Error): void {
    this.#failure ??= error;
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    if (this.#state === "open") {
      this.#state = "closing";
      this.#child.kill();
    }
  }

  #onExit(exitCode: number | null, signal: NodeJS.Signals | null): void {
    if (this.#processFinalized) {
      return;
    }
    this.#processFinalized = true;
    const wasClosing = this.#state === "closing";
    this.#state = "closed";
    if (!wasClosing && this.#failure === null) {
      this.#failure = new CodexProcessError("Codex app-server exited unexpectedly", {
        exitCode,
        signal,
        stderrTail: this.stderrTail,
      });
    }
    const rejection =
      this.#failure ??
      new CodexProcessError("Codex app-server connection closed", {
        exitCode,
        signal,
        stderrTail: this.stderrTail,
      });
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(rejection);
    }
    this.#resolveExited();
    this.#emitClose();
  }

  #emitClose(): void {
    if (this.#closeNotified) {
      return;
    }
    this.#closeNotified = true;
    for (const listener of [...this.#closeListeners]) {
      try {
        listener(this.#failure);
      } catch {
        // Close observers are isolated from connection cleanup.
      }
    }
    this.#closeListeners.clear();
    this.#notificationListeners.clear();
  }
}
