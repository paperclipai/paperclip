import fs from "node:fs/promises";
import path from "node:path";
import { asString, asStringArray, resolvePaperclipInstanceRootForAdapter } from "@paperclipai/adapter-utils/server-utils";

export const VIBE_CLI_PATH_ENV_VAR = "PAPERCLIP_VIBE_CLI_PATH";
export const MINIMUM_VIBE_VERSION = "3.2.7";

export const VIBE_THINKING_LEVELS = ["off", "low", "medium", "high", "xhigh", "max"] as const;
export type VibeThinkingLevel = (typeof VIBE_THINKING_LEVELS)[number];

export const VIBE_APPROVAL_POLICIES = ["ask", "accept-edits", "smart-approve", "auto-approve"] as const;
export type VibeApprovalPolicy = (typeof VIBE_APPROVAL_POLICIES)[number];

export const DEFAULT_VIBE_APPROVAL_POLICY: VibeApprovalPolicy = "accept-edits";

export function resolveVibeThinking(config: Record<string, unknown>): VibeThinkingLevel | null {
  const configured = asString(config.thinking, "").trim().toLowerCase();
  if (!configured) return null;
  return (VIBE_THINKING_LEVELS as readonly string[]).includes(configured)
    ? (configured as VibeThinkingLevel)
    : null;
}

export function resolveVibeApprovalPolicy(config: Record<string, unknown>): VibeApprovalPolicy {
  const configured = asString(config.approvalPolicy, "").trim().toLowerCase();
  return (VIBE_APPROVAL_POLICIES as readonly string[]).includes(configured)
    ? (configured as VibeApprovalPolicy)
    : DEFAULT_VIBE_APPROVAL_POLICY;
}

export function resolveVibeModel(config: Record<string, unknown>): string | null {
  const model = asString(config.model, "").trim();
  return model.length > 0 ? model : null;
}

export function resolveVibeCommand(config: Record<string, unknown>): string {
  const fromConfig = asString(config.command, "").trim();
  if (fromConfig) return fromConfig;
  const fromEnv = asString(process.env[VIBE_CLI_PATH_ENV_VAR], "").trim();
  if (fromEnv) return fromEnv;
  return "vibe";
}

export function resolveDefaultVibeHome(companyId: string, agentId: string): string {
  const instanceRoot = resolvePaperclipInstanceRootForAdapter();
  return path.join(instanceRoot, "companies", companyId, "vibe", "agents", agentId, "home");
}

export function resolveVibeHome(
  config: Record<string, unknown>,
  companyId: string,
  agentId: string,
): string {
  const configured = asString(config.vibeHome, "").trim();
  return path.resolve(configured || resolveDefaultVibeHome(companyId, agentId));
}

export function resolveVibeAgentsHome(vibeHome: string): string {
  return path.join(vibeHome, "agents-home");
}

export function applyVibeIsolationEnv(env: NodeJS.ProcessEnv, vibeHome: string): void {
  env.VIBE_HOME = vibeHome;
  env.AGENTS_HOME = resolveVibeAgentsHome(vibeHome);
  env.VIBE_TEST_DISABLE_KEYRING = "1";
  env.VIBE_ENABLE_SUBAGENTS = "false";
  env.VIBE_EXPERIMENTAL_SHARED_APP_SERVER = "0";
  env.VIBE_APP_SERVER_CMD = "";
  env.VIBE_APP_SERVER_BIN = "";
  env.VIBE_APP_SERVER_CWD = "";
  env.VIBE_APP_SERVER_BUILD = "";
  env.VIBE_SHARED_APP_SERVER_FROM_SOURCE = "";
  env.VIBE_REPLAY_BIN = "";
  env.VIBE_REPLAY_FIXTURE = "";
}

export async function ensureVibeHomeDir(vibeHome: string): Promise<void> {
  for (const directory of [vibeHome, resolveVibeAgentsHome(vibeHome)]) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await fs.chmod(directory, 0o700);
    } catch {
    }
  }
}

const ADAPTER_OWNED_ARGS = new Set([
  "-p",
  "--prompt",
  "--prompt-file",
  "--output",
  "--output-dir",
  "--workdir",
  "--approval-policy",
  "--auto-approve",
  "--yolo",
  "--smart-approve",
  "--trust",
  "--model",
  "--thinking",
  "--resume",
  "--session-id",
  "--",
]);

export function resolveVibeExtraArgs(config: Record<string, unknown>): string[] {
  const fromExtraArgs = asStringArray(config.extraArgs);
  const args = fromExtraArgs.length > 0 ? fromExtraArgs : asStringArray(config.args);
  const protectedArg = args.find((arg) => {
    const flag = arg.split("=", 1)[0];
    return ADAPTER_OWNED_ARGS.has(flag);
  });
  if (protectedArg) {
    throw new Error(`Vibe extraArgs cannot override adapter-owned argument ${protectedArg}`);
  }
  return args;
}

export interface VibeCliArgsInput {
  promptFilePath: string;
  cwd: string;
  outputDir: string;
  model: string | null;
  thinking: VibeThinkingLevel | null;
  approvalPolicy: VibeApprovalPolicy;
  resumeSessionId: string | null;
  sessionId: string | null;
  extraArgs: string[];
}

export function buildVibeCliArgs(input: VibeCliArgsInput): string[] {
  const args = [
    "-p",
    "--prompt-file",
    input.promptFilePath,
    "--output",
    "streaming",
    "--approval-policy",
    input.approvalPolicy,
    "--trust",
    "--workdir",
    input.cwd,
    "--output-dir",
    input.outputDir,
  ];
  if (!input.resumeSessionId && input.model) {
    args.push("--model", input.model);
  }
  if (!input.resumeSessionId && input.thinking) {
    args.push("--thinking", input.thinking);
  }
  if (input.resumeSessionId) {
    args.push("--resume", input.resumeSessionId);
  } else if (input.sessionId) {
    args.push("--session-id", input.sessionId);
  }
  if (input.extraArgs.length > 0) args.push(...input.extraArgs);
  return args;
}
