import assert from "node:assert/strict";
import test from "node:test";

import { authorizeTelegramUpdate } from "../src/authorization.js";
import type { TelegramUpdate } from "../src/telegram/types.js";

const policy = { ownerUserId: 10, privateChatId: 20 };

function messageUpdate(overrides: {
  userId?: number;
  chatId?: number;
  chatType?: "private" | "group";
  isBot?: boolean;
} = {}): TelegramUpdate {
  return {
    update_id: 1,
    message: {
      message_id: 2,
      date: 3,
      chat: {
        id: overrides.chatId ?? 20,
        type: overrides.chatType ?? "private",
      },
      from: {
        id: overrides.userId ?? 10,
        is_bot: overrides.isBot ?? false,
        first_name: "Owner",
      },
      text: "hello",
    },
  };
}

test("authorizes only the exact numeric owner and private chat", () => {
  assert.equal(authorizeTelegramUpdate(messageUpdate(), policy)?.kind, "message");
  assert.equal(
    authorizeTelegramUpdate(messageUpdate({ userId: 11 }), policy),
    undefined,
  );
  assert.equal(
    authorizeTelegramUpdate(messageUpdate({ chatId: 21 }), policy),
    undefined,
  );
  assert.equal(
    authorizeTelegramUpdate(messageUpdate({ chatType: "group" }), policy),
    undefined,
  );
  assert.equal(
    authorizeTelegramUpdate(messageUpdate({ isBot: true }), policy),
    undefined,
  );
});

test("authorizes callbacks against both callback sender and containing chat", () => {
  const update: TelegramUpdate = {
    update_id: 4,
    callback_query: {
      id: "callback",
      from: { id: 10, is_bot: false, first_name: "Owner" },
      data: "opaque",
      message: {
        message_id: 5,
        date: 6,
        chat: { id: 20, type: "private" },
      },
    },
  };
  assert.equal(authorizeTelegramUpdate(update, policy)?.kind, "callback");
  if (update.callback_query !== undefined) update.callback_query.from.id = 99;
  assert.equal(authorizeTelegramUpdate(update, policy), undefined);
});

test("does not authorize inline callbacks without a private chat message", () => {
  const update: TelegramUpdate = {
    update_id: 7,
    callback_query: {
      id: "inline",
      inline_message_id: "remote",
      from: { id: 10, is_bot: false, first_name: "Owner" },
      data: "opaque",
    },
  };
  assert.equal(authorizeTelegramUpdate(update, policy), undefined);
});
