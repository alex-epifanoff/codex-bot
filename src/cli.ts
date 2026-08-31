import { resolve } from "node:path";

export interface CliOptions {
  readonly configPath: string;
  readonly checkOnly: boolean;
  readonly showHelp: boolean;
}

export function parseCliArguments(
  arguments_: readonly string[],
  workingDirectory = process.cwd(),
): CliOptions {
  let configPath = resolve(workingDirectory, "config.local.json");
  let checkOnly = false;
  let showHelp = false;

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    switch (argument) {
      case "--config": {
        const value = arguments_[index + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new Error("--config requires a local file path.");
        }
        configPath = resolve(workingDirectory, value);
        index += 1;
        break;
      }
      case "--check":
        checkOnly = true;
        break;
      case "--help":
      case "-h":
        showHelp = true;
        break;
      default:
        throw new Error(`Unknown command-line option: ${argument ?? "<missing>"}`);
    }
  }

  return { configPath, checkOnly, showHelp };
}

export const CLI_HELP = `Codex Telegram Proxy

Usage:
  npm start -- [--config PATH] [--check]

Options:
  --config PATH  Local non-secret configuration (default: config.local.json)
  --check        Validate configuration, token, Telegram polling state, and Codex compatibility, then exit
  --help, -h     Show this help
`;
