# ADR 0001: Direct native Codex Telegram proxy

- Status: Accepted
- Date: 2026-08-31

## Context

The owner wants Telegram access to the same Codex projects, chats, and native conversation history already used from the OpenAI VS Code extension. Adding OpenClaw, Hermes, Claude, another agent harness, or a second transcript store would create a competing source of truth and different session semantics.

Compatibility tests against the installed bundled `codex-cli 0.151.0-alpha.7.2` established that exact existing VS Code thread listing, reading, resuming, streaming, interrupting, and writer-lock release work through Codex app-server. The initial test created only empty threads; those are intentionally not indexed or resumable after their creating process exits.

A revised compatibility test on 2026-08-31 reproduced the VS Code lifecycle: `thread/start` with the allowlisted cwd and `threadSource: "user"`, followed immediately by the first `turn/start` on the same connection. After completion, the native thread had `source: "vscode"`, appeared in the state-backed VS Code session list, and was resumable from a fresh app-server process. No client-name impersonation, rollout editing, or secondary transcript store was used.

## Decision

Implement a local single-user Telegram adapter as a direct, short-lived client of the native Codex app-server bundled with the active VS Code extension.

- Enumerate only native threads whose source is VS Code and whose canonical working directory exactly matches a statically allowlisted workspace.
- Resume a selected existing thread by its exact native ID; native Codex remains the sole transcript and history store.
- Treat `/new` as a draft until the first user message, then create the thread and first turn on the same native connection. Validate its exact cwd and VS Code source before binding, and verify native-list visibility after completion.
- Keep only control state locally: Telegram update offset, selected workspace/thread binding, and binding revision.
- Start one native app-server connection for an operation or turn, then close it so VS Code can reacquire the session writer lock.
- Treat writer contention as an explicit `Busy in VS Code` handoff condition. Never edit rollout/session files or bypass Codex locking.
- Stage uploads in a proxy-owned directory inside the selected workspace and gate outbound files through explicit snapshot confirmation.
- Do not include an alternate model provider, agent framework, transcript database, webhook listener, or remote execution service.

## Consequences

Telegram can switch among allowlisted workspaces and native VS Code chats, start a new native chat, render previous native conversation pages, continue an exact chat, and transfer policy-approved files without duplicating Codex state.

The machine and local proxy must be online. A thread cannot be written concurrently from VS Code and Telegram. Telegram bot chats are cloud chats rather than end-to-end encrypted channels.

Bare `/new` does not materialize an empty Codex thread; the next text supplies the first native turn, matching VS Code's lifecycle. If the first-turn setup fails after Codex allocated an ID, the proxy does not retry or synthesize history; a persisted thread can be recovered through `/sessions`.
