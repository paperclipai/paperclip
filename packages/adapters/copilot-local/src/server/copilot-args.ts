import { asBoolean, asStringArray } from "@paperclipai/adapter-utils/server-utils";
import { resolveCopilotReasoningEffort } from "../index.js";

const OWNED_BOOLEAN_FLAGS = new Set(["--acp", "--continue"]);
const OWNED_VALUE_FLAGS = new Set([
  "--prompt",
  "-p",
  "--interactive",
  "-i",
  "--output-format",
  "--resume",
  "-r",
  "--session-id",
  "--connect",
  "--usage-output-file",
]);

export interface FilteredCopilotExtraArgs {
  args: string[];
  dropped: string[];
}

const ATTACHED_SHORT_FLAG = /^-[a-zA-Z]./;

function flagName(arg: string): string {
  if (ATTACHED_SHORT_FLAG.test(arg)) return arg.slice(0, 2);
  const equals = arg.indexOf("=");
  return equals < 0 ? arg : arg.slice(0, equals);
}

export function filterCopilotExtraArgs(extraArgs: readonly string[]): FilteredCopilotExtraArgs {
  const args: string[] = [];
  const dropped: string[] = [];
  for (let index = 0; index < extraArgs.length; index += 1) {
    const arg = extraArgs[index]!;
    const name = flagName(arg);
    if (OWNED_BOOLEAN_FLAGS.has(name)) {
      dropped.push(name);
      continue;
    }
    if (!OWNED_VALUE_FLAGS.has(name)) {
      args.push(arg);
      continue;
    }
    dropped.push(name);
    const next = extraArgs[index + 1];
    if (name === arg && next !== undefined && !next.startsWith("-")) index += 1;
  }
  return { args, dropped };
}

export function readCopilotExtraArgs(config: Record<string, unknown>): FilteredCopilotExtraArgs {
  const extraArgs = asStringArray(config.extraArgs);
  return filterCopilotExtraArgs(extraArgs.length > 0 ? extraArgs : asStringArray(config.args));
}

export function readCopilotAllowAll(config: Record<string, unknown>): boolean {
  return asBoolean(config.dangerouslySkipPermissions, true);
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.some((arg) => flagName(arg) === flag);
}

export interface BuildCopilotArgsInput {
  model: string;
  effort: string;
  resumeSessionId: string | null;
  usageOutputFile: string | null;
  addDirs: readonly string[];
  extraArgs: readonly string[];
  allowAll: boolean;
}

export function buildCopilotArgs(input: BuildCopilotArgsInput): string[] {
  const args = ["--output-format", "json", "--stream", "off"];
  if (input.allowAll) args.push("--allow-all");
  args.push("--no-ask-user");
  const model = input.model.trim();
  if (model && !hasFlag(input.extraArgs, "--model")) args.push("--model", model);
  const effort = resolveCopilotReasoningEffort(input.effort);
  if (effort && !hasFlag(input.extraArgs, "--reasoning-effort")) args.push("--reasoning-effort", effort);
  if (input.resumeSessionId) args.push("--resume", input.resumeSessionId);
  for (const dir of input.addDirs) args.push("--add-dir", dir);
  if (input.usageOutputFile) args.push("--usage-output-file", input.usageOutputFile);
  args.push(...input.extraArgs);
  return args;
}
