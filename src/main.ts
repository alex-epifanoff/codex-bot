import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CodexTelegramProxyApp } from "./app.js";
import { CLI_HELP, parseCliArguments } from "./cli.js";
import { loadConfig } from "./config.js";
import {
  createCodexConnectionFactory,
  discoverCodexBinary,
  listVscodeThreads,
} from "./codex/index.js";
import { FileTransferService } from "./files/index.js";
import { prepareLocalRuntimePaths } from "./local-runtime.js";
import { logLifecycleEvent, safeErrorSummary } from "./safe-log.js";
import { loadTelegramToken, withoutBotSecrets } from "./secrets.js";
import { WindowsPathGuard } from "./security/index.js";
import {
  acquireSingleInstanceLock,
  AtomicControlStateStore,
} from "./state/index.js";
import {
  TelegramBotApi,
  TelegramLongPoller,
  type TelegramApiError,
} from "./telegram/index.js";

const FILE_SWEEP_INTERVAL_MS = 60_000;
const HARD_SHUTDOWN_DEADLINE_MS = 45_000;

interface ShutdownApp {
  shutdown(): Promise<void>;
  waitForIdle(): Promise<void>;
}

interface ShutdownFileTransfer {
  discardAllOutbound(): Promise<number>;
}

interface ShutdownLock {
  release(): Promise<void>;
}

export interface ShutdownResources {
  readonly abortController?: AbortController;
  readonly app?: ShutdownApp;
  readonly appShutdownPromise?: Promise<void>;
  readonly fileTransfer?: ShutdownFileTransfer;
  readonly lock?: ShutdownLock;
  readonly hardExitTimer?: ReturnType<typeof setTimeout>;
  readonly sweepTimer?: ReturnType<typeof setInterval>;
  readonly sweepInFlight?: Promise<void>;
  readonly runtimeStarted: boolean;
}

