import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  assertCodexVersionPattern,
  assertSupportedCodexVersion,
  discoverCodexBinary,
  parseCodexVersion,
} from "../src/codex/discovery.js";
import { sanitizeCodexChildEnvironment } from "../src/codex/environment.js";
import { CodexDiscoveryError, CodexVersionError } from "../src/codex/errors.js";

test("parseCodexVersion accepts the bundled alpha version and enforces compatibility", () => {
  const version = parseCodexVersion("codex-cli 0.151.0-alpha.7.2\n");
  assert.deepEqual(version, {
    major: 0,
    minor: 151,
    patch: 0,
    prerelease: "alpha.7.2",
    raw: "0.151.0-alpha.7.2",
  });
  assert.doesNotThrow(() => assertSupportedCodexVersion(version));
  assert.doesNotThrow(() =>
    assertCodexVersionPattern("codex-cli 0.151.0-alpha.7.2", "^codex-cli 0\\.151\\."),
  );
  assert.throws(
    () => assertCodexVersionPattern("codex-cli 0.151.0-alpha.7.2", "^codex-cli 1\\."),
    CodexVersionError,
  );
});

test("sanitizeCodexChildEnvironment preserves native auth/home and removes host identity and bot secrets", () => {
  const sanitized = sanitizeCodexChildEnvironment(
    {
      PATH: "C:\\Windows",
      CODEX_HOME: "C:\\Users\\example-user\\.codex",
      OPENAI_API_KEY: "native-auth-is-retained",
      CODEX_THREAD_ID: "parent-thread",
      CODEX_SESSION_ID: "parent-session",
      CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "codex_vscode",
      CODEX_PERMISSION_PROFILE: "injected-profile",
      CODEX_TG_BOT_TOKEN: "secret-one",
      CODEX_TG_OWNER: "bot-only",
      TELEGRAM_BOT_TOKEN: "secret-two",
      TELEGRAM_MODE: "bot-only-too",
      CUSTOM_PROXY_SECRET: "secret-three",
    },
    { extraSecretKeys: ["CUSTOM_PROXY_SECRET"] },
  );

  assert.equal(sanitized.CODEX_HOME, "C:\\Users\\example-user\\.codex");
  assert.equal(sanitized.OPENAI_API_KEY, "native-auth-is-retained");
  assert.equal(sanitized.PATH, "C:\\Windows");
  assert.equal(sanitized.CODEX_THREAD_ID, undefined);
  assert.equal(sanitized.CODEX_SESSION_ID, undefined);
  assert.equal(sanitized.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, undefined);
  assert.equal(sanitized.CODEX_PERMISSION_PROFILE, undefined);
  assert.equal(sanitized.CODEX_TG_BOT_TOKEN, undefined);
  assert.equal(sanitized.CODEX_TG_OWNER, undefined);
  assert.equal(sanitized.TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(sanitized.TELEGRAM_MODE, undefined);
  assert.equal(sanitized.CUSTOM_PROXY_SECRET, undefined);
});

test("discoverCodexBinary selects and validates the active extension bundle", async () => {
  const extensionRoot = "C:\\Users\\example-user\\.vscode\\extensions\\openai.chatgpt-test";
  const expectedBinary = path.join(
    extensionRoot,
    "bin",
    "windows-x86_64",
    "codex.exe",
  );
  const result = await discoverCodexBinary({
    versionPattern: "^codex-cli 0\\.151\\.",
    dependencies: {
      platform: "win32",
      arch: "x64",
      locateExtension: async () => `${extensionRoot}\r\n`,
      canonicalize: async (candidate) => path.normalize(candidate),
      isFile: async (candidate) => path.normalize(candidate) === path.normalize(expectedBinary),
      readVersion: async () => "codex-cli 0.151.0-alpha.7.2",
    },
  });

  assert.equal(result.path, path.normalize(expectedBinary));
  assert.equal(result.extensionRoot, path.normalize(extensionRoot));
  assert.equal(result.version.raw, "0.151.0-alpha.7.2");
});

test("discoverCodexBinary rejects a bundled path that resolves outside the extension", async () => {
  const extensionRoot = "C:\\safe\\openai.chatgpt-test";
  await assert.rejects(
    discoverCodexBinary({
      dependencies: {
        platform: "win32",
        arch: "x64",
        locateExtension: async () => extensionRoot,
        canonicalize: async (candidate) =>
          candidate.endsWith("codex.exe") ? "D:\\escape\\codex.exe" : path.normalize(candidate),
        isFile: async () => true,
        readVersion: async () => "codex-cli 0.151.0-alpha.7.2",
      },
    }),
    CodexDiscoveryError,
  );
});
