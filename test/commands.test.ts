import assert from "node:assert/strict";
import test from "node:test";

import { parseTelegramText } from "../src/commands.js";

test("preserves normal text as a prompt", () => {
  assert.deepEqual(parseTelegramText("  inspect the tests  "), {
    kind: "prompt",
    text: "  inspect the tests  ",
  });
});

test("parses commands, bot suffixes, and arguments", () => {
  assert.deepEqual(parseTelegramText("/sessions@my_bot"), {
    kind: "command",
    name: "sessions",
    argument: "",
  });
  assert.deepEqual(parseTelegramText("/download src/main.ts"), {
    kind: "command",
    name: "download",
    argument: "src/main.ts",
  });
});

test("parses native new-chat commands", () => {
  assert.deepEqual(parseTelegramText("/new"), {
    kind: "command",
    name: "new",
    argument: "",
  });
  assert.deepEqual(parseTelegramText("/new@my_bot Fix the failing test"), {
    kind: "command",
    name: "new",
    argument: "Fix the failing test",
  });
});

test("distinguishes unknown and empty input", () => {
  assert.deepEqual(parseTelegramText("/bogus"), {
    kind: "unknown-command",
    name: "bogus",
  });
  assert.deepEqual(parseTelegramText("   "), { kind: "empty" });
});
