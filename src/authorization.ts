import type {
  TelegramCallbackQuery,
  TelegramMessage,
  TelegramUpdate,
} from "./telegram/types.js";

export interface TelegramAuthorizationPolicy {
  readonly ownerUserId: number;
  readonly privateChatId: number;
}

export type AuthorizedTelegramUpdate =
  | {
      readonly kind: "message";
      readonly updateId: number;
      readonly message: TelegramMessage;
      readonly userId: number;
      readonly chatId: number;
    }
  | {
      readonly kind: "callback";
      readonly updateId: number;
      readonly callback: TelegramCallbackQuery;
      readonly message: TelegramMessage;
      readonly userId: number;
      readonly chatId: number;
    };

/** Returns no details for unauthorized updates so callers can ignore them silently. */
export function authorizeTelegramUpdate(
  update: TelegramUpdate,
  policy: TelegramAuthorizationPolicy,
): AuthorizedTelegramUpdate | undefined {
  const message = update.message;
  if (
    message !== undefined &&
    message.chat.type === "private" &&
    message.chat.id === policy.privateChatId &&
    message.from?.id === policy.ownerUserId &&
    message.from.is_bot === false
  ) {
    return {
      kind: "message",
      updateId: update.update_id,
      message,
      userId: message.from.id,
      chatId: message.chat.id,
    };
  }

  const callback = update.callback_query;
  const callbackMessage = callback?.message;
  if (
    callback !== undefined &&
    callbackMessage !== undefined &&
    callbackMessage.chat.type === "private" &&
    callbackMessage.chat.id === policy.privateChatId &&
    callback.from.id === policy.ownerUserId &&
    callback.from.is_bot === false
  ) {
    return {
      kind: "callback",
      updateId: update.update_id,
      callback,
      message: callbackMessage,
      userId: callback.from.id,
      chatId: callbackMessage.chat.id,
    };
  }

  return undefined;
}
