# Security Policy

## Reporting a vulnerability

Do not post bot tokens, owner IDs, local paths, prompts, transcripts, or exploit details in a public issue.

Use GitHub private vulnerability reporting when it is available for this repository. Otherwise, contact the repository owner through their GitHub profile before sharing sensitive details.

## Exposed credentials

If a Telegram bot token is exposed, revoke it immediately with BotFather, issue a replacement, and rerun `npm run setup:token`. Removing a token from the latest commit is not sufficient if it ever entered Git history.

Local configuration, dotenv files, DPAPI exports, runtime state, logs, staged uploads, dependencies, and build output are excluded from version control by default. Review the exact staged tree before every release.
