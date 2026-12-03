import { buildAdapterEnvConfig, type CreateConfigValues } from "@paperclipai/adapter-utils";

export function buildAtomCodeLocalConfig(v: CreateConfigValues): Record<string, unknown> {
  const ac: Record<string, unknown> = {};
  if (v.cwd) ac.cwd = v.cwd;
  if (v.model) ac.model = v.model;
  const provider = v.adapterSchemaValues?.atomcodeProvider;
  if (typeof provider === "string" && provider.trim()) ac.provider = provider.trim();
  // AtomCode holds its provider credentials in ~/.atomcode/config.toml, so there
  // is no key for Paperclip to carry; model/provider are the only routing values.
  ac.timeoutSec = v.timeoutSec ?? 0;
  ac.graceSec = 20;

  const env = buildAdapterEnvConfig(v.envBindings, v.envVars);
  if (Object.keys(env).length > 0) ac.env = env;
  if (v.command) ac.command = v.command;
  if (v.extraArgs) ac.extraArgs = v.extraArgs;

  return ac;
}
