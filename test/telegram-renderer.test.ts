import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { TelegramBotApiLike } from "../src/telegram/api.js";
import {
  maximumTelegramAccumulatedBytes,
  TelegramStreamingOverflowError,
  TelegramStreamingRenderer,
} from "../src/telegram/streaming-renderer.js";
import type {
  TelegramEditMessageTextParams,
  TelegramMessage,
  TelegramSendMessageParams,
} from "../src/telegram/types.js";

describe("TelegramStreamingRenderer", () => {
  it("coalesces deltas, edits the status message, and appends overflow messages", async () => {
    const api = new FakeTextApi();
    const renderer = new TelegramStreamingRenderer({
      api,
      chatId: 42,
      initialText: "Thinking…",
      throttleMs: 60_000,
      maximumTextLength: 3,
    });

    await renderer.start();
    renderer.append("A");
    renderer.append("😀BC");
    await renderer.finish();

    assert.deepEqual(
      api.sent.map((params) => params.text),
      ["Thinking…", "BC"],
    );
    assert.deepEqual(
      api.edited.map((params) => params.text),
      ["A😀"],
    );
    assert.equal(`${api.edited[0]?.text}${api.sent[1]?.text}`, "A😀BC");
  });

  it("performs a throttled edit without waiting for completion", async () => {
    const api = new FakeTextApi();
    const renderer = new TelegramStreamingRenderer({
      api,
      chatId: 42,
      throttleMs: 1,
    });
    await renderer.start();
    renderer.append("one");
    renderer.append(" two");
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepEqual(api.edited.map((params) => params.text), ["one two"]);
    await renderer.finish();
  });

  it("bounds retained output, emits a truncation marker, and reports overflow once", async () => {
    const api = new FakeTextApi();
    const errors: unknown[] = [];
    const renderer = new TelegramStreamingRenderer({
      api,
      chatId: 42,
      throttleMs: 60_000,
      maximumAccumulatedBytes: 1_024,
      onError(error) {
        errors.push(error);
      },
    });
    await renderer.start();

    assert.equal(renderer.append("😀".repeat(1_000)), false);
    assert.equal(renderer.append("ignored after overflow"), false);
    await renderer.finish();

    assert.equal(renderer.overflowed, true);
    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof TelegramStreamingOverflowError);
    const rendered = api.edited.at(-1)?.text ?? "";
    assert.ok(Buffer.byteLength(rendered, "utf8") <= 1_024);
    assert.match(rendered, /\[Telegram output truncated: streaming limit reached\.\]$/);
    assert.equal(rendered.includes("ignored after overflow"), false);
  });

  it("permits but never exceeds the native two MiB output ceiling", () => {
    assert.doesNotThrow(
      () =>
        new TelegramStreamingRenderer({
          api: new FakeTextApi(),
          chatId: 42,
          maximumAccumulatedBytes: maximumTelegramAccumulatedBytes,
        }),
    );
    assert.throws(
      () =>
        new TelegramStreamingRenderer({
          api: new FakeTextApi(),
          chatId: 42,
          maximumAccumulatedBytes: maximumTelegramAccumulatedBytes + 1,
        }),
      RangeError,
    );
  });

  it("uses the start signal for scheduled background flushes", async () => {
    const api = new FakeTextApi();
    const shutdown = new AbortController();
    const renderer = new TelegramStreamingRenderer({ api, chatId: 42, throttleMs: 1 });
    await renderer.start(shutdown.signal);
    renderer.append("partial");
    shutdown.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(api.editedSignals.at(-1), shutdown.signal);
    assert.equal(api.editedSignals.at(-1)?.aborted, true);
    await renderer.finish();
  });
});

class FakeTextApi implements Pick<TelegramBotApiLike, "sendMessage" | "editMessageText"> {
  readonly sent: TelegramSendMessageParams[] = [];
  readonly edited: TelegramEditMessageTextParams[] = [];
  readonly editedSignals: Array<AbortSignal | undefined> = [];

  async sendMessage(params: TelegramSendMessageParams): Promise<TelegramMessage> {
    this.sent.push(params);
    return {
      message_id: this.sent.length,
      date: 1,
      chat: { id: params.chat_id, type: "private" },
      text: params.text,
    };
  }

  async editMessageText(
    params: TelegramEditMessageTextParams,
    signal?: AbortSignal,
  ): Promise<TelegramMessage | true> {
    this.edited.push(params);
    this.editedSignals.push(signal);
    return true;
  }
}
