import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const TOKEN_ENVIRONMENT_KEY = "CODEX_TG_BOT_TOKEN";
const BOT_TOKEN_PATTERN = /^\d{5,}:[A-Za-z0-9_-]{20,}$/u;

export interface TokenLoadOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly readProtectedToken?: () => Promise<string>;
}

export function validateTelegramToken(value: string): string {
  const token = value.trim();
  if (!BOT_TOKEN_PATTERN.test(token)) {
    throw new Error("The Telegram bot token is missing or malformed.");
  }
  return token;
}

export async function loadTelegramToken(
  options: TokenLoadOptions = {},
): Promise<string> {
  const environment = options.environment ?? process.env;
  const environmentToken = environment[TOKEN_ENVIRONMENT_KEY];
  if (environmentToken !== undefined && environmentToken.trim() !== "") {
    return validateTelegramToken(environmentToken);
  }

  if (options.readProtectedToken !== undefined) {
    return validateTelegramToken(await options.readProtectedToken());
  }

  if ((options.platform ?? process.platform) !== "win32") {
    throw new Error(
      `${TOKEN_ENVIRONMENT_KEY} is required outside Windows. Do not store it in the repository.`,
    );
  }

  const readerPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "scripts",
    "read-token.ps1",
  );
  const { stdout } = await execFileAsync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      readerPath,
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 16 * 1024,
      env: { ...process.env, [TOKEN_ENVIRONMENT_KEY]: undefined },
    },
  );
  return validateTelegramToken(stdout);
}

export function withoutBotSecrets(
  environment: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const cleanEnvironment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(environment)) {
    const upperKey = key.toUpperCase();
    if (
      upperKey.startsWith("CODEX_TG_") ||
      upperKey.startsWith("TELEGRAM_")
    ) {
      continue;
    }
    if (value !== undefined) {
      cleanEnvironment[key] = value;
    }
  }
  return cleanEnvironment;
}
