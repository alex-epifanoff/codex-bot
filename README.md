# Codex Telegram Proxy

A local, single-user Telegram adapter for the native Codex sessions used by the OpenAI VS Code extension.

The bot is deliberately a thin proxy. It starts the Codex binary bundled with the active VS Code extension as a short-lived `app-server` child, starts or resumes a native thread, relays one turn, and exits so VS Code can reacquire the thread's writer lock. It does not add an agent harness, alternate model provider, transcript database, or edit Codex rollout files.

> [!IMPORTANT]
> This is an unofficial, experimental integration and is not affiliated with OpenAI or Telegram. It is compatibility-pinned to the explicitly tested `codex-cli 0.151.0-alpha.7.2` bundle and fails closed on other versions until they are retested.

## What works

- Select any statically allowlisted workspace with `/workspaces`.
- Select an existing VS Code Codex chat with `/sessions` and switch chats later.
- Start a new native VS Code-visible chat with `/new` or `/new <first message>`.
- Read paginated native conversation history with `/history`.
- Continue the selected chat by sending ordinary text.
- Upload a document into the selected workspace's bot-owned `.codex-tg\inbox` and optionally attach it to a turn.
- Request `/download <workspace-relative-path>`, inspect the summary, and explicitly confirm before the bot sends the immutable snapshot.
- Stop a Telegram-started turn and answer bounded one-time Codex approval requests.

Like VS Code, bare `/new` creates a new-chat draft rather than an empty native rollout. The next ordinary text message performs native `thread/start` and the first `turn/start` on one owned connection; `/new <first message>` performs both immediately. The new thread is accepted only when Codex reports the exact allowlisted working directory and VS Code source, and the completed first turn is discoverable through the native session index. An already-open VS Code window may need its next chat-list refresh before the new chat appears.

Only one writer may own a native session. If VS Code currently owns it, the bot reports `Busy in VS Code`; close or switch away from that chat in VS Code and retry. After each Telegram turn, the short-lived native child closes and hands the session back to VS Code.

## Security boundaries

- Exactly one configured numeric Telegram user ID and one private-chat ID are accepted.
- Workspaces are a static local allowlist; the bot cannot browse to arbitrary roots.
- The proxy uses outbound long polling and refuses to start while a Telegram webhook is configured.
- No conversation content is persisted by this project. Codex remains the source of truth.
- The Telegram token is stored with Windows per-user DPAPI, outside the repository. An environment variable is available only for development.
- Upload names, sizes, quotas, path traversal, reparse points, and common Windows-active file extensions are checked before staging.
- Downloads deny known secret paths/files, hard links, reparse escapes, oversized files, and unconfirmed requests.

Telegram bot conversations are cloud chats and are **not end-to-end encrypted**. Telegram can receive prompts, responses, uploaded files, and approved downloads. Keep the bot private and send only material you are willing to place in Telegram's cloud.

## Prerequisites

- Windows and Node.js 24.11 or newer.
- VS Code with the OpenAI Codex extension installed and signed in.
- A Telegram bot created with [@BotFather](https://t.me/BotFather).

This repository does not install a Windows service or scheduled task. The PC must be online, VS Code's Codex installation must remain available, and this process must be running for the Telegram bot to respond.

## One-time setup

1. In BotFather, run `/newbot` and keep the token private. Use `/setjoingroups` to disable adding the bot to groups. Do not configure a webhook.

2. Clone the repository and install the locked dependencies:

   ```powershell
   git clone git@github.com:alex-epifanoff/codex-bot.git
   Set-Location .\codex-bot
   npm ci
   ```

3. Store the token locally with DPAPI:

   ```powershell
   npm run setup:token
   ```

   Enter the token only at the secure prompt. Do not paste it into JSON, source files, shell arguments, issue trackers, or this chat. If it is ever exposed, revoke it in BotFather and store the replacement.

4. With any running proxy instance stopped, start the one-time identity challenge:

   ```powershell
   npm run setup:identity
   ```

   The helper reads the DPAPI-protected token locally and prints a random, one-time `t.me` link. Open that link yourself and press **Start** within two minutes. The helper accepts only the exact nonce from a private chat whose sender ID equals its chat ID, then prints one `ownerUserId=... privateChatId=...` row. It fails closed on ambiguity and never puts the bot token on the command line.

5. Copy the non-secret configuration and edit it:

   ```powershell
   Copy-Item .\config.example.json .\config.local.json
   notepad .\config.local.json
   ```

   Set both numeric IDs from the preceding step. Give every workspace a short unique `id`, a Telegram-facing `label`, and an existing absolute `root`. Roots must be separate normal directories—not drive roots, nested workspaces, junctions, or symlinks. The supplied `codexVersionPattern` pins the exactly tested `codex-cli 0.151.0-alpha.7.2`; change it only after explicitly compatibility-testing another native Codex version.

6. Build and run the non-mutating compatibility check:

   ```powershell
   npm run build
   npm start -- --check
   ```

   The check validates the config, DPAPI token, Telegram identity/webhook state, bundled Codex version, and native session listing for every workspace. It does not change Telegram updates, proxy control state, workspaces, or transcripts; first use may create the private runtime directory and native Codex may update its own logs/cache. The check reports counts only, not local paths, thread IDs, prompts, or transcripts.

7. Start the bot:

   ```powershell
   npm start
   ```

   Keep this terminal/process running. Stop it cleanly with `Ctrl+C` before starting another instance or running `setup:identity`.

Use a different local config path with either command when needed:

```powershell
npm start -- --config .\config.local.json --check
npm start -- --config .\config.local.json
```

If you use a different config filename inside the repository, add that exact file to `.gitignore` before entering owner IDs or workspace paths.

For temporary development only, `CODEX_TG_BOT_TOKEN` overrides the DPAPI file. The bot removes Telegram-related variables from every Codex child environment.

## Telegram commands

- `/workspaces` — choose an allowlisted project.
- `/sessions` — choose an existing native VS Code Codex chat.
- `/new [first message]` — prepare a new native chat, optionally starting its first turn immediately.
- `/history` — show recent native turns; use the inline button for older pages.
- `/where` — show the current workspace/chat binding without exposing local paths.
- `/refresh` — refresh the native session list.
- `/stop` — interrupt the active Telegram-started turn.
- `/unbind` — clear the current workspace/chat selection.
- `/download <relative-path>` — prepare a safe workspace file, then ask for confirmation.
- `/help` — show the command summary.

Sending a document does not overwrite an existing file. Its content is staged as the fixed inert basename `.codex-tg\inbox\<opaque-id>\payload.bin`; the sanitized original filename is retained only as display metadata. The bot rejects common Windows command-shell, PowerShell, Windows Script Host, HTA, shell-scriptlet, and installer/deployment extensions before reading their content. The bot then asks whether to reference that staged path in the selected chat. Finished staged uploads remain ordinary workspace files until you remove them locally.

The extension check is defense-in-depth filename hygiene, not malware scanning or content validation; renamed content can bypass any extension list. Treat uploaded content as untrusted data and do not approve commands, file changes, or additional permissions merely because an attachment requests them.

Add `.codex-tg/` to the `.gitignore` of **every allowlisted project** so staged Telegram uploads cannot be committed accidentally:

```gitignore
.codex-tg/
```

## Development

```powershell
npm run check
npm audit
```

Architecture decisions: [direct native proxy](.claude/decisions/0001-direct-native-codex-proxy.md)
and [native new-chat lifecycle](.claude/decisions/0002-native-new-chat-first-turn.md).

## License

No open-source license has been granted. The package is marked `UNLICENSED`.
