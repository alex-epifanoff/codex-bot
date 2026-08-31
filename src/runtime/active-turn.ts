import { randomUUID } from "node:crypto";

export interface ActiveTurnSnapshot {
  readonly leaseId: string;
  readonly threadId: string;
  readonly nativeTurnId?: string;
  readonly startedAt: number;
}

export class TurnAlreadyActiveError extends Error {
  public constructor(public readonly active: ActiveTurnSnapshot) {
    super("Another Telegram turn is already active.");
    this.name = "TurnAlreadyActiveError";
  }
}

export interface ActiveTurnLease {
  readonly id: string;
  setThreadId(threadId: string): void;
  setNativeTurnId(turnId: string): void;
  setInterrupt(handler: () => Promise<void>): void;
  release(): void;
}

interface ActiveTurnState {
  snapshot: ActiveTurnSnapshot;
  interrupt?: () => Promise<void>;
}

export class ActiveTurnRegistry {
  readonly #now: () => number;
  readonly #newId: () => string;
  #active: ActiveTurnState | undefined;

  public constructor(options: {
    readonly now?: () => number;
    readonly newId?: () => string;
  } = {}) {
    this.#now = options.now ?? Date.now;
    this.#newId = options.newId ?? randomUUID;
  }

  public get current(): ActiveTurnSnapshot | undefined {
    return this.#active === undefined ? undefined : { ...this.#active.snapshot };
  }

  public acquire(threadId: string): ActiveTurnLease {
    if (this.#active !== undefined) {
      throw new TurnAlreadyActiveError({ ...this.#active.snapshot });
    }

    const leaseId = this.#newId();
    this.#active = {
      snapshot: {
        leaseId,
        threadId,
        startedAt: this.#now(),
      },
    };

    return {
      id: leaseId,
      setThreadId: (nextThreadId) => {
        const active = this.#requireLease(leaseId);
        active.snapshot = { ...active.snapshot, threadId: nextThreadId };
      },
      setNativeTurnId: (turnId) => {
        const active = this.#requireLease(leaseId);
        active.snapshot = { ...active.snapshot, nativeTurnId: turnId };
      },
      setInterrupt: (handler) => {
        const active = this.#requireLease(leaseId);
        active.interrupt = handler;
      },
      release: () => {
        if (this.#active?.snapshot.leaseId === leaseId) {
          this.#active = undefined;
        }
      },
    };
  }

  public async interrupt(): Promise<boolean> {
    const handler = this.#active?.interrupt;
    if (handler === undefined) {
      return false;
    }
    await handler();
    return true;
  }

  #requireLease(leaseId: string): ActiveTurnState {
    const active = this.#active;
    if (active === undefined || active.snapshot.leaseId !== leaseId) {
      throw new Error("The active-turn lease is no longer valid.");
    }
    return active;
  }
}
