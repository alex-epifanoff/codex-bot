import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  callbackButton,
  createOpaqueCallbackData,
  inlineKeyboard,
  opaqueCallbackData,
} from "../src/telegram/keyboard.js";

describe("inline keyboard helpers", () => {
  it("creates non-semantic callback tokens accepted by Telegram", () => {
    const first = createOpaqueCallbackData();
    const second = createOpaqueCallbackData();

    assert.notEqual(first, second);
    assert.match(first, /^[A-Za-z0-9_-]+$/);
    assert.ok(Buffer.byteLength(first, "utf8") <= 64);
    assert.deepEqual(inlineKeyboard([[callbackButton("Allow once", first)]]), {
      inline_keyboard: [[{ text: "Allow once", callback_data: first }]],
    });
  });

  it("rejects empty or oversized callback data", () => {
    assert.throws(() => opaqueCallbackData(""), RangeError);
    assert.throws(() => opaqueCallbackData("x".repeat(65)), RangeError);
  });
});
