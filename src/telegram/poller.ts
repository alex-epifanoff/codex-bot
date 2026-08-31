import { TelegramApiError } from "./api.js";
import type { TelegramGetUpdatesParams, TelegramUpdate } from "./types.js";

export interface TelegramUpdatePollApi {
  getUpdates(params: TelegramGetUpdatesParams, signal?: AbortSignal): Promise<TelegramUpdate[]>;
}

export interface TelegramLongPollerOptions {
  api: TelegramUpdatePollApi;
  getOffset: () => number | undefined | Promise<number | undefined>;
  handleUpdate: (update: TelegramUpdate) => void | Promise<void>;
  onPollError?: (error: TelegramApiError) => void | Promise<void>;
  timeoutSeconds?: number;
  limit?: number;
  initialBackoffMs?: number;
  maximumBackoffMs?: number;
}

/**
 * Fetches updates in order but delegates all offset persistence and advancement to the application.
 * Handler failures stop the poller; only transport failures are retried.
 */
export class TelegramLongPoller {
  readonly #options: TelegramLongPollerOptions;

  constructor(options: TelegramLongPollerOptions) {
    assertPositiveInteger(options.timeoutSeconds ?? 30, "timeoutSeconds");
    if ((options.timeoutSeconds ?? 30) > 50) {
      throw new RangeError("timeoutSeconds must not exceed Telegram's 50 second limit");
    }
    assertPositiveInteger(options.limit ?? 50, "limit");
    if ((options.limit ?? 50) > 100) {
      throw new RangeError("limit must not exceed Telegram's 100 update limit");
    }
    assertPositiveInteger(options.initialBackoffMs ?? 500, "initialBackoffMs");
    assertPositiveInteger(options.maximumBackoffMs ?? 10_000, "maximumBackoffMs");
    if ((options.initialBackoffMs ?? 500) > (options.maximumBackoffMs ?? 10_000)) {
      throw new RangeError("initialBackoffMs must not exceed maximumBackoffMs");
    }
    this.#options = options;
  }

  async run(signal: AbortSignal): Promise<void> {
    const initialBackoffMs = this.#options.initialBackoffMs ?? 500;
    const maximumBackoffMs = this.#options.maximumBackoffMs ?? 10_000;
    let backoffMs = initialBackoffMs;

    while (!signal.aborted) {
      const requestedOffset = await this.#options.getOffset();
      let updates: TelegramUpdate[];
      try {
        updates = await this.#options.api.getUpdates(
          {
            ...(requestedOffset === undefined ? {} : { offset: requestedOffset }),
            limit: this.#options.limit ?? 50,
            timeout: this.#options.timeoutSeconds ?? 30,
            allowed_updates: ["message", "callback_query"],
          },
          signal,
        );
        backoffMs = initialBackoffMs;
      } catch (error) {
        if (signal.aborted) return;
        const normalized =
          error instanceof TelegramApiError
            ? error
            : new TelegramApiError({ kind: "network", method: "getUpdates" });
        await this.#options.onPollError?.(normalized);
        if (isPermanentPollingError(normalized)) throw normalized;
        const retryAfterMs = (normalized.retryAfterSeconds ?? 0) * 1_000;
        await abortableDelay(Math.max(backoffMs, retryAfterMs), signal);
        backoffMs = Math.min(backoffMs * 2, maximumBackoffMs);
        continue;
      }

      updates.sort((left, right) => left.update_id - right.update_id);
      for (const update of updates) {
        if (signal.aborted) return;
        const currentOffset = await this.#options.getOffset();
        if (currentOffset !== undefined && update.update_id < currentOffset) continue;
        await this.#options.handleUpdate(update);
      }
    }
  }
}

function isPermanentPollingError(error: TelegramApiError): boolean {
  const status = error.telegramErrorCode ?? error.httpStatus;
  return status !== undefined && status >= 400 && status < 500 && status !== 429;
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

async function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;

  await new Promise<void>((resolve) => {
    const timeout = setTimeout(done, milliseconds);
    signal.addEventListener("abort", done, { once: true });

    function done(): void {
      clearTimeout(timeout);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