export async function runMain(arguments_: readonly string[] = process.argv.slice(2)): Promise<void> {
  const options = parseCliArguments(arguments_);
  if (options.showHelp) {
    process.stdout.write(CLI_HELP);
    return;
  }

  const config = await loadConfig(options.configPath);
  const runtimePaths = await prepareLocalRuntimePaths();

  let lock: ShutdownLock | undefined;
  let fileTransfer: FileTransferService | undefined;
  let app: CodexTelegramProxyApp | undefined;
  let appShutdownPromise: Promise<void> | undefined;
  let abortController: AbortController | undefined;
  let hardExitTimer: ReturnType<typeof setTimeout> | undefined;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let sweepInFlight: Promise<void> | undefined;
  let runtimeStarted = false;
  let primaryError: unknown;
  let hasPrimaryError = false;
  let signalHandlers: ReadonlyArray<readonly [NodeJS.Signals, () => void]> = [];

  const armHardExitDeadline = (): void => {
    if (lock === undefined || hardExitTimer !== undefined) return;
    hardExitTimer = setTimeout(() => {
      process.stderr.write(
        `${JSON.stringify({ event: "proxy.hard_shutdown", error: "Shutdown deadline exceeded" })}\n`,
      );
      // At this point native/background work may still own handles. Keeping the
      // named-pipe lock until process termination prevents a second writer.
      process.exit(1);
    }, HARD_SHUTDOWN_DEADLINE_MS);
  };

  const startAppShutdown = (): void => {
    if (app === undefined || appShutdownPromise !== undefined) return;
    appShutdownPromise = app.shutdown();
    // Retain the original promise for final cleanup while preventing a signal-
    // initiated rejection from becoming unhandled before the poller unwinds.
    void appShutdownPromise.catch(() => undefined);
  };

  try {
    // Both the state file and private outbox live under this canonical directory,
    // so their lock identity must not vary with owner/configuration fields.
    lock = await acquireSingleInstanceLock(runtimePaths.installationId);

    const stateStore = new AtomicControlStateStore(runtimePaths.statePath);
    await stateStore.load();

    const discovered = await discoverCodexBinary({
      versionPattern: config.codexVersionPattern,
    });
    const connectionFactory = createCodexConnectionFactory({
      binaryPath: discovered.path,
      environment: withoutBotSecrets(),
    });

    const token = await loadTelegramToken();
    const api = new TelegramBotApi({ token });
    const [bot, webhook] = await Promise.all([
      api.getMe(),
      api.getWebhookInfo(),
    ]);
    if (bot.is_bot !== true || !Number.isSafeInteger(bot.id) || bot.id <= 0) {
      throw new Error("Telegram getMe returned an invalid bot identity.");
    }
    if (typeof webhook.url !== "string" || webhook.url.trim().length > 0) {
      throw new Error(
        "Telegram webhook mode is configured. Remove the webhook before using this long-polling proxy.",
      );
    }

    const pathGuard = new WindowsPathGuard(config.workspaces);
    fileTransfer = new FileTransferService({
      workspaces: config.workspaces,
      dataDirectory: runtimePaths.dataDirectory,
      installationId: runtimePaths.installationId,
      maxUploadBytes: config.maxUploadBytes,
      maxDownloadBytes: config.maxDownloadBytes,
      inboxQuotaBytes: config.inboxQuotaBytes,
      pathGuard,
    });

    if (options.checkOnly) {
      for (const workspace of config.workspaces) {
        const threads = await listVscodeThreads(connectionFactory, workspace.canonicalRoot);
        logLifecycleEvent("check.workspace", {
          workspace: workspace.id,
          sessions: threads.length,
        });
      }
      logLifecycleEvent("check.complete", {
        codex_version: discovered.version.raw,
        workspaces: config.workspaces.length,
        telegram: true,
        webhook: false,
      });
    } else {
      const [orphanedOutbox, orphanedInboxes] = await Promise.all([
        fileTransfer.cleanupOrphanedOutbox(),
        fileTransfer.cleanupOrphanedInboxes(),
      ]);
      if (orphanedOutbox > 0 || orphanedInboxes > 0) {
        logLifecycleEvent("files.recovered", {
          outbox_entries: orphanedOutbox,
          partial_uploads: orphanedInboxes,
        });
      }

      app = new CodexTelegramProxyApp({
        config,
        stateStore,
        api,
        connectionFactory,
        fileTransfer,
        pathGuard,
      });
      runtimeStarted = true;
      abortController = new AbortController();

      const requestShutdown = (signal: NodeJS.Signals): void => {
        if (abortController?.signal.aborted === true) return;
        logLifecycleEvent("proxy.signal", { signal });
        abortController?.abort();
        if (sweepTimer !== undefined) clearInterval(sweepTimer);
        armHardExitDeadline();
        // Abort the app lifetime immediately; otherwise a long message/file
        // handler could keep the poller from reaching its finally block.
        startAppShutdown();
      };
      const onSigint = (): void => requestShutdown("SIGINT");
      const onSigterm = (): void => requestShutdown("SIGTERM");
      signalHandlers = [
        ["SIGINT", onSigint],
        ["SIGTERM", onSigterm],
      ];
      for (const [signal, handler] of signalHandlers) process.once(signal, handler);

      const startSweep = (): void => {
        if (sweepInFlight !== undefined || fileTransfer === undefined) return;
        sweepInFlight = fileTransfer
          .sweepExpired()
          .then((removed) => {
            if (removed > 0) logLifecycleEvent("files.expired", { snapshots: removed });
          })
          .catch((error: unknown) => {
            logLifecycleEvent("files.sweep_failed", { error: safeErrorSummary(error) });
          })
          .finally(() => {
            sweepInFlight = undefined;
          });
      };
      sweepTimer = setInterval(startSweep, FILE_SWEEP_INTERVAL_MS);
      sweepTimer.unref();

      const poller = new TelegramLongPoller({
        api,
        getOffset: async () => (await stateStore.load()).updateOffset,
        handleUpdate: (update) => app?.handleUpdate(update),
        onPollError: (error: TelegramApiError) => {
          logLifecycleEvent("telegram.poll_error", {
            kind: error.kind,
            method: error.method,
            status: error.telegramErrorCode ?? error.httpStatus ?? 0,
          });
        },
      });

      logLifecycleEvent("proxy.ready", {
        codex_version: discovered.version.raw,
        workspaces: config.workspaces.length,
      });
      await poller.run(abortController.signal);
    }
  } catch (error) {
    primaryError = error;
    hasPrimaryError = true;
  } finally {
    for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
    abortController?.abort();
    if (sweepTimer !== undefined) clearInterval(sweepTimer);
    armHardExitDeadline();
    startAppShutdown();
    try {
      await shutdownResources({
        ...(abortController === undefined ? {} : { abortController }),
        ...(app === undefined ? {} : { app }),
        ...(appShutdownPromise === undefined ? {} : { appShutdownPromise }),
        ...(fileTransfer === undefined ? {} : { fileTransfer }),
        ...(lock === undefined ? {} : { lock }),
        ...(hardExitTimer === undefined ? {} : { hardExitTimer }),
        ...(sweepTimer === undefined ? {} : { sweepTimer }),
        ...(sweepInFlight === undefined ? {} : { sweepInFlight }),
        runtimeStarted,
      });
    } catch (error) {
      if (!hasPrimaryError) {
        primaryError = error;
        hasPrimaryError = true;
      }
    }
  }

  if (hasPrimaryError) throw primaryError;
}

