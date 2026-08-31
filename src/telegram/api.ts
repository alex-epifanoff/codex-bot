import type {
  TelegramAnswerCallbackQueryParams,
  TelegramEditMessageTextParams,
  TelegramFile,
  TelegramFileDownload,
  TelegramGetFileParams,
  TelegramGetUpdatesParams,
  TelegramMessage,
  TelegramSendDocumentParams,
  TelegramSendMessageParams,
  TelegramUpdate,
  TelegramUser,
  TelegramWebhookInfo,
} from "./types.js";

const DEFAULT_API_ROOT = "https://api.telegram.org";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_LONG_POLL_GRACE_MS = 10_000;
const DEFAULT_FILE_TRANSFER_TIMEOUT_MS = 5 * 60_000;
const MAXIMUM_DEADLINE_MS = 2_147_483_647;

type Fetch = typeof globalThis.fetch;

interface TelegramApiEnvelope<T> {
  ok: boolean;
  result?: T;
  error_code?: number;
  parameters?: {
    retry_after?: number;
  };
}

export type TelegramApiFailureKind =
  | "network"
  | "timeout"
  | "cancelled"
  | "http"
  | "api"
  | "protocol";

/** A deliberately redacted error: it never retains the request URL, token, body, or fetch error. */
export class TelegramApiError extends Error {
  readonly kind: TelegramApiFailureKind;
  readonly method: string;
  readonly httpStatus?: number;
  readonly telegramErrorCode?: number;
  readonly retryAfterSeconds?: number;

