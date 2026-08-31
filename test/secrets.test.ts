import assert from "node:assert/strict";
import test from "node:test";

import {
  loadTelegramToken,
  validateTelegramToken,
  withoutBotSecrets,
} from "../src/secrets.js";

const VALID_TOKEN = ["123456789", "abcdefghijklmnopqrstuvwxyz_ABCDE"].join(":");

test("loads a Telegram token from the development environment", async () => {
  const token = await loadTelegramToken({
    environment: { CODEX_TG_BOT_TOKEN: ` ${VALID_TOKEN} ` },
    platform: "linux",
  });
  assert.equal(token, VALID_TOKEN);
});

test("uses the protected-token reader when the environment is empty", async () => {
  const token = await loadTelegramToken({
    environment: {},
    platform: "win32",
    readProtectedToken: async () => VALID_TOKEN,
  });
  assert.equal(token, VALID_TOKEN);
});

test("rejects malformed tokens without echoing the value", () => {
  assert.throws(
    () => validateTelegramToken("secret-value"),
    (error: unknown) => {
      if (!(error instanceof Error)) {
        return false;
      }
      assert.doesNotMatch(error.message, /secret-value/u);
      return true;
    },
  );
});

test("removes all bot-only secrets from a child environment", () => {
  const cleaned = withoutBotSecrets({
    PATH: "safe",
    CODEX_TG_BOT_TOKEN: VALID_TOKEN,
    CODEX_TG_CONFIG: "private.json",
    TELEGRAM_BOT_TOKEN: VALID_TOKEN,
  });
  assert.deepEqual(cleaned, { PATH: "safe" });
});
