import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { win32 } from "node:path";

import { normalizeWindowsLocalAbsolutePath } from "./security/windows-path.js";

export interface LocalRuntimePaths {
  readonly dataDirectory: string;
  readonly statePath: string;
  readonly installationId: string;
}

export function deriveInstallationId(dataDirectory: string): string {
  const digest = createHash("sha256")
    .update(dataDirectory.toLocaleLowerCase("en-US"), "utf8")
    .digest("hex")
    .slice(0, 32);
  return `install-${digest}`;
}

export async function prepareLocalRuntimePaths(
  environment: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<LocalRuntimePaths> {
  if (platform !== "win32") {
    throw new Error("This v1 proxy supports only the Windows VS Code Codex installation.");
  }
  const localAppData = environment.LOCALAPPDATA;
  if (localAppData === undefined || localAppData.trim() === "") {
    throw new Error("LOCALAPPDATA is unavailable.");
  }

  const canonicalParent = normalizeWindowsLocalAbsolutePath(await realpath(localAppData));
  const dataDirectory = win32.join(canonicalParent, "codex-telegram-proxy");
  await mkdir(dataDirectory, { recursive: false }).catch((error: unknown) => {
    if (!isErrno(error, "EEXIST")) throw error;
  });
  const stat = await lstat(dataDirectory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("The local proxy data location is not a normal directory.");
  }
  const canonicalData = normalizeWindowsLocalAbsolutePath(await realpath(dataDirectory));
  if (canonicalData.toLocaleLowerCase("en-US") !== dataDirectory.toLocaleLowerCase("en-US")) {
    throw new Error("The local proxy data location resolves through an alias or reparse point.");
  }

  return {
    dataDirectory: canonicalData,
    statePath: win32.join(canonicalData, "control-state.json"),
    installationId: deriveInstallationId(canonicalData),
  };
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}
