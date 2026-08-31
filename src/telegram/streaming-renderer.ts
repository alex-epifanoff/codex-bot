import type { TelegramBotApiLike } from "./api.js";
import { chunkPlainText, DEFAULT_TELEGRAM_TEXT_LIMIT } from "./text.js";

export const defaultTelegramAccumulatedBytes = 64 * 1024;
export const maximumTelegramAccumulatedBytes = 2 * 1024 * 1024;
const MINIMUM_TELEGRAM_ACCUMULATED_BYTES = 1024;
const OVERFLOW_NOTICE = "\n\n[Telegram output truncated: streaming limit reached.]";

export class TelegramStreamingOverflowError extends Error {
  readonly maximumBytes: number;

  constructor(maximumBytes: number) {
    super(`Telegram streaming output exceeded the configured ${maximumBytes} byte limit`);
    this.name = "TelegramStreamingOverflowError";
    this.maximumBytes = maximumBytes;
  }
}

export interface TelegramStreamingRendererOptions {
  api: Pick<TelegramBotApiLike, "sendMessage" | "editMessageText">;
  chatId: number;
  messageThreadId?: number;
  initialText?: string;
  emptyCompletionText?: string;
  throttleMs?: number;
  maximumTextLength?: number;
  /** Defaults to 64 KiB and may not exceed Codex's hard 2 MiB native-output ceiling. */
  maximumAccumulatedBytes?: number;
  onError?: (error: unknown) => void;
}

/** Coalesces text deltas into edits and keeps all transcript text in memory only. */
export class TelegramStreamingRenderer {
  readonly #options: TelegramStreamingRendererOptions;
  readonly #messageIds: number[] = [];
  readonly #renderedText: string[] = [];
  #text = "";
  #textBytes = 0;
  #started = false;
  #finished = false;
  #overflowError: TelegramStreamingOverflowError | undefined;
  #lifetimeSignal: AbortSignal | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #flushInProgress: Promise<void> | undefined;
  #failure: unknown;

  constructor(options: TelegramStreamingRendererOptions) {
    const throttleMs = options.throttleMs ?? 900;
    if (!Number.isSafeInteger(throttleMs) || throttleMs < 0) {
      throw new RangeError("throttleMs must be a non-negative safe integer");
    }
    const maximumTextLength = options.maximumTextLength ?? DEFAULT_TELEGRAM_TEXT_LIMIT;
    if (!Number.isSafeInteger(maximumTextLength) || maximumTextLength <= 0) {
      throw new RangeError("maximumTextLength must be a positive safe integer");
    }
    const maximumAccumulatedBytes =
      options.maximumAccumulatedBytes ?? defaultTelegramAccumulatedBytes;
    if (
      !Number.isSafeInteger(maximumAccumulatedBytes) ||
      maximumAccumulatedBytes < MINIMUM_TELEGRAM_ACCUMULATED_BYTES ||
      maximumAccumulatedBytes > maximumTelegramAccumulatedBytes
    ) {
      throw new RangeError(
        `maximumAccumulatedBytes must be between ${MINIMUM_TELEGRAM_ACCUMULATED_BYTES} and ${maximumTelegramAccumulatedBytes}`,
      );
    }
    this.#options = options;
  }

