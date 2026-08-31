const CODEX_CONTROL_ENV_KEYS = new Set([
  "CODEX_AGENT_ID",
  "CODEX_CI",
  "CODEX_EXECUTION_MODE",
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  "CODEX_MANAGED_BY_NPM",
  "CODEX_PERMISSION_PROFILE",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "CODEX_SESSION_ID",
  "CODEX_THREAD_ID",
]);

const DEFAULT_SECRET_ENV_KEYS = new Set([
  "BOT_TOKEN",
  "CODEX_TG_BOT_TOKEN",
  "CODEX_TELEGRAM_BOT_TOKEN",
  "TELEGRAM_BOT_TOKEN",
  "TG_BOT_TOKEN",
]);

export interface SanitizeCodexEnvironmentOptions {
  readonly extraSecretKeys?: readonly string[];
}

/**
 * Builds an environment for a standalone Codex child.
 *
 * CODEX_HOME and authentication-related variables are intentionally retained so
 * the child uses the same native installation and account as VS Code. Variables
 * that identify the current host thread are removed to prevent accidental nesting.
 */
export function sanitizeCodexChildEnvironment(
  source: NodeJS.ProcessEnv = process.env,
  options: SanitizeCodexEnvironmentOptions = {},
): NodeJS.ProcessEnv {
  const secretKeys = new Set(DEFAULT_SECRET_ENV_KEYS);
  for (const key of options.extraSecretKeys ?? []) {
    secretKeys.add(key.toUpperCase());
  }

  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) {
      continue;
    }

    const normalizedKey = key.toUpperCase();
    if (
      CODEX_CONTROL_ENV_KEYS.has(normalizedKey) ||
      secretKeys.has(normalizedKey) ||
      normalizedKey.startsWith("CODEX_TG_") ||
      normalizedKey.startsWith("TELEGRAM_") ||
      normalizedKey.startsWith("TG_BOT_")
    ) {
      continue;
    }

    result[key] = value;
  }

  return result;
}

export const codexControlEnvironmentKeys: readonly string[] = Object.freeze([
  ...CODEX_CONTROL_ENV_KEYS,
]);
