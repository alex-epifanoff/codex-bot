import { execFile } from "node:child_process";
import { access, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { CodexDiscoveryError, CodexVersionError } from "./errors.js";

const execFileAsync = promisify(execFile);
const EXTENSION_ID = "openai.chatgpt";
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;
const DEFAULT_MINIMUM_VERSION: CodexVersion = Object.freeze({
  major: 0,
  minor: 151,
  patch: 0,
  prerelease: undefined,
  raw: "0.151.0",
});

export interface CodexVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: string | undefined;
  readonly raw: string;
}

export interface DiscoveredCodexBinary {
  readonly path: string;
  readonly extensionRoot: string;
  readonly version: CodexVersion;
  readonly versionOutput: string;
}

export interface CodexDiscoveryDependencies {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly locateExtension?: () => Promise<string>;
  readonly canonicalize?: (candidate: string) => Promise<string>;
  readonly isFile?: (candidate: string) => Promise<boolean>;
  readonly readVersion?: (binaryPath: string) => Promise<string>;
}

export interface DiscoverCodexBinaryOptions {
  readonly minimumVersion?: CodexVersion;
  readonly versionPattern?: string | RegExp;
  readonly timeoutMs?: number;
  readonly dependencies?: CodexDiscoveryDependencies;
}

export function parseCodexVersion(versionOutput: string): CodexVersion {
  const match = /\bcodex-cli\s+(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?\b/.exec(
    versionOutput.trim(),
  );
  if (match === null) {
    throw new CodexVersionError(`Unrecognized Codex version output: ${versionOutput.trim()}`);
  }

  const major = Number.parseInt(match[1] ?? "", 10);
  const minor = Number.parseInt(match[2] ?? "", 10);
  const patch = Number.parseInt(match[3] ?? "", 10);
  if (![major, minor, patch].every(Number.isSafeInteger)) {
    throw new CodexVersionError(`Invalid Codex version output: ${versionOutput.trim()}`);
  }

  return {
    major,
    minor,
    patch,
    prerelease: match[4],
    raw: `${major}.${minor}.${patch}${match[4] === undefined ? "" : `-${match[4]}`}`,
  };
}

export function compareCodexVersions(left: CodexVersion, right: CodexVersion): number {
  for (const key of ["major", "minor", "patch"] as const) {
    if (left[key] !== right[key]) {
      return left[key] < right[key] ? -1 : 1;
    }
  }

  return 0;
}

export function assertSupportedCodexVersion(
  actual: CodexVersion,
  minimum: CodexVersion = DEFAULT_MINIMUM_VERSION,
): void {
  if (compareCodexVersions(actual, minimum) < 0) {
    throw new CodexVersionError(
      `Codex ${actual.raw} is too old; this proxy requires ${minimum.raw} or newer`,
    );
  }
}

export function assertCodexVersionPattern(
  versionOutput: string,
  versionPattern: string | RegExp,
): void {
  let pattern: RegExp;
  try {
    pattern =
      typeof versionPattern === "string"
        ? new RegExp(versionPattern, "u")
        : new RegExp(versionPattern.source, versionPattern.flags.replace(/[gy]/gu, ""));
  } catch (error) {
    throw new CodexVersionError("Configured Codex version pattern is invalid", { cause: error });
  }
  if (!pattern.test(versionOutput.trim())) {
    throw new CodexVersionError(
      `Codex version output does not match the configured compatibility pattern: ${versionOutput.trim()}`,
    );
  }
}

function binaryRelativePath(platform: NodeJS.Platform, arch: string): string {
  const architecture = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : null;
  if (architecture === null) {
    throw new CodexDiscoveryError(`Unsupported architecture for bundled Codex: ${arch}`);
  }

  switch (platform) {
    case "win32":
      return path.join("bin", `windows-${architecture}`, "codex.exe");
    case "darwin":
      return path.join("bin", `darwin-${architecture}`, "codex");
    case "linux":
      return path.join("bin", `linux-${architecture}`, "codex");
    default:
      throw new CodexDiscoveryError(`Unsupported platform for bundled Codex: ${platform}`);
  }
}

async function locateActiveExtension(timeoutMs: number): Promise<string> {
  try {
    if (process.platform === "win32") {
      const commandProcessor = process.env.ComSpec ?? "cmd.exe";
      const { stdout } = await execFileAsync(
        commandProcessor,
        ["/d", "/s", "/c", `code --locate-extension ${EXTENSION_ID}`],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 },
      );
      return stdout.trim();
    }

    const { stdout } = await execFileAsync(
      "code",
      ["--locate-extension", EXTENSION_ID],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 },
    );
    return stdout.trim();
  } catch (error) {
    throw new CodexDiscoveryError(
      `Could not locate the active ${EXTENSION_ID} VS Code extension`,
      { cause: error },
    );
  }
}

