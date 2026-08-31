# ADR 0002: Create native chats with their first turn

- Status: Accepted
- Date: 2026-08-31
- Amends: ADR 0001

## Context

ADR 0001 excluded `/new` after a compatibility probe created empty app-server
threads that did not appear in the VS Code session index. Inspection of the pinned
VS Code extension showed that its New Chat action also creates no empty native
thread. The extension waits for the first user message, then sends `thread/start`
and the first `turn/start` on the same app-server connection.

A revised probe against bundled `codex-cli 0.151.0-alpha.7.2` reproduced that
lifecycle with the proxy's honest client identity. After the first turn completed,
the thread reported `source: "vscode"`, matched the exact canonical workspace cwd,
appeared in the native state-backed session list, and resumed from a fresh process.

## Decision

- Bare `/new` clears the selected thread while retaining the selected allowlisted
  workspace. It creates no rollout or transcript entry.
- The next ordinary text, or the argument to `/new <first message>`, starts a
  durable thread with `threadSource: "user"` and immediately starts its first turn
  on the same owned connection.
- The proxy validates the returned native UUID, `source: "vscode"`, and exact
  canonical cwd before binding the thread.
- The first-turn completion verifies that the same ID is discoverable through the
  existing strict VS Code session-list filter before reporting success.
- The proxy never retries creation after an ambiguous failure, impersonates the VS
  Code client, edits rollout files, or stores conversation content.

## Consequences

Telegram can start a native chat that VS Code can list and resume without adding a
second agent harness or transcript store. A failure after native allocation can
leave a recoverable native chat; `/sessions` is the recovery path because automatic
retry could duplicate the first user turn. An already-open VS Code window may need
its next session-list refresh before showing a chat created by the proxy process.