  constructor(options: {
    kind: TelegramApiFailureKind;
    method: string;
    httpStatus?: number;
    telegramErrorCode?: number;
    retryAfterSeconds?: number;
  }) {
    const details = [
      options.httpStatus === undefined ? undefined : `HTTP ${options.httpStatus}`,
      options.telegramErrorCode === undefined ? undefined : `API ${options.telegramErrorCode}`,
    ].filter((part): part is string => part !== undefined);
    super(
      `Telegram Bot API ${options.method} failed (${details.length > 0 ? details.join(", ") : options.kind})`,
    );
    this.name = "TelegramApiError";
    this.kind = options.kind;
    this.method = options.method;
    if (options.httpStatus !== undefined) this.httpStatus = options.httpStatus;
    if (options.telegramErrorCode !== undefined) {
      this.telegramErrorCode = options.telegramErrorCode;
    }
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export interface TelegramBotApiOptions {
  token: string;
  fetch?: Fetch;
  apiRoot?: string;
  /** Deadline for ordinary Bot API calls, including response-body parsing. */
  requestTimeoutMs?: number;
  /** Extra client-side time allowed beyond getUpdates' server-side timeout. */
  longPollGraceMs?: number;
  /** Deadline covering file upload or the full consumption of a download stream. */
  fileTransferTimeoutMs?: number;
}

export interface TelegramBotApiLike {
  getUpdates(params: TelegramGetUpdatesParams, signal?: AbortSignal): Promise<TelegramUpdate[]>;
  sendMessage(params: TelegramSendMessageParams, signal?: AbortSignal): Promise<TelegramMessage>;
  editMessageText(
    params: TelegramEditMessageTextParams,
    signal?: AbortSignal,
  ): Promise<TelegramMessage | true>;
  answerCallbackQuery(
    params: TelegramAnswerCallbackQueryParams,
    signal?: AbortSignal,
  ): Promise<true>;
  getFile(params: TelegramGetFileParams, signal?: AbortSignal): Promise<TelegramFile>;
  downloadFile(filePath: string, signal?: AbortSignal): Promise<TelegramFileDownload>;
  sendDocument(
    params: TelegramSendDocumentParams,
    signal?: AbortSignal,
  ): Promise<TelegramMessage>;
}

export class TelegramBotApi implements TelegramBotApiLike {
  readonly #token: string;
  readonly #fetch: Fetch;
  readonly #apiRoot: string;
  readonly #requestTimeoutMs: number;
  readonly #longPollGraceMs: number;
  readonly #fileTransferTimeoutMs: number;

  constructor(options: TelegramBotApiOptions) {
    if (options.token.length === 0) throw new RangeError("Telegram bot token must not be empty");

    this.#token = options.token;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#apiRoot = (options.apiRoot ?? DEFAULT_API_ROOT).replace(/\/+$/, "");
    this.#requestTimeoutMs = validDeadline(
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      "requestTimeoutMs",
    );
    this.#longPollGraceMs = validDeadline(
      options.longPollGraceMs ?? DEFAULT_LONG_POLL_GRACE_MS,
      "longPollGraceMs",
    );
    this.#fileTransferTimeoutMs = validDeadline(
      options.fileTransferTimeoutMs ?? DEFAULT_FILE_TRANSFER_TIMEOUT_MS,
      "fileTransferTimeoutMs",
    );
  }

  getMe(signal?: AbortSignal): Promise<TelegramUser> {
    return this.#callJson<TelegramUser>("getMe", {}, signal);
  }

  getWebhookInfo(signal?: AbortSignal): Promise<TelegramWebhookInfo> {
    return this.#callJson<TelegramWebhookInfo>("getWebhookInfo", {}, signal);
  }

  getUpdates(
    params: TelegramGetUpdatesParams,
    signal?: AbortSignal,
  ): Promise<TelegramUpdate[]> {
    const serverTimeoutSeconds = params.timeout ?? 0;
    if (
      !Number.isSafeInteger(serverTimeoutSeconds) ||
      serverTimeoutSeconds < 0 ||
      serverTimeoutSeconds > 50
    ) {
      throw new RangeError("getUpdates timeout must be a safe integer between 0 and 50 seconds");
    }
    const deadlineMs = Math.max(
      this.#requestTimeoutMs,
      serverTimeoutSeconds * 1_000 + this.#longPollGraceMs,
    );
    return this.#callJson<TelegramUpdate[]>("getUpdates", params, signal, deadlineMs);
  }

  sendMessage(
    params: TelegramSendMessageParams,
    signal?: AbortSignal,
  ): Promise<TelegramMessage> {
    return this.#callJson<TelegramMessage>("sendMessage", params, signal);
  }

  editMessageText(
    params: TelegramEditMessageTextParams,
    signal?: AbortSignal,
  ): Promise<TelegramMessage | true> {
    return this.#callJson<TelegramMessage | true>("editMessageText", params, signal);
  }

  answerCallbackQuery(
    params: TelegramAnswerCallbackQueryParams,
    signal?: AbortSignal,
  ): Promise<true> {
    return this.#callJson<true>("answerCallbackQuery", params, signal);
  }

  getFile(params: TelegramGetFileParams, signal?: AbortSignal): Promise<TelegramFile> {
    return this.#callJson<TelegramFile>("getFile", params, signal);
  }

  async downloadFile(filePath: string, signal?: AbortSignal): Promise<TelegramFileDownload> {
    const safePath = encodeFilePath(filePath);
    const method = "downloadFile";
    const deadline = createDeadline(signal, this.#fileTransferTimeoutMs);
    let response: Response;

    try {
      response = await this.#fetch(
        `${this.#apiRoot}/file/bot${this.#token}/${safePath}`,
        { signal: deadline.signal },
      );
    } catch {
      throw deadlineFailure(method, deadline);
    }

    if (!response.ok) {
      throw new TelegramApiError({
        kind: "http",
        method,
        httpStatus: response.status,
      });
    }
    if (response.body === null) {
      throw new TelegramApiError({ kind: "protocol", method });
    }

    const contentLengthHeader = response.headers.get("content-length");
    const parsedLength =
      contentLengthHeader === null ? undefined : Number.parseInt(contentLengthHeader, 10);
    const contentType = response.headers.get("content-type") ?? undefined;
    const result: TelegramFileDownload = {
      body: redactDownloadStream(response.body, method, deadline),
    };
    if (parsedLength !== undefined && Number.isSafeInteger(parsedLength) && parsedLength >= 0) {
      Object.assign(result, { contentLength: parsedLength });
    }
    if (contentType !== undefined) Object.assign(result, { contentType });
    return result;
  }

  sendDocument(
    params: TelegramSendDocumentParams,
    signal?: AbortSignal,
  ): Promise<TelegramMessage> {
    if (params.document.kind === "file_id") {
      const payload = {
        ...withoutDocument(params),
        document: params.document.fileId,
      };
      return this.#callJson<TelegramMessage>("sendDocument", payload, signal);
    }

    const form = new FormData();
    form.set("chat_id", String(params.chat_id));
    form.set("document", params.document.blob, params.document.filename);
    if (params.message_thread_id !== undefined) {
      form.set("message_thread_id", String(params.message_thread_id));
    }
    if (params.caption !== undefined) form.set("caption", params.caption);
    if (params.disable_notification !== undefined) {
      form.set("disable_notification", String(params.disable_notification));
    }
    if (params.protect_content !== undefined) {
      form.set("protect_content", String(params.protect_content));
    }
    if (params.reply_markup !== undefined) {
      form.set("reply_markup", JSON.stringify(params.reply_markup));
    }
    return this.#callForm<TelegramMessage>(
      "sendDocument",
      form,
      signal,
      this.#fileTransferTimeoutMs,
    );
  }

  async #callJson<T>(
    method: string,
    payload: object,
    signal?: AbortSignal,
    deadlineMs = this.#requestTimeoutMs,
  ): Promise<T> {
    return this.#call<T>(method, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }, signal, deadlineMs);
  }

  async #callForm<T>(
    method: string,
    form: FormData,
    signal?: AbortSignal,
    deadlineMs = this.#requestTimeoutMs,
  ): Promise<T> {
    return this.#call<T>(method, {
      method: "POST",
      body: form,
    }, signal, deadlineMs);
  }

  async #call<T>(
    method: string,
    init: RequestInit,
    callerSignal?: AbortSignal,
    deadlineMs = this.#requestTimeoutMs,
  ): Promise<T> {
    const deadline = createDeadline(callerSignal, deadlineMs);
    let response: Response;
    try {
      response = await this.#fetch(`${this.#apiRoot}/bot${this.#token}/${method}`, {
        ...init,
        signal: deadline.signal,
      });
    } catch {
      throw deadlineFailure(method, deadline);
    }

    let envelope: unknown;
    try {
      envelope = await response.json();
    } catch {
      if (deadline.signal.aborted) throw deadlineFailure(method, deadline);
      throw new TelegramApiError({
        kind: response.ok ? "protocol" : "http",
        method,
        httpStatus: response.status,
      });
    }

    if (!isEnvelope(envelope)) {
      throw new TelegramApiError({
        kind: "protocol",
        method,
        httpStatus: response.status,
      });
    }
    if (!response.ok || !envelope.ok || !("result" in envelope)) {
      throw new TelegramApiError({
        kind: envelope.ok ? "http" : "api",
        method,
        httpStatus: response.status,
        ...(typeof envelope.error_code === "number"
          ? { telegramErrorCode: envelope.error_code }
          : {}),
        ...(typeof envelope.parameters?.retry_after === "number"
          ? { retryAfterSeconds: envelope.parameters.retry_after }
          : {}),
      });
    }

    return envelope.result as T;
  }
}

