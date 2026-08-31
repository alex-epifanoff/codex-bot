import type { CodexHistoryPage } from "./codex/sessions.js";

const DEFAULT_MAX_MESSAGE_CHARACTERS = 6_000;
const DEFAULT_MAX_PAGE_CHARACTERS = 24_000;

export interface RenderHistoryOptions {
  readonly maxMessageCharacters?: number;
  readonly maxPageCharacters?: number;
}

function truncateText(text: string, maximum: number): string {
  if (text.length <= maximum) return text;
  return `${text.slice(0, Math.max(0, maximum - 19))}\n… [message clipped]`;
}

export function renderHistoryPage(
  page: CodexHistoryPage,
  options: RenderHistoryOptions = {},
): string {
  const maxMessageCharacters =
    options.maxMessageCharacters ?? DEFAULT_MAX_MESSAGE_CHARACTERS;
  const maxPageCharacters = options.maxPageCharacters ?? DEFAULT_MAX_PAGE_CHARACTERS;
  if (!Number.isSafeInteger(maxMessageCharacters) || maxMessageCharacters < 100) {
    throw new RangeError("maxMessageCharacters must be an integer of at least 100");
  }
  if (!Number.isSafeInteger(maxPageCharacters) || maxPageCharacters < 500) {
    throw new RangeError("maxPageCharacters must be an integer of at least 500");
  }

  const turns =
    page.sortDirection === "desc" ? [...page.turns].reverse() : [...page.turns];
  const blocks: string[] = [`History — ${page.thread.title}`];
  for (const turn of turns) {
    for (const message of turn.messages) {
      const label = message.role === "user" ? "You" : "Codex";
      blocks.push(`${label}:\n${truncateText(message.text, maxMessageCharacters)}`);
    }
  }
  if (blocks.length === 1) blocks.push("No user or assistant messages on this page.");

  const output: string[] = [];
  let used = 0;
  for (const block of blocks) {
    const separatorLength = output.length === 0 ? 0 : 2;
    if (used + separatorLength + block.length > maxPageCharacters) {
      output.push("… [history page clipped]");
      break;
    }
    output.push(block);
    used += separatorLength + block.length;
  }
  return output.join("\n\n");
}
