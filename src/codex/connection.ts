import { spawn } from "node:child_process";
import path from "node:path";

import { sanitizeCodexChildEnvironment } from "./environment.js";
import { CodexDiscoveryError, CodexProcessError } from "./errors.js";
import {
  NdjsonRpcClient,
  type CodexClientInfo,
  type CodexRpcConnection,
  type NdjsonRpcClientOptions,
} from "./rpc.js";

export interface CodexConnectionOpenOptions {
  readonly signal?: AbortSignal;
}

export type CodexConnectionFactory = (
  cwd: string,
  options?: CodexConnectionOpenOptions,
) => Promise<CodexRpcConnection>;

export interface OpenCodexAppServerOptions {
  readonly binaryPath: string;
  readonly cwd: string;
  readonly clientInfo?: CodexClientInfo;
  readonly environment?: NodeJS.ProcessEnv;
  readonly secretEnvironmentKeys?: readonly string[];
  readonly rpc?: NdjsonRpcClientOptions;
  readonly signal?: AbortSignal;
}

export interface CodexConnectionFactoryOptions {
  readonly binaryPath: string;
  readonly clientInfo?: CodexClientInfo;
  readonly environment?: NodeJS.ProcessEnv;
  readonly secretEnvironmentKeys?: readonly string[];
  readonly rpc?: NdjsonRpcClientOptions;
}

export const defaultCodexClientInfo: CodexClientInfo = Object.freeze({
  name: "codex-telegram-proxy",
  title: "Codex Telegram Proxy",
  version: "0.1.0",
});

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export async function openCodexAppServer(
  options: OpenCodexAppServerOptions,
): Promise<CodexRpcConnection> {
  if (!path.isAbsolute(options.binaryPath)) {
    throw new CodexDiscoveryError("Codex binary path must be absolute");
  }
  if (!path.isAbsolute(options.cwd)) {
    throw new CodexDiscoveryError("Codex app-server cwd must be absolute");
  }
  if (isAborted(options.signal)) {
    throw new CodexProcessError("Codex app-server startup was cancelled by the local proxy");
  }

  const environment = sanitizeCodexChildEnvironment(
    options.environment ?? process.env,
    options.secretEnvironmentKeys === undefined
      ? {}
      : { extraSecretKeys: options.secretEnvironmentKeys },
  );
  const child = spawn(options.binaryPath, ["app-server", "--stdio"], {
    cwd: options.cwd,
    env: environment,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const connection = new NdjsonRpcClient(child, options.rpc);
  let closePromise: Promise<void> | undefined;
  const closeConnection = (): Promise<void> => {
    closePromise ??= connection.close();
    return closePromise;
  };
  let rejectAbort: ((error: Error) => void) | undefined;
  const aborted =
    options.signal === undefined
      ? undefined
      : new Promise<never>((_resolve, reject) => {
          rejectAbort = reject;
        });
  const abortConnection = (): void => {
    void closeConnection().catch(() => undefined);
    rejectAbort?.(
      new CodexProcessError("Codex app-server startup was cancelled by the local proxy"),
    );
  };
  options.signal?.addEventListener("abort", abortConnection, { once: true });
  try {
    if (isAborted(options.signal)) abortConnection();
    const initialization = connection.initialize(options.clientInfo ?? defaultCodexClientInfo);
    if (aborted === undefined) {
      await initialization;
    } else {
      await Promise.race([initialization, aborted]);
    }
    if (isAborted(options.signal)) {
      throw new CodexProcessError("Codex app-server startup was cancelled by the local proxy");
    }
    return connection;
  } catch (error) {
    try {
      await closeConnection();
    } catch {
      // Preserve the initialization error; close is best effort here.
    }
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", abortConnection);
  }
}

export function createCodexConnectionFactory(
  options: CodexConnectionFactoryOptions,
): CodexConnectionFactory {
  return (cwd, openOptions = {}) =>
    openCodexAppServer({
      binaryPath: options.binaryPath,
      cwd,
      ...(options.clientInfo === undefined ? {} : { clientInfo: options.clientInfo }),
      ...(options.environment === undefined ? {} : { environment: options.environment }),
      ...(options.secretEnvironmentKeys === undefined
        ? {}
        : { secretEnvironmentKeys: options.secretEnvironmentKeys }),
      ...(options.rpc === undefined ? {} : { rpc: options.rpc }),
      ...(openOptions.signal === undefined ? {} : { signal: openOptions.signal }),
    });
}
