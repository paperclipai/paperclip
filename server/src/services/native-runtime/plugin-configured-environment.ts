import { CONFIGURED_ENVIRONMENT_KEYS, configuredEnvironment } from "../../vendor/paperclip-runner/index.js";

const CODEX_PLUGIN_ROUTING_ENVIRONMENT_KEYS = [
  "PAPERCLIP_AI_PROVIDER_URL",
  "PAPERCLIP_AI_PROVIDER_AUTH",
  "PAPERCLIP_AI_PROVIDER_OPENROUTER",
] as const;

const OPENCODE_PLUGIN_LIMIT_ENVIRONMENT_KEYS = [
  "PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW",
  "PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT",
] as const;

export function pluginTaskConfiguredEnvironment(
  environment: NodeJS.ProcessEnv | undefined,
  harness?: string,
): Record<string, string> {
  const resolved = Object.fromEntries(
    Object.entries(configuredEnvironment(environment)).flatMap(([key, value]) =>
      key !== CONFIGURED_ENVIRONMENT_KEYS && typeof value === "string" ? [[key, value]] : [],
    ),
  );
  if (harness === "codex" && environment?.PAPERCLIP_AI_PROVIDER_URL?.trim()) {
    for (const key of CODEX_PLUGIN_ROUTING_ENVIRONMENT_KEYS) {
      const value = environment[key]?.trim();
      if (value) resolved[key] = value;
    }
  }
  if (harness === "opencode") {
    for (const key of OPENCODE_PLUGIN_LIMIT_ENVIRONMENT_KEYS) {
      const value = environment?.[key]?.trim();
      if (value) resolved[key] = value;
    }
  }
  return resolved;
}