  get overflowed(): boolean {
    return this.#overflowError !== undefined;
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.#started) throw new Error("streaming renderer has already started");
    this.#started = true;
    this.#lifetimeSignal = signal;
    const sent = await this.#options.api.sendMessage(
      {
        chat_id: this.#options.chatId,
        text: this.#options.initialText ?? "Working…",
        ...(this.#options.messageThreadId === undefined
          ? {}
          : { message_thread_id: this.#options.messageThreadId }),
      },
      signal,
    );
    this.#messageIds.push(sent.message_id);
    this.#renderedText.push(this.#options.initialText ?? "Working…");
  }

  append(delta: string): boolean {
    this.#assertWritable();
    if (this.#overflowError !== undefined) return false;
    if (delta.length === 0) return true;
    const deltaBytes = Buffer.byteLength(delta, "utf8");
    const maximumBytes =
      this.#options.maximumAccumulatedBytes ?? defaultTelegramAccumulatedBytes;
    if (this.#textBytes + deltaBytes > maximumBytes) {
      this.#truncateAtLimit(delta, maximumBytes);
      return false;
    }
    this.#text += delta;
    this.#textBytes += deltaBytes;
    this.#scheduleFlush();
    return true;
  }

  async flush(signal?: AbortSignal): Promise<void> {
    this.#assertStarted();
    this.#cancelTimer();
    if (this.#failure !== undefined) throw this.#failure;

    if (this.#flushInProgress !== undefined) {
      await this.#flushInProgress;
      if (this.#failure !== undefined) throw this.#failure;
    }

    const snapshot = this.#text;
    this.#flushInProgress = this.#render(snapshot, signal);
    try {
      await this.#flushInProgress;
    } catch (error) {
      this.#failure = error;
      throw error;
    } finally {
      this.#flushInProgress = undefined;
    }

    if (snapshot !== this.#text && !this.#finished) this.#scheduleFlush();
  }

  async finish(signal?: AbortSignal): Promise<void> {
    this.#assertWritable();
    this.#finished = true;
    this.#cancelTimer();
    await this.flush(signal ?? this.#lifetimeSignal);
  }

  async #render(text: string, signal?: AbortSignal): Promise<void> {
    const chunks =
      text.length === 0
        ? [this.#options.emptyCompletionText ?? "Done."]
        : chunkPlainText(text, this.#options.maximumTextLength ?? DEFAULT_TELEGRAM_TEXT_LIMIT);

    for (const [index, chunk] of chunks.entries()) {
      const messageId = this.#messageIds[index];
      if (messageId === undefined) {
        const sent = await this.#options.api.sendMessage(
          {
            chat_id: this.#options.chatId,
            text: chunk,
            ...(this.#options.messageThreadId === undefined
              ? {}
              : { message_thread_id: this.#options.messageThreadId }),
          },
          signal,
        );
        this.#messageIds.push(sent.message_id);
        this.#renderedText.push(chunk);
      } else if (this.#renderedText[index] !== chunk) {
        await this.#options.api.editMessageText(
          {
            chat_id: this.#options.chatId,
            message_id: messageId,
            text: chunk,
          },
          signal,
        );
        this.#renderedText[index] = chunk;
      }
    }
  }

  #scheduleFlush(): void {
    if (this.#timer !== undefined || this.#flushInProgress !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.flush(this.#lifetimeSignal).catch((error: unknown) => {
        this.#failure = error;
        this.#options.onError?.(error);
      });
    }, this.#options.throttleMs ?? 900);
  }

  #cancelTimer(): void {
    if (this.#timer === undefined) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #assertStarted(): void {
    if (!this.#started) throw new Error("streaming renderer has not started");
  }

  #assertWritable(): void {
    this.#assertStarted();
    if (this.#finished) throw new Error("streaming renderer has already finished");
    if (this.#failure !== undefined) throw this.#failure;
  }

  #truncateAtLimit(delta: string, maximumBytes: number): void {
    const noticeBytes = Buffer.byteLength(OVERFLOW_NOTICE, "utf8");
    const contentBudget = maximumBytes - noticeBytes;
    const currentPrefix = utf8Prefix(this.#text, contentBudget);
    const currentPrefixBytes = Buffer.byteLength(currentPrefix, "utf8");
    const deltaPrefix = utf8Prefix(delta, contentBudget - currentPrefixBytes);
    this.#text = `${currentPrefix}${deltaPrefix}${OVERFLOW_NOTICE}`;
    this.#textBytes = Buffer.byteLength(this.#text, "utf8");
    this.#overflowError = new TelegramStreamingOverflowError(maximumBytes);
    this.#scheduleFlush();
    try {
      this.#options.onError?.(this.#overflowError);
    } catch {
      // Error reporting must not interrupt the native Codex turn.
    }
  }
}

function utf8Prefix(value: string, maximumBytes: number): string {
  if (maximumBytes <= 0) return "";
  let result = "";
  let bytes = 0;
  for (const scalar of value) {
    const scalarBytes = Buffer.byteLength(scalar, "utf8");
    if (bytes + scalarBytes > maximumBytes) break;
    result += scalar;
    bytes += scalarBytes;
  }
  return result;
}
