import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TelegramApiError } from "../src/telegram/api.js";
import { TelegramLongPoller } from "../src/telegram/poller.js";
import type { TelegramGetUpdatesParams, TelegramUpdate } from "../src/telegram/types.js";

describe("TelegramLongPoller", () => {
  it("processes ordered updates sequentially and treats the application offset as authoritative", async () => {
    const abort = new AbortController();
    let offset = 10;
    let activeHandlers = 0;
    let maximumConcurrency = 0;
    let callCount = 0;
    const handled: number[] = [];
    const requestedOffsets: Array<number | undefined> = [];

    const poller = new TelegramLongPoller({
      api: {
        async getUpdates(params: TelegramGetUpdatesParams): Promise<TelegramUpdate[]> {
          callCount += 1;
          requestedOffsets.push(params.offset);
          return callCount === 1
            ? [{ update_id: 11 }, { update_id: 9 }, { update_id: 10 }]
            : [];
        },
      },
      getOffset: () => offset,
      async handleUpdate(update) {
        activeHandlers += 1;
        maximumConcurrency = Math.max(maximumConcurrency, activeHandlers);
        await Promise.resolve();
        handled.push(update.update_id);
        offset = update.update_id + 1;
        activeHandlers -= 1;
        if (update.update_id === 11) abort.abort();
      },
    });

    await poller.run(abort.signal);
    assert.deepEqual(handled, [10, 11]);
    assert.equal(maximumConcurrency, 1);
    assert.deepEqual(requestedOffsets, [10]);
  });

  it("redacts unexpected polling failures before reporting and retrying", async () => {
    const abort = new AbortController();
    let attempts = 0;
    const errors: Error[] = [];
    const poller = new TelegramLongPoller({
      api: {
        async getUpdates(): Promise<TelegramUpdate[]> {
          attempts += 1;
          if (attempts === 1) {
            throw new Error("https://api.telegram.org/bot123:secret/getUpdates");
          }
          return [{ update_id: 1 }];
        },
      },
      getOffset: () => 1,
      handleUpdate() {
        abort.abort();
      },
      onPollError(error) {
        errors.push(error);
      },
      initialBackoffMs: 1,
      maximumBackoffMs: 1,
    });

    await poller.run(abort.signal);
    assert.equal(attempts, 2);
    assert.equal(errors.length, 1);
    assert.doesNotMatch(errors[0]?.message ?? "", /secret|https?:\/\//);
  });

  for (const status of [401, 409]) {
    it(`fails after one permanent ${status} Bot API response`, async () => {
      let attempts = 0;
      let reported = 0;
      const failure = new TelegramApiError({
        kind: "api",
        method: "getUpdates",
        httpStatus: status,
        telegramErrorCode: status,
      });
      const poller = new TelegramLongPoller({
        api: {
          async getUpdates(): Promise<TelegramUpdate[]> {
            attempts += 1;
            throw failure;
          },
        },
        getOffset: () => 1,
        handleUpdate() {
          throw new Error("unreachable");
        },
        onPollError() {
          reported += 1;
        },
        initialBackoffMs: 1,
        maximumBackoffMs: 1,
      });

      await assert.rejects(poller.run(new AbortController().signal), (error: unknown) => {
        assert.equal(error, failure);
        return true;
      });
      assert.equal(attempts, 1);
      assert.equal(reported, 1);
    });
  }
});