async function isRegularFile(candidate: string): Promise<boolean> {
  try {
    await access(candidate);
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

async function getVersionOutput(binaryPath: string, timeoutMs: number): Promise<string> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ["--version"], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
    return `${stdout}${stderr}`.trim();
  } catch (error) {
    throw new CodexDiscoveryError(`Could not execute bundled Codex at ${binaryPath}`, {
      cause: error,
    });
  }
}

function isWithinRoot(root: string, candidate: string, platform: NodeJS.Platform): boolean {
  const normalize = (value: string): string =>
    platform === "win32" ? value.toLocaleLowerCase("en-US") : value;
  const normalizedRoot = normalize(path.resolve(root));
  const normalizedCandidate = normalize(path.resolve(candidate));
  const relative = path.relative(normalizedRoot, normalizedCandidate);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

export async function discoverCodexBinary(
  options: DiscoverCodexBinaryOptions = {},
): Promise<DiscoveredCodexBinary> {
  const dependencies = options.dependencies ?? {};
  const platform = dependencies.platform ?? process.platform;
  const arch = dependencies.arch ?? process.arch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const canonicalize = dependencies.canonicalize ?? realpath;
  const extensionOutput = await (dependencies.locateExtension ?? (() => locateActiveExtension(timeoutMs)))();
  const extensionLine = extensionOutput
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .at(-1);
  if (extensionLine === undefined || !path.isAbsolute(extensionLine)) {
    throw new CodexDiscoveryError(
      `VS Code returned an invalid ${EXTENSION_ID} extension path: ${extensionOutput}`,
    );
  }

  let extensionRoot: string;
  try {
    extensionRoot = await canonicalize(extensionLine);
  } catch (error) {
    throw new CodexDiscoveryError(`Could not resolve extension path ${extensionLine}`, {
      cause: error,
    });
  }

  const candidate = path.join(extensionRoot, binaryRelativePath(platform, arch));
  const fileCheck = dependencies.isFile ?? isRegularFile;
  if (!(await fileCheck(candidate))) {
    throw new CodexDiscoveryError(`Bundled Codex binary was not found at ${candidate}`);
  }

  const binaryPath = await canonicalize(candidate);
  if (!isWithinRoot(extensionRoot, binaryPath, platform)) {
    throw new CodexDiscoveryError(`Bundled Codex binary resolves outside its extension: ${binaryPath}`);
  }

  const versionOutput = await (
    dependencies.readVersion ?? ((resolvedPath) => getVersionOutput(resolvedPath, timeoutMs))
  )(binaryPath);
  const version = parseCodexVersion(versionOutput);
  assertSupportedCodexVersion(version, options.minimumVersion);
  if (options.versionPattern !== undefined) {
    assertCodexVersionPattern(versionOutput, options.versionPattern);
  }

  return {
    path: binaryPath,
    extensionRoot,
    version,
    versionOutput,
  };
}

export const minimumSupportedCodexVersion: CodexVersion = DEFAULT_MINIMUM_VERSION;