interface RequestDeadline {
  readonly signal: AbortSignal;
  readonly timeoutSignal: AbortSignal;
  readonly callerSignal: AbortSignal | undefined;
}

function createDeadline(callerSignal: AbortSignal | undefined, timeoutMs: number): RequestDeadline {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return {
    signal:
      callerSignal === undefined
        ? timeoutSignal
        : AbortSignal.any([callerSignal, timeoutSignal]),
    timeoutSignal,
    callerSignal,
  };
}

function deadlineFailure(method: string, deadline: RequestDeadline): TelegramApiError {
  const kind: TelegramApiFailureKind = deadline.callerSignal?.aborted
    ? "cancelled"
    : deadline.timeoutSignal.aborted
      ? "timeout"
      : "network";
  return new TelegramApiError({ kind, method });
}

function redactDownloadStream(
  source: ReadableStream<Uint8Array>,
  method: string,
  deadline: RequestDeadline,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) controller.close();
        else controller.enqueue(result.value);
      } catch {
        controller.error(deadlineFailure(method, deadline));
      }
    },
    async cancel() {
      try {
        await reader.cancel();
      } catch {
        // The source's error may contain the authenticated URL; never surface it.
      }
    },
  });
}

function validDeadline(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAXIMUM_DEADLINE_MS) {
    throw new RangeError(`${name} must be a positive safe integer no larger than ${MAXIMUM_DEADLINE_MS}`);
  }
  return value;
}

function isEnvelope(value: unknown): value is TelegramApiEnvelope<unknown> {
  return typeof value === "object" && value !== null && typeof Reflect.get(value, "ok") === "boolean";
}

function encodeFilePath(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (
    segments.length === 0 ||
    segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    throw new RangeError("Telegram file path is invalid");
  }
  return segments.map((segment) => encodeURIComponent(segment)).join("/");
}

function withoutDocument(params: TelegramSendDocumentParams): Omit<TelegramSendDocumentParams, "document"> {
  const { document: _document, ...rest } = params;
  return rest;
}
