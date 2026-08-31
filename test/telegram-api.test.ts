import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TelegramApiError, TelegramBotApi } from "../src/telegram/api.js";
import { callbackButton, inlineKeyboard, opaqueCallbackData } from "../src/telegram/keyboard.js";

const TOKEN = "123456:secret-token-value";

describe("TelegramBotApi", () => {
  it("calls the minimal JSON Bot API without adding a parse mode", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(init === undefined ? { url } : { url, init });
      const method = url.split("/").at(-1);
      const resultByMethod: Record<string, unknown> = {
        getMe: { id: 1, is_bot: true, first_name: "Proxy" },
        getWebhookInfo: {
          url: "",
          has_custom_certificate: false,
          pending_update_count: 0,
        },
        getUpdates: [{ update_id: 7 }],
        sendMessage: message(10, "hello"),
        editMessageText: message(10, "edited"),
        answerCallbackQuery: true,
        getFile: { file_id: "f", file_unique_id: "u", file_path: "docs/a.txt" },
        sendDocument: message(11),
      };
      return jsonResponse({ ok: true, result: resultByMethod[method ?? ""] });
    }) as typeof globalThis.fetch;

    const api = new TelegramBotApi({ token: TOKEN, fetch });
    assert.equal((await api.getMe()).first_name, "Proxy");
    assert.equal((await api.getWebhookInfo()).pending_update_count, 0);
    assert.deepEqual(await api.getUpdates({ offset: 7 }), [{ update_id: 7 }]);

    const keyboard = inlineKeyboard([
      [callbackButton("Open", opaqueCallbackData("v0YzUYa2G2F0dXk4"))],
    ]);
    assert.equal(
      (
        await api.sendMessage({
          chat_id: 42,
          text: "hello",
          reply_markup: keyboard,
        })
      ).message_id,
      10,
    );
    assert.notEqual(await api.editMessageText({ chat_id: 42, message_id: 10, text: "edited" }), true);
    assert.equal(await api.answerCallbackQuery({ callback_query_id: "callback" }), true);
    assert.equal((await api.getFile({ file_id: "f" })).file_path, "docs/a.txt");
    assert.equal(
      (
        await api.sendDocument({
          chat_id: 42,
          document: { kind: "file_id", fileId: "already-uploaded" },
        })
      ).message_id,
      11,
    );

    const sendMessageCall = calls.find((call) => call.url.endsWith("/sendMessage"));
    assert.ok(sendMessageCall?.init?.body);
    const payload = JSON.parse(String(sendMessageCall.init.body)) as Record<string, unknown>;
    assert.equal(payload.text, "hello");
    assert.equal("parse_mode" in payload, false);
  });

  it("uploads a Blob as multipart form data", async () => {
    let form: FormData | undefined;
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      assert.ok(init?.body instanceof FormData);
      form = init.body;
      return jsonResponse({ ok: true, result: message(12) });
    }) as typeof globalThis.fetch;
    const api = new TelegramBotApi({ token: TOKEN, fetch });

    await api.sendDocument({
      chat_id: 42,
      caption: "result",
      document: {
        kind: "blob",
        blob: new Blob(["contents"], { type: "text/plain" }),
        filename: "result.txt",
      },
    });

    assert.equal(form?.get("chat_id"), "42");
    assert.equal(form?.get("caption"), "result");
    const uploaded = form?.get("document");
    assert.ok(uploaded instanceof File);
    assert.equal(uploaded.name, "result.txt");
  });

  it("returns a streaming download without exposing its authenticated URL", async () => {
    let requestedUrl = "";
    const fetch = (async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return new Response(new TextEncoder().encode("streamed"), {
        headers: { "content-length": "8", "content-type": "text/plain" },
      });
    }) as typeof globalThis.fetch;
    const api = new TelegramBotApi({ token: TOKEN, fetch });

    const download = await api.downloadFile("docs/a file.txt");
    assert.equal(download.contentLength, 8);
    assert.equal(download.contentType, "text/plain");
    assert.match(requestedUrl, /docs\/a%20file\.txt$/);
    const bytes = await new Response(download.body).bytes();
    assert.equal(new TextDecoder().decode(bytes), "streamed");
    assert.equal("url" in download, false);
  });

  it("redacts errors raised while consuming a download stream", async () => {
    const fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(
              new Error(`stream failed at https://api.telegram.org/file/bot${TOKEN}/secret`),
            );
          },
        }),
      )) as typeof globalThis.fetch;
    const api = new TelegramBotApi({ token: TOKEN, fetch });

    const download = await api.downloadFile("docs/a.txt");
    await assert.rejects(new Response(download.body).bytes(), (error: unknown) => {
      assert.ok(error instanceof TelegramApiError);
      assert.equal(error.kind, "network");
      assert.doesNotMatch(error.message, /secret-token|https?:\/\//);
      return true;
    });
  });

  it("applies a finite deadline to long polling", async () => {
    const fetch = ((
      _input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        assert.ok(signal);
        const fail = (): void => reject(new Error(`timeout for ${TOKEN}`));
        if (signal.aborted) fail();
        else signal.addEventListener("abort", fail, { once: true });
      })) as typeof globalThis.fetch;
    const api = new TelegramBotApi({
      token: TOKEN,
      fetch,
      requestTimeoutMs: 5,
      longPollGraceMs: 5,
    });

    await assert.rejects(api.getUpdates({ timeout: 0 }), (error: unknown) => {
      assert.ok(error instanceof TelegramApiError);
      assert.equal(error.kind, "timeout");
      assert.doesNotMatch(error.message, /secret-token|https?:\/\//);
      return true;
    });
  });

  it("combines a caller cancellation with the request deadline", async () => {
    let receivedSignal: AbortSignal | null = null;
    const fetch = ((
      _input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> =>
      new Promise((_resolve, reject) => {
        receivedSignal = init?.signal ?? null;
        const fail = (): void => reject(new Error(`cancelled for ${TOKEN}`));
        if (receivedSignal?.aborted) fail();
        else receivedSignal?.addEventListener("abort", fail, { once: true });
      })) as typeof globalThis.fetch;
    const api = new TelegramBotApi({ token: TOKEN, fetch, requestTimeoutMs: 60_000 });
    const caller = new AbortController();
    const request = api.getMe(caller.signal);
    caller.abort();

    await assert.rejects(request, (error: unknown) => {
      assert.ok(error instanceof TelegramApiError);
      assert.equal(error.kind, "cancelled");
      return true;
    });
    const combinedSignal = receivedSignal as AbortSignal | null;
    assert.notEqual(combinedSignal, caller.signal);
    assert.equal(combinedSignal?.aborted, true);
  });

  it("normalizes network and API failures without retaining secrets or URLs", async () => {
    const networkApi = new TelegramBotApi({
      token: TOKEN,
      apiRoot: "https://private.invalid/path",
      fetch: (async () => {
        throw new Error(`failed at https://api.telegram.org/bot${TOKEN}/getMe`);
      }) as typeof globalThis.fetch,
    });

    await assert.rejects(networkApi.getMe(), (error: unknown) => {
      assert.ok(error instanceof TelegramApiError);
      assert.equal(error.kind, "network");
      assert.doesNotMatch(error.message, /secret-token|private\.invalid|https?:\/\//);
      assert.equal("cause" in error, false);
      return true;
    });

    const apiFailure = new TelegramBotApi({
      token: TOKEN,
      fetch: (async () =>
        jsonResponse(
          {
            ok: false,
            error_code: 429,
            description: `retry ${TOKEN} at https://private.invalid`,
            parameters: { retry_after: 3 },
          },
          429,
        )) as typeof globalThis.fetch,
    });

    await assert.rejects(apiFailure.getUpdates({}), (error: unknown) => {
      assert.ok(error instanceof TelegramApiError);
      assert.equal(error.kind, "api");
      assert.equal(error.telegramErrorCode, 429);
      assert.equal(error.retryAfterSeconds, 3);
      assert.doesNotMatch(error.message, /secret-token|private\.invalid|https?:\/\//);
      return true;
    });
  });
});

function message(messageId: number, text?: string): Record<string, unknown> {
  return {
    message_id: messageId,
    date: 1,
    chat: { id: 42, type: "private" },
    ...(text === undefined ? {} : { text }),
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
