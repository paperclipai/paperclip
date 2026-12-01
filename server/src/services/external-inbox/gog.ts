import { execFile } from "node:child_process";
import path from "node:path";

/**
 * Runs the gog CLI (Google Workspace) as the board user's own signed-in
 * account. Arguments go straight to execFile, never through a shell, so text
 * from a mail or a reply body cannot become a command.
 */
export interface GogRunner {
  (args: readonly string[], options: { account: string; timeoutMs?: number }): Promise<string>;
}

const DEFAULT_TIMEOUT_MS = 30_000;

function gogBinary() {
  return process.env.PAPERCLIP_GOG_BIN?.trim() || "gog";
}

function gogEnv() {
  const extra = ["/opt/homebrew/bin", "/usr/local/bin"];
  const current = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  return { ...process.env, PATH: [...current, ...extra.filter(dir => !current.includes(dir))].join(path.delimiter) };
}

export class GogError extends Error {
  constructor(message: string, readonly stderr: string) {
    super(message);
    this.name = "GogError";
  }
}

export const runGog: GogRunner = (args, options) => new Promise((resolve, reject) => {
  const fullArgs = [...args, `--account=${options.account}`, "--no-input", "--color=never"];
  execFile(gogBinary(), fullArgs, {
    env: gogEnv(),
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  }, (error, stdout, stderr) => {
    if (error) {
      const detail = String(stderr || error.message).trim().split("\n").slice(-3).join(" ");
      reject(new GogError(`gog ${args.slice(0, 2).join(" ")} failed: ${detail}`, String(stderr ?? "")));
      return;
    }
    resolve(String(stdout));
  });
});

/** Parses gog's JSON output, tolerating a leading log line. */
export function parseGogJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.search(/[[{]/);
    if (start < 0) throw new Error("gog returned no JSON");
    return JSON.parse(trimmed.slice(start));
  }
}