export async function shutdownResources(resources: ShutdownResources): Promise<void> {
  resources.abortController?.abort();
  if (resources.sweepTimer !== undefined) clearInterval(resources.sweepTimer);

  let firstError: unknown;
  let hasFirstError = false;
  let nativeQuiesced = resources.app === undefined;
  let lockReleased = false;
  const rememberError = (error: unknown): void => {
    if (!hasFirstError) {
      firstError = error;
      hasFirstError = true;
    }
  };

  try {
    try {
      await resources.sweepInFlight;
    } catch (error) {
      rememberError(error);
    }

    if (resources.app !== undefined) {
      try {
        await (resources.appShutdownPromise ?? resources.app.shutdown());
      } catch (error) {
        rememberError(error);
      }
      try {
        // shutdown() is internally bounded. This second wait lets the outer hard
        // deadline detect any native task which did not actually quiesce.
        await resources.app.waitForIdle();
        nativeQuiesced = true;
      } catch (error) {
        rememberError(error);
      }
    }

    if (
      nativeQuiesced &&
      resources.runtimeStarted &&
      resources.fileTransfer !== undefined
    ) {
      try {
        await resources.fileTransfer.discardAllOutbound();
      } catch (error) {
        rememberError(error);
      }
    }

    // A later file-cleanup failure is recoverable on the next startup. Never
    // race file cleanup against native/background work which failed to quiesce.
    if (nativeQuiesced) {
      try {
        await resources.lock?.release();
        lockReleased = true;
      } catch (error) {
        rememberError(error);
      }
    }

    if (lockReleased && resources.runtimeStarted) logLifecycleEvent("proxy.stopped");
    if (hasFirstError) throw firstError;
  } finally {
    // Once native work is proven quiescent and the lock is gone, a file cleanup
    // error can safely surface without forcing a delayed process exit. Otherwise
    // retain the deadline and lock until the OS tears down all handles together.
    if (nativeQuiesced && lockReleased && resources.hardExitTimer !== undefined) {
      clearTimeout(resources.hardExitTimer);
    }
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return resolve(fileURLToPath(import.meta.url)) === resolve(entry);
}

if (isMainModule()) {
  void runMain().catch((error: unknown) => {
    process.stderr.write(
      `${JSON.stringify({ event: "proxy.fatal", error: safeErrorSummary(error) })}\n`,
    );
    process.exitCode = 1;
  });
}
