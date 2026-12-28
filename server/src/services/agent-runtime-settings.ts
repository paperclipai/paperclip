import { isDeepStrictEqual } from "node:util";
import { agentRuntimeSettingsHarness, type UpdateAgent } from "@paperclipai/shared";
import { claudeLocalReasoningEffortsForModel } from "@paperclipai/adapter-claude-local";
import { codexLocalReasoningEffortsForModel } from "@paperclipai/adapter-codex-local";
import { grokLocalReasoningEffortsForModel } from "@paperclipai/adapter-grok-local";
import type { AgentConfigurationRecord } from "../lib/agent-records.js";
import { conflict, unprocessable } from "../errors.js";

const THINKING_EFFORT_KEYS = ["modelReasoningEffort", "reasoningEffort", "effort"] as const;

export function supportedThinkingEffortsForHarnessModel(
  harness: string,
  model: string,
): readonly string[] | null {
  switch (harness) {
    case "codex_local":
      return codexLocalReasoningEffortsForModel(model);
    case "claude_local":
      return claudeLocalReasoningEffortsForModel(model);
    case "grok_local":
      return grokLocalReasoningEffortsForModel(model);
    default:
      return null;
  }
}

/**
 * Strip thinking/reasoning effort fields that are unsupported by the new model
 * when a PATCH changes an agent's model (via either roster runtimeSettings or
 * direct adapterConfig updates).
 */
export function clearUnsupportedThinkingEffortsOnModelChange(
  harness: string,
  existingAdapterConfig: Record<string, unknown>,
  nextAdapterConfig: Record<string, unknown>,
): Record<string, unknown> {
  const prevModel = typeof existingAdapterConfig.model === "string" ? existingAdapterConfig.model.trim() : "";
  const nextModel = typeof nextAdapterConfig.model === "string" ? nextAdapterConfig.model.trim() : "";
  if (!nextModel || nextModel === prevModel) return nextAdapterConfig;

  const supported = supportedThinkingEffortsForHarnessModel(harness, nextModel);
  if (supported === null) return nextAdapterConfig;

  let cleaned: Record<string, unknown> | null = null;
  for (const key of THINKING_EFFORT_KEYS) {
    const raw = nextAdapterConfig[key];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!supported.includes(trimmed)) {
      if (!cleaned) cleaned = { ...nextAdapterConfig };
      delete cleaned[key];
    }
  }
  return cleaned ?? nextAdapterConfig;
}

/** Translate a scoped edit into the existing validated configuration write. */
export function prepareRuntimeSettingsPatch(existing: Pick<AgentConfigurationRecord, "adapterType" | "adapterConfig" | "runtimeConfig" | "status">, input: UpdateAgent): Record<string, unknown> {
  const settings = input.runtimeSettings!;
  if (Object.keys(input).some(key => key !== "runtimeSettings")) {
    throw unprocessable("Runtime settings cannot be combined with other agent changes");
  }
  const harness = agentRuntimeSettingsHarness(existing.adapterType, existing.adapterConfig);
  if (harness !== settings.harness) throw conflict("This agent's harness changed. Refresh the roster and select it again.");
  if (["process", "http"].includes(harness) || ["terminated", "pending_approval"].includes(existing.status)) {
    throw unprocessable("This agent cannot be updated from the roster");
  }
  const model = typeof existing.adapterConfig.model === "string" ? existing.adapterConfig.model.trim() || null : null;
  const binding = existing.runtimeConfig.aiConnection ?? null;
  if (model !== settings.expected.model || !isDeepStrictEqual(binding, settings.expected.aiConnection)) {
    throw conflict("This agent's connection or model changed. Refresh the roster and review the changes again.");
  }
  if (settings.aiConnection?.mode === "router" || (binding && typeof binding === "object" && "mode" in binding && binding.mode === "router")) {
    throw unprocessable("Edit connection pool members on the agent's configuration page");
  }
  return {
    ...(settings.model !== undefined ? { adapterConfig: { model: settings.model } } : {}),
    ...(settings.aiConnection !== undefined ? { runtimeConfig: { ...existing.runtimeConfig, aiConnection: settings.aiConnection } } : {}),
  };
}
