import { ENVIRONMENT_TASK_PROVIDER_CREDENTIAL_KEY_SETS } from "@paperclipai/plugin-sdk";
import { CONFIGURED_ENVIRONMENT_KEYS, configuredEnvironment } from "../../vendor/paperclip-runner/index.js";

const CODEX_PLUGIN_ROUTING_ENVIRONMENT_KEYS = [
  "PAPERCLIP_AI_PROVIDER_URL",
  "PAPERCLIP_AI_PROVIDER_AUTH",
  "PAPERCLIP_AI_PROVIDER_OPENROUTER",
] as const;

const OPENCODE_PLUGIN_MODEL_ENVIRONMENT_KEYS = [
  "PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW",
  "PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT",
  "PAPERCLIP_AI_PROVIDER_MODEL_CAPABILITIES",
] as const;

const PI_PLUGIN_CREDENTIAL_KEYS: ReadonlySet<string> = new Set(
  ENVIRONMENT_TASK_PROVIDER_CREDENTIAL_KEY_SETS.pi.flat(),
);

export function pluginTaskConfiguredEnvironment(
  environment: NodeJS.ProcessEnv | undefined,
  harness?: string,
): Record<string, string> {
  const resolved = Object.fromEntries(
    Object.entries(configuredEnvironment(environment)).flatMap(([key, value]) =>
      key !== CONFIGURED_ENVIRONMENT_KEYS
      && typeof value === "string"
      && !(harness === "pi" && PI_PLUGIN_CREDENTIAL_KEYS.has(key))
        ? [[key, value]]
        : [],
    ),
  );
  if (harness === "codex" && environment?.PAPERCLIP_AI_PROVIDER_URL?.trim()) {
    for (const key of CODEX_PLUGIN_ROUTING_ENVIRONMENT_KEYS) {
      const value = environment[key]?.trim();
      if (value) resolved[key] = value;
    }
  }
  if (harness === "opencode") {
    for (const key of OPENCODE_PLUGIN_MODEL_ENVIRONMENT_KEYS) {
      const value = environment?.[key]?.trim();
      if (value) resolved[key] = value;
    }
  }
  return resolved;
}
