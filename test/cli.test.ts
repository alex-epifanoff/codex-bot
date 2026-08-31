import assert from "node:assert/strict";
import test from "node:test";

import { parseCliArguments } from "../src/cli.js";

test("parses local startup options", () => {
  assert.deepEqual(parseCliArguments(["--config", "safe.json", "--check"], "D:\\bot"), {
    configPath: "D:\\bot\\safe.json",
    checkOnly: true,
    showHelp: false,
  });
});

test("rejects unknown and missing startup options", () => {
  assert.throws(() => parseCliArguments(["--config"], "D:\\bot"), /requires/u);
  assert.throws(() => parseCliArguments(["--new"], "D:\\bot"), /Unknown/u);
});
