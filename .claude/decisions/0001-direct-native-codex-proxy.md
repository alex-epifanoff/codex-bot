# ADR 0001: Direct native Codex Telegram proxy

- Status: Accepted
- Date: 2026-08-31

## Context

The owner wants Telegram access to the same Codex projects, chats, and native conversation history already used from the OpenAI VS Code extension. Adding OpenClaw, Hermes, Claude, another agent harness, or a second transcript store would create a competing source of truth and different session semantics.

Compatibility tests against the installed bundled `codex-cli 0.151.0-alpha.7.2` established that exact existing VS Code thread listing, reading, resuming, streaming, interrupting, and writer-lock release work through Codex app-server. They also established that threads created through app-server are not currently indexed into the VS Code recent-chat list.

## Decision

Implement a local single-user Telegram adapter as a direct, short-lived client of the native Codex app-server bundled with the active VS Code extension.

- Enumerate only native threads whose source is VS Code and whose canonical working directory exactly matches a statically allowlisted workspace.
- Resume a selected existing thread by its exact native ID; native Codex remains the sole transcript and history store.
- Keep only control state locally: Telegram update offset, selected workspace/thread binding, and binding revision.
- Start one native app-server connection for an operation or turn, then close it so VS Code can reacquire the session writer lock.
- Treat writer contention as an explicit `Busy in VS Code` handoff condition. Never edit rollout/session files or bypass Codex locking.
- Stage uploads in a proxy-owned directory inside the selected workspace and gate outbound files through explicit snapshot confirmation.
- Do not include an alternate model provider, agent framework, transcript database, webhook listener, or remote execution service.

## Consequences

Telegram can switch among allowlisted workspaces and existing VS Code chats, render previous native conversation pages, continue an exact chat, and transfer policy-approved files without duplicating Codex state.

The machine and local proxy must be online. A thread cannot be written concurrently from VS Code and Telegram. Telegram bot chats are cloud chats rather than end-to-end encrypted channels.

`/new` is a current no-go: new chats must be created in VS Code and then selected from Telegram. This can be revisited only after a future bundled Codex/VS Code version demonstrably indexes app-server-created threads with the same native semantics.
