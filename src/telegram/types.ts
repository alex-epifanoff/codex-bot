export type TelegramChatType = "private" | "group" | "supergroup" | "channel";

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramChat {
  id: number;
  type: TelegramChatType;
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
}

export interface TelegramDocument {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  date: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  caption?: string;
  document?: TelegramDocument;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  inline_message_id?: string;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramFile {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  file_path?: string;
}

export interface TelegramWebhookInfo {
  url: string;
  has_custom_certificate: boolean;
  pending_update_count: number;
  ip_address?: string;
  last_error_date?: number;
  last_error_message?: string;
  last_synchronization_error_date?: number;
  max_connections?: number;
  allowed_updates?: string[];
}

declare const callbackDataBrand: unique symbol;

/** A short, non-semantic lookup token suitable for Telegram callback_data. */
export type OpaqueCallbackData = string & {
  readonly [callbackDataBrand]: true;
};

export interface TelegramInlineKeyboardButton {
  text: string;
  callback_data: OpaqueCallbackData;
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export interface TelegramGetUpdatesParams {
  offset?: number;
  limit?: number;
  timeout?: number;
  allowed_updates?: readonly ("message" | "callback_query")[];
}

export interface TelegramSendMessageParams {
  chat_id: number;
  text: string;
  message_thread_id?: number;
  disable_notification?: boolean;
  protect_content?: boolean;
  reply_markup?: TelegramInlineKeyboardMarkup;
}

export interface TelegramEditMessageTextParams {
  text: string;
  chat_id?: number;
  message_id?: number;
  inline_message_id?: string;
  reply_markup?: TelegramInlineKeyboardMarkup;
}

export interface TelegramAnswerCallbackQueryParams {
  callback_query_id: string;
  text?: string;
  show_alert?: boolean;
  cache_time?: number;
}

export interface TelegramGetFileParams {
  file_id: string;
}

export type TelegramDocumentSource =
  | {
      readonly kind: "file_id";
      readonly fileId: string;
    }
  | {
      readonly kind: "blob";
      readonly blob: Blob;
      readonly filename: string;
    };

export interface TelegramSendDocumentParams {
  chat_id: number;
  document: TelegramDocumentSource;
  message_thread_id?: number;
  caption?: string;
  disable_notification?: boolean;
  protect_content?: boolean;
  reply_markup?: TelegramInlineKeyboardMarkup;
}

export interface TelegramFileDownload {
  readonly body: ReadableStream<Uint8Array>;
  readonly contentLength?: number;
  readonly contentType?: string;
}
