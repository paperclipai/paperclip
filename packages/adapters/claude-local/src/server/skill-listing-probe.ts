import { randomUUID } from "node:crypto";
import { shellQuote } from "@paperclipai/adapter-utils/ssh";
import {
  runAdapterExecutionTargetShellCommand,
  type AdapterExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";
import type { LocalProcessSandboxOptions } from "@paperclipai/adapter-utils/local-process-sandbox";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";

/**
 * Claude Code sends its skill listing after the wake prompt, so every fresh
 * run writes it to the prompt cache again. A probe start reads the exact
 * listing (same skills, order and text the run would see, with the agent's
 * own settings and plugins applied) so the runner can put it in the cached
 * system block and start the real run with descriptions hidden.
 *
 * The probe points Claude Code at an address that refuses connections and
 * turns off retries, so it writes the listing to its session file and exits
 * without a model call. The session file is deleted afterwards, and again by
 * a separate command if the probe times out before its own cleanup ran.
 *
 * The probe starts with no MCP servers (`--strict-mcp-config` and no
 * config) and inside the run's local sandbox, so it reaches nothing the run
 * itself could not.
 */
export const SKILL_LISTING_HIDDEN_ENV = { SLASH_COMMAND_TOOL_CHAR_BUDGET: "1" } as const;

const PROBE_ENV = {
  ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
  CLAUDE_CODE_MAX_RETRIES: "0",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
} as const;

const PROBE_TIMEOUT_SEC = 30;
const CLEANUP_TIMEOUT_SEC = 15;

/** Providers that ignore ANTHROPIC_BASE_URL; a probe there would call the model. */
const PROVIDER_SWITCHES = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

export function canProbeSkillListing(env: Record<string, string | undefined>): boolean {
  return !PROVIDER_SWITCHES.some((key) => {
    const value = env[key]?.trim().toLowerCase();
    return Boolean(value) && value !== "0" && value !== "false";
  });
}

/**
 * The shell's own environment decides the provider: it can inherit a switch
 * from the server process, or from a login profile on the execution target,
 * that the adapter config never names. Stop before Claude starts if one is on.
 */
function providerSwitchGuard(): string[] {
  const values = PROVIDER_SWITCHES.map((key) => `"\${${key}:-}"`).join(" ");
  return [
    `for v in ${values}; do`,
    `  case "$(printf '%s' "$v" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')" in`,
    `    ""|0|false) ;;`,
    `    *) exit 0 ;;`,
    `  esac`,
    `done`,
  ];
}

function sessionFileLoop(sessionId: string, body: string[]): string[] {
  return [
    `dir="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"`,
    `for f in "$dir"/*/${shellQuote(sessionId)}.jsonl; do`,
    `  [ -f "$f" ] || continue`,
    ...body.map((line) => `  ${line}`),
    `done`,
  ];
}

export function buildSkillListingProbeScript(
  command: string,
  args: readonly string[],
  sessionId: string,
  cwd: string,
): string {
  // Set on the command itself: `sh -lc` reads login profiles after the
  // process environment, and a profile could point Claude at a paid endpoint.
  const probeEnv = Object.entries(PROBE_ENV).map(([key, value]) => `${key}=${shellQuote(value)}`);
  const claude = [command, ...args, "--strict-mcp-config", "--session-id", sessionId].map(shellQuote);
  const claudeLine = [...probeEnv, ...claude].join(" ");
  return [
    ...providerSwitchGuard(),
    `cd ${shellQuote(cwd)} || exit 0`,
    `printf x | ${claudeLine} >/dev/null 2>&1`,
    ...sessionFileLoop(sessionId, [
      `grep -m 1 '"type":"skill_listing"' "$f"`,
      `rm -rf "$f" "\${f%.jsonl}"`,
    ]),
    `exit 0`,
  ].join("\n");
}

/** Deletes whatever a stopped probe left behind: its transcript and session folder. */
export function buildSkillListingProbeCleanupScript(sessionId: string): string {
  return [...sessionFileLoop(sessionId, [`rm -rf "$f" "\${f%.jsonl}"`]), `exit 0`].join("\n");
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

/**
 * The run was stopped while the probe ran: Stop kills whatever process the
 * run has registered, and during the probe that is the probe. The caller must
 * not start Claude; `proc` is the stopped probe's result.
 */
export class SkillListingProbeStopped extends Error {
  constructor(readonly proc: RunProcessResult) {
    super("Run stopped during the skill listing probe");
    this.name = "SkillListingProbeStopped";
  }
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
  /** The run's local sandbox; the probe runs inside it too. */
  localProcessSandbox?: LocalProcessSandboxOptions | null;
  timeoutSec?: number;
}): Promise<string | null> {
  if (!canProbeSkillListing(input.env)) return null;
  const sessionId = randomUUID();
  const script = buildSkillListingProbeScript(input.command, input.args, sessionId, input.executionCwd);
  const shellOptions = {
    cwd: input.cwd,
    env: input.env,
    // The sandbox exposes the files of the program it starts, here `sh`;
    // Claude is started by the script, so it is named as a companion.
    localProcessSandbox: input.localProcessSandbox
      ? {
          ...input.localProcessSandbox,
          companionCommands: [...(input.localProcessSandbox.companionCommands ?? []), input.command],
        }
      : null,
  };
  // A probe stopped by its timeout, an error or the user never reached its own rm.
  const cleanUp = () =>
    runAdapterExecutionTargetShellCommand(
      input.runId,
      input.target,
      buildSkillListingProbeCleanupScript(sessionId),
      { ...shellOptions, timeoutSec: CLEANUP_TIMEOUT_SEC },
    ).catch(() => undefined);
  let result: RunProcessResult;
  try {
    result = await runAdapterExecutionTargetShellCommand(input.runId, input.target, script, {
      ...shellOptions,
      timeoutSec: input.timeoutSec ?? PROBE_TIMEOUT_SEC,
    });
  } catch {
    await cleanUp();
    return null;
  }
  if (result.timedOut) {
    await cleanUp();
    return null;
  }
  // The script always exits on its own; a signal means the run was stopped.
  if (result.signal) {
    await cleanUp();
    throw new SkillListingProbeStopped(result);
  }
  return parseSkillListingProbeOutput(result.stdout);
}
