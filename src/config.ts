import { open } from "node:fs/promises";
import { win32 } from "node:path";
import {
  canonicalizeWorkspaceRoot,
  isPathWithin,
  normalizeWindowsLocalAbsolutePath,
} from "./security/windows-path.js";

const CONFIG_MAX_BYTES = 64 * 1024;
const WORKSPACE_ID = /^[a-z][a-z0-9_-]{0,31}$/u;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;

export interface WorkspaceConfig {
  readonly id: string;
  readonly label: string;
  readonly root: string;
  readonly canonicalRoot: string;
  readonly canonicalInbox: string;
}

export interface ProxyConfig {
  readonly ownerUserId: number;
  readonly privateChatId: number;
  readonly workspaces: readonly WorkspaceConfig[];
  readonly codexVersionPattern: string;
  readonly historyPageSize: number;
  readonly maxUploadBytes: number;
  readonly maxDownloadBytes: number;
  readonly inboxQuotaBytes: number;
}

export class ConfigValidationError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.name = "ConfigValidationError";
    this.field = field;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertExactKeys(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  const allow = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allow.has(key)) {
      throw new ConfigValidationError(field, `unknown property ${JSON.stringify(key)}`);
    }
  }
  for (const key of allowed) {
    if (!(key in value)) {
      throw new ConfigValidationError(`${field}.${key}`, "required property is missing");
    }
  }
}

function requireSafePositiveInteger(
  value: unknown,
  field: string,
  minimum = 1,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (!Number.isSafeInteger(value) || typeof value !== "number" || value < minimum || value > maximum) {
    throw new ConfigValidationError(field, `must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function requireString(value: unknown, field: string, maximumLength: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximumLength) {
    throw new ConfigValidationError(field, `must be a non-empty string of at most ${maximumLength} characters`);
  }
  if (CONTROL_CHARACTER.test(value)) {
    throw new ConfigValidationError(field, "control and bidi-control characters are not allowed");
  }
  return value;
}

async function parseWorkspace(value: unknown, index: number): Promise<WorkspaceConfig> {
  const field = `workspaces[${index}]`;
  if (!isRecord(value)) {
    throw new ConfigValidationError(field, "must be an object");
  }
  assertExactKeys(value, ["id", "label", "root"], field);
  const id = requireString(value.id, `${field}.id`, 32);
  if (!WORKSPACE_ID.test(id)) {
    throw new ConfigValidationError(`${field}.id`, "must match ^[a-z][a-z0-9_-]{0,31}$");
  }
  const label = requireString(value.label, `${field}.label`, 64).trim();
  if (label.length === 0) {
    throw new ConfigValidationError(`${field}.label`, "must not contain only whitespace");
  }

  const configuredRoot = requireString(value.root, `${field}.root`, 240);
  let canonicalRoot: string;
  try {
    const normalizedRoot = normalizeWindowsLocalAbsolutePath(configuredRoot);
    if (normalizedRoot === win32.parse(normalizedRoot).root) {
      throw new Error("a drive root is too broad to use as a workspace");
    }
    canonicalRoot = await canonicalizeWorkspaceRoot(normalizedRoot);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigValidationError(`${field}.root`, reason);
  }
  return {
    id,
    label,
    root: configuredRoot,
    canonicalRoot,
    canonicalInbox: win32.join(canonicalRoot, ".codex-tg", "inbox"),
  };
}

export async function validateConfig(value: unknown): Promise<ProxyConfig> {
  if (!isRecord(value)) {
    throw new ConfigValidationError("config", "must be an object");
  }
  assertExactKeys(
    value,
    [
      "ownerUserId",
      "privateChatId",
      "workspaces",
      "codexVersionPattern",
      "historyPageSize",
      "maxUploadBytes",
      "maxDownloadBytes",
      "inboxQuotaBytes",
    ],
    "config",
  );

  const ownerUserId = requireSafePositiveInteger(value.ownerUserId, "ownerUserId");
  const privateChatId = requireSafePositiveInteger(value.privateChatId, "privateChatId");
  if (!Array.isArray(value.workspaces) || value.workspaces.length < 1 || value.workspaces.length > 32) {
    throw new ConfigValidationError("workspaces", "must contain between 1 and 32 static workspace entries");
  }

  const workspaces: WorkspaceConfig[] = [];
  for (const [index, workspace] of value.workspaces.entries()) {
    workspaces.push(await parseWorkspace(workspace, index));
  }

  const ids = new Set<string>();
  for (const workspace of workspaces) {
    if (ids.has(workspace.id)) {
      throw new ConfigValidationError("workspaces", `duplicate workspace id ${workspace.id}`);
    }
    ids.add(workspace.id);
  }
  for (let leftIndex = 0; leftIndex < workspaces.length; leftIndex += 1) {
    const left = workspaces[leftIndex];
    if (left === undefined) continue;
    for (let rightIndex = leftIndex + 1; rightIndex < workspaces.length; rightIndex += 1) {
      const right = workspaces[rightIndex];
      if (right === undefined) continue;
      if (isPathWithin(left.canonicalRoot, right.canonicalRoot) || isPathWithin(right.canonicalRoot, left.canonicalRoot)) {
        throw new ConfigValidationError(
          "workspaces",
          `workspace roots overlap: ${left.id} and ${right.id}`,
        );
      }
    }
  }

  const codexVersionPattern = requireString(value.codexVersionPattern, "codexVersionPattern", 256);
  try {
    void new RegExp(codexVersionPattern, "u");
  } catch (error) {
    throw new ConfigValidationError(
      "codexVersionPattern",
      error instanceof Error ? error.message : "must be a valid regular expression",
    );
  }

  const historyPageSize = requireSafePositiveInteger(value.historyPageSize, "historyPageSize", 1, 20);
  const maxUploadBytes = requireSafePositiveInteger(value.maxUploadBytes, "maxUploadBytes", 1, 20 * 1024 * 1024);
  const maxDownloadBytes = requireSafePositiveInteger(
    value.maxDownloadBytes,
    "maxDownloadBytes",
    1,
    50 * 1024 * 1024,
  );
  const inboxQuotaBytes = requireSafePositiveInteger(
    value.inboxQuotaBytes,
    "inboxQuotaBytes",
    maxUploadBytes,
    10 * 1024 * 1024 * 1024,
  );

  return Object.freeze({
    ownerUserId,
    privateChatId,
    workspaces: Object.freeze(workspaces.map((workspace) => Object.freeze(workspace))),
    codexVersionPattern,
    historyPageSize,
    maxUploadBytes,
    maxDownloadBytes,
    inboxQuotaBytes,
  });
}

export async function loadConfig(configPath: string): Promise<ProxyConfig> {
  const handle = await open(configPath, "r");
  let json: string;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > CONFIG_MAX_BYTES) {
      throw new ConfigValidationError("config", `must be a regular file no larger than ${CONFIG_MAX_BYTES} bytes`);
    }
    json = await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch (error) {
    throw new ConfigValidationError("config", error instanceof Error ? error.message : "invalid JSON");
  }
  return validateConfig(parsed);
}
