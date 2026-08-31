export type BotCommandName =
  | "start"
  | "help"
  | "workspaces"
  | "sessions"
  | "new"
  | "history"
  | "where"
  | "refresh"
  | "stop"
  | "unbind"
  | "download";

export type ParsedTelegramText =
  | {
      readonly kind: "prompt";
      readonly text: string;
    }
  | {
      readonly kind: "command";
      readonly name: BotCommandName;
      readonly argument: string;
    }
  | {
      readonly kind: "unknown-command";
      readonly name: string;
    }
  | {
      readonly kind: "empty";
    };

const COMMAND_NAMES = new Set<BotCommandName>([
  "start",
  "help",
  "workspaces",
  "sessions",
  "new",
  "history",
  "where",
  "refresh",
  "stop",
  "unbind",
  "download",
]);

export function parseTelegramText(text: string): ParsedTelegramText {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { kind: "empty" };
  if (!trimmed.startsWith("/")) return { kind: "prompt", text };

  const separatorIndex = trimmed.search(/\s/u);
  const rawCommand =
    separatorIndex === -1 ? trimmed.slice(1) : trimmed.slice(1, separatorIndex);
  const rawName = (rawCommand.split("@", 1)[0] ?? "").toLocaleLowerCase("en-US");
  if (!COMMAND_NAMES.has(rawName as BotCommandName)) {
    return { kind: "unknown-command", name: rawName };
  }

  return {
    kind: "command",
    name: rawName as BotCommandName,
    argument: separatorIndex === -1 ? "" : trimmed.slice(separatorIndex).trim(),
  };
}

export const HELP_TEXT = [
  "Codex Telegram Proxy",
  "",
  "/workspaces — select an allowlisted project",
  "/sessions — select an existing VS Code Codex chat",
  "/new [first message] — start a new native chat in the selected workspace",
  "/history — show recent native conversation turns",
  "/where — show the current binding",
  "/refresh — refresh native sessions",
  "/stop — interrupt the active Telegram turn",
  "/unbind — clear the selected session",
  "/download <relative-path> — prepare a workspace file for confirmation",
  "",
  "Send text to continue the selected native Codex chat. After /new, the next text starts its first turn. Send a document to stage it in the selected workspace.",
  "",
  "If a session is open in VS Code, Telegram may report Busy in VS Code.",
].join("\n");
