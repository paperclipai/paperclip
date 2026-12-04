import { buildAdapterEnvConfig, type CreateConfigValues } from "@paperclipai/adapter-utils";

// CreateConfigValues.extraArgs arrives as one comma-separated string from the
// creation form; execute() reads it with asStringArray, which would silently
// drop a string. Split here, as the other local adapters do.
function parseCommaArgs(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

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
  if (v.extraArgs) ac.extraArgs = parseCommaArgs(v.extraArgs);

  return ac;
}
