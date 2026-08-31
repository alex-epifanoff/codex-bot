import { randomBytes } from "node:crypto";

import type {
  OpaqueCallbackData,
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
} from "./types.js";

const MAX_CALLBACK_DATA_BYTES = 64;

export function opaqueCallbackData(value: string): OpaqueCallbackData {
  const byteLength = Buffer.byteLength(value, "utf8");
  if (byteLength === 0 || byteLength > MAX_CALLBACK_DATA_BYTES) {
    throw new RangeError(
      `callback_data must contain between 1 and ${MAX_CALLBACK_DATA_BYTES} UTF-8 bytes`,
    );
  }

  return value as OpaqueCallbackData;
}

export function createOpaqueCallbackData(byteLength = 18): OpaqueCallbackData {
  if (!Number.isSafeInteger(byteLength) || byteLength < 12 || byteLength > 45) {
    throw new RangeError("opaque callback tokens must use between 12 and 45 random bytes");
  }

  return opaqueCallbackData(randomBytes(byteLength).toString("base64url"));
}

export function callbackButton(
  text: string,
  callbackData: OpaqueCallbackData,
): TelegramInlineKeyboardButton {
  if (text.length === 0) {
    throw new RangeError("button text must not be empty");
  }

  // Revalidate branded values at the transport boundary in case JavaScript callers bypassed TypeScript.
  opaqueCallbackData(callbackData);
  return { text, callback_data: callbackData };
}

export function inlineKeyboard(
  rows: readonly (readonly TelegramInlineKeyboardButton[])[],
): TelegramInlineKeyboardMarkup {
  if (rows.length === 0 || rows.some((row) => row.length === 0)) {
    throw new RangeError("inline keyboards must contain at least one non-empty row");
  }

  return {
    inline_keyboard: rows.map((row) =>
      row.map((button) => callbackButton(button.text, button.callback_data)),
    ),
  };
}
