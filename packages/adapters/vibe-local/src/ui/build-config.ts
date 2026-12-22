import { buildAdapterEnvConfig, type CreateConfigValues } from "@paperclipai/adapter-utils";

function parseCommaArgs(value: string): string[] {
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

export function buildVibeLocalConfig(v: CreateConfigValues): Record<string, unknown> {
  const ac: Record<string, unknown> = {};
  if (v.cwd) ac.cwd = v.cwd;
  if (v.instructionsFilePath) ac.instructionsFilePath = v.instructionsFilePath;
  if (v.promptTemplate) ac.promptTemplate = v.promptTemplate;
  if (v.model) ac.model = v.model;
  if (v.thinkingEffort) ac.thinking = v.thinkingEffort;
  const approvalPolicy = v.adapterSchemaValues?.approvalPolicy;
  if (typeof approvalPolicy === "string" && approvalPolicy) ac.approvalPolicy = approvalPolicy;
  const vibeHome = v.adapterSchemaValues?.vibeHome;
  if (typeof vibeHome === "string" && vibeHome.trim()) ac.vibeHome = vibeHome.trim();
  ac.timeoutSec = 0;
  ac.graceSec = 20;
  const env = buildAdapterEnvConfig(v.envBindings, v.envVars);
  if (Object.keys(env).length > 0) ac.env = env;
  if (v.command) ac.command = v.command;
  if (v.extraArgs) ac.extraArgs = parseCommaArgs(v.extraArgs);
  return ac;
}
