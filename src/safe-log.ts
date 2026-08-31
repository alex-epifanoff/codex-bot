const BOT_TOKEN = /\d{5,}:[A-Za-z0-9_-]{20,}/gu;
const CALLBACK_BEARER = /c1\.[A-Za-z0-9_-]{22}/gu;
const QUOTED_WINDOWS_ABSOLUTE_PATH =
  /(["'])((?:[A-Za-z]:[\\/]|\\\\[^\\/\r\n"'<>|]+[\\/][^\\/\r\n"'<>|]+)[^\r\n]*?)\1/gu;
const UNQUOTED_WINDOWS_ABSOLUTE_PATH =
  /(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/]|\\\\[^\\/\r\n"'<>|]+[\\/][^\\/\r\n"'<>|]+)[^\r\n]*/gu;
const MAX_LOG_MESSAGE_LENGTH = 500;

export function redactDiagnostic(value: string): string {
  return value
    .replace(BOT_TOKEN, "<telegram-token>")
    .replace(CALLBACK_BEARER, "<callback-token>")
    .replace(QUOTED_WINDOWS_ABSOLUTE_PATH, "$1<local-path>$1")
    .replace(UNQUOTED_WINDOWS_ABSOLUTE_PATH, "<local-path>");
}

export function safeErrorSummary(error: unknown): string {
  if (!(error instanceof Error)) return "UnknownError";
  const name = /^[A-Za-z][A-Za-z0-9]*$/u.test(error.name)
    ? error.name
    : "Error";
  const message = redactDiagnostic(error.message)
    .replace(/[\r\n\t]+/gu, " ")
    .slice(0, MAX_LOG_MESSAGE_LENGTH);
  return message.length === 0 ? name : `${name}: ${message}`;
}

export function logLifecycleEvent(
  event: string,
  fields: Readonly<Record<string, string | number | boolean>> = {},
): void {
  const safeEvent = event.replace(/[^a-z0-9_.-]/giu, "_").slice(0, 80);
  const safeFields = Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key.replace(/[^a-z0-9_.-]/giu, "_").slice(0, 80),
      typeof value === "string" ? redactDiagnostic(value).slice(0, 160) : value,
    ]),
  );
  process.stdout.write(`${JSON.stringify({ event: safeEvent, ...safeFields })}\n`);
}
