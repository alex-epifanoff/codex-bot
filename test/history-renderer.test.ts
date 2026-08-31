import assert from "node:assert/strict";
import test from "node:test";

import { renderHistoryPage } from "../src/history-renderer.js";
import type { CodexHistoryPage } from "../src/codex/sessions.js";

function page(): CodexHistoryPage {
  return {
    thread: {
      id: "thread",
      cwd: "D:\\work",
      title: "Native chat",
      source: "vscode",
      threadSource: undefined,
      status: "idle",
      historyMode: "paginated",
    },
    sortDirection: "desc",
    nextCursor: "next",
    turns: [
      {
        id: "new",
        status: "completed",
        items: [],
        messages: [{ id: "a2", role: "assistant", text: "new answer" }],
      },
      {
        id: "old",
        status: "completed",
        items: [],
        messages: [{ id: "u1", role: "user", text: "old question" }],
      },
    ],
  };
}

test("renders descending native pages chronologically", () => {
  const rendered = renderHistoryPage(page());
  assert.ok(rendered.indexOf("old question") < rendered.indexOf("new answer"));
  assert.match(rendered, /^History — Native chat/u);
});

test("clips individual messages and total rendered history", () => {
  const value = page();
  const large: CodexHistoryPage = {
    ...value,
    turns: [
      {
        id: "large",
        status: "completed",
        items: [],
        messages: [
          { id: "u", role: "user", text: "x".repeat(1_000) },
          { id: "a", role: "assistant", text: "y".repeat(1_000) },
        ],
      },
    ],
  };
  const rendered = renderHistoryPage(large, {
    maxMessageCharacters: 200,
    maxPageCharacters: 500,
  });
  assert.ok(rendered.length <= 500);
  assert.match(rendered, /message clipped/u);
});
