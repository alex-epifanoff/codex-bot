import { createHash } from "node:crypto";
import { createServer, type Server } from "node:net";

export class SingleInstanceLockError extends Error {
  readonly lockName: string;

  constructor(lockName: string, message = "Another bot instance already owns the lock") {
    super(message);
    this.name = "SingleInstanceLockError";
    this.lockName = lockName;
  }
}

export interface SingleInstanceLock {
  readonly name: string;
  release(): Promise<void>;
}

function lockNameFor(identity: string): string {
  const suffix = createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 32);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\codex-tg-proxy-${suffix}`;
  }
  // This fallback is useful for development/CI. The production target uses a
  // Windows named pipe, whose kernel lifetime automatically handles crashes.
  return `\0codex-tg-proxy-${suffix}`;
}

export async function acquireSingleInstanceLock(identity: string): Promise<SingleInstanceLock> {
  if (identity.length === 0 || identity.length > 4_096) {
    throw new TypeError("Lock identity must contain between 1 and 4096 characters");
  }
  const name = lockNameFor(identity);
  const server = createServer((socket) => socket.destroy());
  server.on("error", () => undefined);

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off("listening", onListening);
      server.close();
      if (error.code === "EADDRINUSE") {
        reject(new SingleInstanceLockError(name));
      } else {
        reject(error);
      }
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(name);
  });

  let released = false;
  return {
    name,
    async release(): Promise<void> {
      if (released) return;
      released = true;
      await closeServer(server);
    },
  };
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
}
