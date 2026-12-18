import { randomUUID } from "node:crypto";
import { shellQuote } from "@paperclipai/adapter-utils/ssh";
import {
  runAdapterExecutionTargetShellCommand,
  type AdapterExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";

/**
 * Claude Code sends its skill listing after the wake prompt, so every fresh
 * run writes it to the prompt cache again. A probe start reads the exact
 * listing (same skills, order and text the run would see, with the agent's
 * own settings and plugins applied) so the runner can put it in the cached
 * system block and start the real run with descriptions hidden.
 *
 * The probe points Claude Code at an address that refuses connections and
 * turns off retries, so it writes the listing to its session file and exits
 * without a model call. The session file is deleted afterwards.
 */
export const SKILL_LISTING_HIDDEN_ENV = { SLASH_COMMAND_TOOL_CHAR_BUDGET: "1" } as const;

const PROBE_ENV = {
  ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
  CLAUDE_CODE_MAX_RETRIES: "0",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
} as const;

const PROBE_TIMEOUT_SEC = 30;

/** Providers that ignore ANTHROPIC_BASE_URL; a probe there would call the model. */
const PROVIDER_SWITCHES = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

export function canProbeSkillListing(env: Record<string, string | undefined>): boolean {
  return !PROVIDER_SWITCHES.some((key) => {
    const value = env[key]?.trim().toLowerCase();
    return Boolean(value) && value !== "0" && value !== "false";
  });
}

export function buildSkillListingProbeScript(
  command: string,
  args: readonly string[],
  sessionId: string,
  cwd: string,
): string {
  const claude = [command, ...args, "--session-id", sessionId].map(shellQuote).join(" ");
  const sid = shellQuote(sessionId);
  return [
    `cd ${shellQuote(cwd)} || exit 0`,
    `printf x | ${claude} >/dev/null 2>&1`,
    `dir="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"`,
    `for f in "$dir"/*/${sid}.jsonl; do`,
    `  [ -f "$f" ] || continue`,
    `  grep -m 1 '"type":"skill_listing"' "$f"`,
    `  rm -rf "$f" "\${f%.jsonl}"`,
    `done`,
    `exit 0`,
  ].join("\n");
}

/** Returns the listing text Claude Code would send, or null when the output has none. */
export function parseSkillListingProbeOutput(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.includes('"skill_listing"')) continue;
    try {
      const attachment = (JSON.parse(line) as { attachment?: { type?: unknown; content?: unknown } }).attachment;
      if (attachment?.type !== "skill_listing" || typeof attachment.content !== "string") continue;
      const content = attachment.content.trim();
      if (content) return content;
    } catch {
      continue;
    }
  }
  return null;
}

/** Byte-stable for the same listing: no times, IDs or counts. */
export function renderSkillListingSection(listing: string): string {
  return [
    "## Skills you can invoke",
    "",
    "The Skill tool lists these skills by name only. Each line gives the skill's",
    "name and when to use it; invoke it with the Skill tool by that name.",
    "",
    listing,
  ].join("\n");
}

export async function probeClaudeSkillListing(input: {
  runId: string;
  target: AdapterExecutionTarget | null | undefined;
  command: string;
  args: readonly string[];
  /** Where the runner starts the process (local cwd). */
  cwd: string;
  /** Where Claude runs on the target; the probe changes into it first. */
  executionCwd: string;
  env: Record<string, string>;
}): Promise<string | null> {
  if (!canProbeSkillListing(input.env)) return null;
  const script = buildSkillListingProbeScript(input.command, input.args, randomUUID(), input.executionCwd);
  try {
    const result = await runAdapterExecutionTargetShellCommand(input.runId, input.target, script, {
      cwd: input.cwd,
      env: { ...input.env, ...PROBE_ENV },
      timeoutSec: PROBE_TIMEOUT_SEC,
    });
    if (result.timedOut) return null;
    return parseSkillListingProbeOutput(result.stdout);
  } catch {
    return null;
  }
}
