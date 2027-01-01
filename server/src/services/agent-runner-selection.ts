import { managedSandboxRequired } from "./managed-sandbox-host-floor.js";
import { assertProviderApiPlacementPolicy, managedCursorApiDefaultEnabled, resolveProviderApiPlacement } from "./native-runtime/provider-api-placement.js";
import type { Db } from "@paperclipai/db";
import { agentHarnessName, agentHarnessType, isAwsAgentCoreRuntimeAgentConfig, paperclipRunnerProfileForHarness, isEnvironmentDriverSupportedForAdapter, paperclipRunnerSupportsPlatform, type AgentRunnerChoice, type AgentRunnerAvailability } from "@paperclipai/shared";
import { normalizeLegacyRunnerProvider, PAPERCLIP_RUNNER_DEFAULT_MODELS } from "@paperclipai/adapter-utils";
import { resolveClaudeModel } from "@paperclipai/adapter-claude-local";
import { DEFAULT_GROK_LOCAL_MODEL } from "@paperclipai/adapter-grok-local";
import { findActiveServerAdapter, hasActiveAdapterOverride, waitForExternalAdapters } from "../adapters/registry.js";
import { getDisabledAdapterTypes } from "./adapter-plugin-store.js";
import { adapterSettingsService, effectiveDisabledAdapterTypes } from "./adapter-settings.js";
import { listServerAdapters } from "../adapters/registry.js";
import { isCloudManagedInstance } from "./cloud-instance.js";
import { claudeRunnerUnsupportedSettings, PaperclipRunnerProviderProfileError, resolvePaperclipRunnerNativeProviderInput } from "./native-runtime/provider-profile.js";
import { forbidden, unprocessable } from "../errors.js";
import { runSshCommand } from "@paperclipai/adapter-utils/ssh";
import { parseEnvironmentDriverConfig, resolveEnvironmentDriverConfigForRuntime, resolveSandboxProviderSecretRefPaths } from "./environment-config.js";
import { ensureLocalAgentRunnerTarget, localAgentRunnerTarget } from "../lib/agent-runner-platform.js";
import { normalizeClaudeRunnerOptions, type AgentConfigurationWarning } from "@paperclipai/shared";
import { usesManagedCloudSandboxImage } from "./sandbox-snapshot-qualification.js";
import { environmentCustomImageTemplateMatchesBaseConfig } from "./environment-custom-image-runtime.js";
import type { ExecutionPolicy } from "./execution-allowlist.js";
import { declaredPluginRunnerTaskDriver, pluginEnvironmentRunnerTaskDriver, type PluginRunnerTaskWorkers } from "./plugin-runner-ai-connection.js";
import { getManagedInstanceConfig, type ManagedPluginEnvironmentSpec } from "./managed-config.js";
import { listManagedPluginEnvironmentRunnerCandidates, managedPluginEnvironmentMarker } from "./managed-plugin-environments.js";

export type RunnerTarget = {
  driver: string; platform?: string; architecture?: string; libc?: "glibc" | "musl" | "unknown"; glibcVersion?: string;
  /** A plugin environment whose driver declares Runner task execution. It runs agents only through Paperclip Runner. */
  runnerTasks?: boolean;
  managedCloudImage?: boolean;
  warmTaskVersion?: 1;
  supportedAdapters?: string[];
  /** Harnesses the environment's driver declares it keeps warm. */
  warmAdapters?: string[];
  executionMode?: ExecutionPolicy["executionMode"];
};
export const AGENT_RUNNER_SSH_PLATFORM_COMMAND = "uname -s; uname -m; if paperclip_glibc_version=$(getconf GNU_LIBC_VERSION 2>/dev/null) && [ -n \"$paperclip_glibc_version\" ]; then printf 'glibc\\n%s\\n' \"$paperclip_glibc_version\"; else case \"$(ldd --version 2>&1)\" in *musl*) printf 'musl\\n' ;; *) printf 'unknown\\n' ;; esac; fi";
export interface AgentRunnerSelection {
  adapterType?: string | null;
  disabledTypes?: string[];
  adapterConfig?: Record<string, unknown>;
  runner?: AgentRunnerChoice;
  target?: RunnerTarget;
  /** Server-owned inactive setup drafts may precede model selection. Never use for a hire or run. */
  setupOnly?: boolean;
  onConfigurationWarnings?: (warnings: AgentConfigurationWarning[]) => void;
}

function localDisabledTypes(): string[] {
  if (isCloudManagedInstance()) throw new Error("Managed runner selection requires a fresh adapter settings snapshot");
  return effectiveDisabledAdapterTypes(getDisabledAdapterTypes(), () => listServerAdapters().map((adapter) => adapter.type));
}

function runnerAdaptersAvailable(harness: string, driver: string, disabledTypes: string[]): boolean {
  const disabled = new Set(disabledTypes);
  return !!paperclipRunnerProfileForHarness(harness)
    && !disabled.has(harness) && !disabled.has("paperclip_runner")
    && !!findActiveServerAdapter(harness) && !!findActiveServerAdapter("paperclip_runner")
    && !hasActiveAdapterOverride(harness) && !hasActiveAdapterOverride("paperclip_runner")
    && isEnvironmentDriverSupportedForAdapter("paperclip_runner", driver);
}

export function agentRunnerAvailability(harness: string, target: RunnerTarget = localAgentRunnerTarget(), disabledTypes: string[] = localDisabledTypes()): AgentRunnerAvailability {
  if (harness === "cursor_cloud") {
    if (target.executionMode === "kubernetes") return { supportedRunners: [], defaultRunner: "legacy" };
    const controller = localAgentRunnerTarget();
    const supported = runnerAdaptersAvailable(harness, "local", disabledTypes)
      && paperclipRunnerSupportsPlatform(harness, controller.platform, controller.architecture, controller.libc, controller.glibcVersion);
    const legacy = isEnvironmentDriverSupportedForAdapter(harness, target.driver);
    return { supportedRunners: [...(supported ? ["paperclip" as const] : []), ...(legacy ? ["legacy" as const] : [])],
      defaultRunner: legacy || !supported ? "legacy" : "paperclip" };
  }
  if (target.driver === "unavailable") return { supportedRunners: [], defaultRunner: "legacy" };
  if (target.runnerTasks && target.supportedAdapters && (harness === "paperclip_runner"
    ? target.supportedAdapters.length === 0 : !target.supportedAdapters.includes(harness))) {
    return { supportedRunners: [], defaultRunner: "legacy" };
  }
  if (target.runnerTasks || target.managedCloudImage) {
    return runnerAdaptersAvailable(harness, target.driver, disabledTypes)
      ? { supportedRunners: target.runnerTasks ? ["paperclip"] : ["paperclip", "legacy"], defaultRunner: "paperclip" }
      : { supportedRunners: ["legacy"], defaultRunner: "legacy" };
  }
  const supported = runnerAdaptersAvailable(harness, target.driver, disabledTypes)
    && (target.driver !== "sandbox" || Boolean(target.platform && target.architecture
      && (target.platform !== "linux" || (target.libc === "glibc" && target.glibcVersion))))
    && (["claude_local", "grok_local"].includes(harness)
      ? !!target.platform && paperclipRunnerSupportsPlatform(harness, target.platform, target.architecture ?? "", target.libc, target.glibcVersion)
      : !target.platform || paperclipRunnerSupportsPlatform(harness, target.platform, target.architecture ?? "", target.libc, target.glibcVersion));
  const automatic = supported && !(harness === "claude_local" && target.driver === "ssh" && target.platform === "darwin");
  return { supportedRunners: supported ? ["paperclip", "legacy"] : ["legacy"], defaultRunner: automatic ? "paperclip" : "legacy" };
}

function incompatible(fields: string[]): never {
  throw unprocessable(`Paperclip Runner cannot honor these settings: ${fields.join(", ")}. Remove them before retrying.`, { code: "agent_runner_config_incompatible", fields });
}

function resolveGrokRunnerConfig(config: Record<string, unknown>): Record<string, unknown> {
  const unsupported = ["extraArgs", "args", "permissionMode", "maxTurns"]
    .filter(key => config[key] !== undefined && config[key] !== "" && config[key] !== 0 && !(Array.isArray(config[key]) && config[key].length === 0));
  if (config.command && config.command !== "grok") unsupported.push("command");
  if (config.alwaysApprove !== undefined && config.alwaysApprove !== true) unsupported.push("alwaysApprove");
  if (config.disableWebSearch !== undefined && typeof config.disableWebSearch !== "boolean") unsupported.push("disableWebSearch");
  if (config.model !== undefined && typeof config.model !== "string") unsupported.push("model");
  if (unsupported.length) incompatible(unsupported);
  const translated = { ...config };
  const effort = config.reasoningEffort ?? config.modelReasoningEffort ?? config.effort;
  for (const key of ["command", "extraArgs", "args", "alwaysApprove", "maxTurns", "permissionMode", "reasoningEffort", "modelReasoningEffort", "effort"]) delete translated[key];
  return { ...translated, provider: "acpx", acpxAgent: "grok", disableWebSearch: config.disableWebSearch ?? true,
    model: typeof config.model === "string" && config.model.trim() && config.model.trim() !== DEFAULT_GROK_LOCAL_MODEL ? config.model.trim() : "grok-4.7",
    ...(effort === undefined || effort === "" ? {} : { reasoningEffort: effort }),
    acpxPermissionMode: config.acpxPermissionMode ?? "approve-all", lifecycleMode: config.lifecycleMode ?? "per_turn" };
}

function resolvePiRunnerConfig(config: Record<string, unknown>): Record<string, unknown> {
  const unsupported = ["extraArgs", "args", "modelReasoningEffort", "reasoningEffort", "effort"]
    .filter(key => config[key] !== undefined && config[key] !== "" && !(Array.isArray(config[key]) && config[key].length === 0));
  if (config.command && config.command !== "pi") unsupported.push("command");
  if (config.model !== undefined && typeof config.model !== "string") unsupported.push("model");
  if (config.stdoutLogMode !== undefined && config.stdoutLogMode !== "compact") unsupported.push("stdoutLogMode");
  const thinking = config.piThinkingLevel ?? config.thinking;
  if (thinking !== undefined && !["off", "low", "high", "max"].includes(String(thinking))) unsupported.push("thinking");
  if (config.piThinkingLevel !== undefined && config.thinking !== undefined && config.piThinkingLevel !== config.thinking) unsupported.push("thinking", "piThinkingLevel");
  if (unsupported.length) incompatible(unsupported);
  const translated = { ...config };
  for (const key of ["command", "extraArgs", "args", "thinking", "stdoutLogMode"]) delete translated[key];
  return {
    ...translated,
    provider: "acpx", acpxAgent: "pi",
    model: typeof config.model === "string" ? config.model.trim() : "",
    piThinkingLevel: thinking ?? "low",
    acpxPermissionMode: config.acpxPermissionMode ?? "approve-all",
    lifecycleMode: config.lifecycleMode ?? "per_turn",
  };
}

function resolveOpenCodeRunnerConfig(config: Record<string, unknown>): Record<string, unknown> {
  const unsupported = ["extraArgs", "args", "variant", "modelReasoningEffort", "reasoningEffort", "effort"]
    .filter(key => config[key] !== undefined && config[key] !== "" && !(Array.isArray(config[key]) && config[key].length === 0));
  if (config.command && config.command !== "opencode") unsupported.push("command");
  // Legacy false inherits local OpenCode permission rules, which the isolated Runner cannot retain.
  if (config.dangerouslySkipPermissions !== undefined && config.dangerouslySkipPermissions !== true) unsupported.push("dangerouslySkipPermissions");
  if (config.model !== undefined && typeof config.model !== "string") unsupported.push("model");
  if (unsupported.length) incompatible(unsupported);
  const translated = { ...config };
  for (const key of ["command", "extraArgs", "args", "variant", "modelReasoningEffort", "reasoningEffort", "effort", "dangerouslySkipPermissions"]) delete translated[key];
  return {
    ...translated,
    provider: "opencode",
    model: typeof config.model === "string" ? config.model.trim() : "",
    opencodePermissionMode: config.opencodePermissionMode ?? "allow",
    // Absent means the product default: warm on a local target (native-lifecycle.ts).
    ...(config.lifecycleMode === undefined ? {} : { lifecycleMode: config.lifecycleMode }),
  };
}

function resolveClaudeRunnerConfig(config: Record<string, unknown>): Record<string, unknown> {
  const translated = { ...config };
  const legacyPermission = [config.permissionMode, config.acpPermissionMode].find(value => typeof value === "string" && value.trim()) as string | undefined;
  if (legacyPermission !== undefined) {
    const mode = legacyPermission.trim();
    if (!["approve-all", "approve-reads", "deny-all"].includes(mode)
      || (config.acpxPermissionMode !== undefined && config.acpxPermissionMode !== mode)) incompatible(["permissionMode", "acpPermissionMode"]);
    translated.acpxPermissionMode = mode;
  }
  for (const key of ["permissionMode", "acpPermissionMode"]) {
    if (config[key] !== undefined && typeof config[key] !== "string") incompatible([key]);
    delete translated[key];
  }
  const unsupported = claudeRunnerUnsupportedSettings(translated);
  const effort = config.modelReasoningEffort ?? config.reasoningEffort ?? config.effort;
  if (config.model !== undefined && typeof config.model !== "string") unsupported.push("model");
  if (unsupported.length) incompatible(unsupported);
  for (const key of ["engine", "command", "mode", "acpMode", "nonInteractivePermissions", "acpNonInteractivePermissions", "dangerouslySkipPermissions", "chrome", "maxTurnsPerRun", "effort", "reasoningEffort"]) delete translated[key];
  const env = config.env && typeof config.env === "object" ? config.env as Record<string, unknown> : {};
  const modelEnv = { ...env };
  if (!(typeof config.model === "string" && config.model.trim())) {
    for (const key of ["ANTHROPIC_MODEL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "ANTHROPIC_BEDROCK_BASE_URL"]) {
      const binding = env[key];
      if (binding === undefined || typeof binding === "string") continue;
      if (binding && typeof binding === "object" && "type" in binding && binding.type === "plain"
        && "value" in binding && typeof binding.value === "string") modelEnv[key] = binding.value;
      else incompatible([`env.${key}`]);
    }
  }
  const model = resolveClaudeModel(config.model, modelEnv);
  if (!model) incompatible(["model"]);
  return { ...translated, ...(effort === undefined || effort === "" ? {} : { modelReasoningEffort: effort }), provider: "acpx", acpxAgent: "claude", model, acpxPermissionMode: translated.acpxPermissionMode ?? "approve-all", ...(config.lifecycleMode === undefined ? {} : { lifecycleMode: config.lifecycleMode }) };
}

export function resolveNewAgentRunner(input: AgentRunnerSelection): { adapterType: string; adapterConfig: Record<string, unknown> } {
  const result = resolveAgentRunner(input);
  if (result.adapterType === "paperclip_runner" && agentHarnessType(result.adapterType, result.adapterConfig) === "claude_local") {
    const normalized = normalizeClaudeRunnerOptions(input.adapterConfig ?? {});
    result.adapterConfig = normalizeClaudeRunnerOptions(result.adapterConfig).config;
    input.onConfigurationWarnings?.(normalized.warnings);
  }
  return result;
}

function resolveAgentRunner(input: AgentRunnerSelection): { adapterType: string; adapterConfig: Record<string, unknown> } {
  const adapterType = input.adapterType ?? "process";
  let config = { ...input.adapterConfig };
  const disabledTypes = input.disabledTypes ?? localDisabledTypes();
  const harness = agentHarnessType(adapterType, config);
  const native = adapterType === "paperclip_runner";
  if (paperclipRunnerProfileForHarness(adapterType) && disabledTypes.includes(adapterType)) throw unprocessable(`${adapterType === "grok_local" ? "Grok Build" : adapterType === "pi_local" ? "Pi" : adapterType === "opencode_local" ? "OpenCode" : adapterType === "claude_local" ? "Claude" : "Codex"} is disabled on this instance. Enable its adapter or choose another harness.`, { code: "agent_runner_unavailable" });
  if (native && (input.runner === undefined || input.runner === "paperclip" || (harness !== "codex_local" && input.runner !== "legacy"))) return { adapterType, adapterConfig: normalizeLegacyRunnerProvider(config) };
  const availability = agentRunnerAvailability(harness, input.target, disabledTypes);
  const choice = input.runner ?? "auto";
  const useNative = choice === "paperclip" || (choice === "auto" && harness !== "cursor_cloud" && availability.defaultRunner === "paperclip");
  if (!useNative) {
    if (harness === "cursor_cloud") {
      if (!native) {
        if (choice !== "legacy" && !availability.supportedRunners.includes("legacy")) throw unprocessable(
          "Automatic Cursor selection is unavailable for this environment. Choose a supported runner in Advanced.",
          { code: "agent_runner_unavailable" },
        );
        return { adapterType, adapterConfig: config };
      }
      if (config.lifecycleMode !== undefined && config.lifecycleMode !== "per_turn") incompatible(["lifecycleMode"]);
      for (const [current, legacy] of [["cloudEnvType", "runtimeEnvType"], ["cloudEnvName", "runtimeEnvName"], ["repoRef", "repoStartingRef"], ["prUrl", "repoPullRequestUrl"]]) {
        if (config[current] !== undefined) config[legacy] = config[current];
        delete config[current];
      }
      if (config.cursorCloudTimeoutMs !== undefined) incompatible(["cursorCloudTimeoutMs"]);
      for (const key of ["provider", "lifecycleMode", "idleTimeoutMs"]) delete config[key];
      return { adapterType: "cursor_cloud", adapterConfig: config };
    }
    if (harness === "grok_local") {
      if (!native) return { adapterType, adapterConfig: config };
      if (config.acpxPermissionMode !== undefined && config.acpxPermissionMode !== "approve-all") incompatible(["acpxPermissionMode"]);
      if (config.lifecycleMode !== undefined && config.lifecycleMode !== "per_turn") incompatible(["lifecycleMode"]);
      const effort = config.modelReasoningEffort ?? config.reasoningEffort ?? config.effort;
      for (const key of ["provider", "acpxAgent", "acpxPermissionMode", "lifecycleMode", "idleTimeoutMs", "modelReasoningEffort", "effort"]) delete config[key];
      return { adapterType: "grok_local", adapterConfig: { ...config, disableWebSearch: config.disableWebSearch ?? false, ...(effort === undefined ? {} : { reasoningEffort: effort }) } };
    }
    if (harness === "pi_local") {
      if (!native) return { adapterType, adapterConfig: config };
      const thinking = config.thinking ?? config.piThinkingLevel ?? "low";
      const unsupported = [
        ...(config.acpxPermissionMode !== undefined && config.acpxPermissionMode !== "approve-all" ? ["acpxPermissionMode"] : []),
        ...(config.lifecycleMode !== undefined && config.lifecycleMode !== "per_turn" ? ["lifecycleMode"] : []),
        ...(config.acpxSessionMode !== undefined ? ["acpxSessionMode"] : []),
        ...(!["off", "minimal", "low", "medium", "high", "xhigh"].includes(String(thinking)) ? [config.thinking !== undefined ? "thinking" : "piThinkingLevel"] : []),
      ];
      if (unsupported.length) throw unprocessable(`Legacy Pi cannot honor these settings: ${unsupported.join(", ")}. Keep Paperclip Runner or explicitly choose compatible settings.`, { code: "agent_runner_config_incompatible", fields: unsupported });
      for (const key of ["provider", "acpxAgent", "acpxPermissionMode", "acpxSessionMode", "piThinkingLevel", "lifecycleMode", "idleTimeoutMs"]) delete config[key];
      return { adapterType: "pi_local", adapterConfig: { ...config, thinking } };
    }
    if (harness === "opencode_local") {
      if (!native) return { adapterType, adapterConfig: config };
      if (config.opencodePermissionMode !== undefined && config.opencodePermissionMode !== "allow") incompatible(["opencodePermissionMode"]);
      if (config.lifecycleMode !== undefined && config.lifecycleMode !== "per_turn") incompatible(["lifecycleMode"]);
      for (const key of ["provider", "opencodePermissionMode", "lifecycleMode", "idleTimeoutMs"]) delete config[key];
      return { adapterType: "opencode_local", adapterConfig: { ...config, dangerouslySkipPermissions: true } };
    }
    if (harness === "claude_local") {
      if (!native) return { adapterType, adapterConfig: config };
      if (config.acpxPermissionMode !== undefined && config.acpxPermissionMode !== "approve-all") incompatible(["acpxPermissionMode"]);
      if (config.lifecycleMode !== undefined && config.lifecycleMode !== "per_turn") incompatible(["lifecycleMode"]);
      const effort = config.modelReasoningEffort ?? config.reasoningEffort ?? config.effort;
      for (const key of ["provider", "acpxAgent", "acpxPermissionMode", "lifecycleMode", "idleTimeoutMs", "modelReasoningEffort", "reasoningEffort"]) delete config[key];
      if (effort !== undefined) config.effort = effort;
      return { adapterType: "claude_local", adapterConfig: { ...config, dangerouslySkipPermissions: config.dangerouslySkipPermissions ?? true } };
    }
    if (!native && harness !== "codex_local") return { adapterType, adapterConfig: config };
    if (!native && !["codexPermissionMode", "lifecycleMode", "idleTimeoutMs"].some(key => config[key] !== undefined)) return { adapterType, adapterConfig: config };
    if (harness !== "codex_local") throw unprocessable("This native harness does not have a runner override in this release.", { code: "agent_runner_unavailable" });
    if (config.codexPermissionMode !== undefined && config.codexPermissionMode !== "never") incompatible(["codexPermissionMode"]);
    if (config.lifecycleMode !== undefined && config.lifecycleMode !== "per_turn") incompatible(["lifecycleMode"]);
    for (const key of ["provider", "codexPermissionMode", "opencodePermissionMode", "acpxPermissionMode", "lifecycleMode", "idleTimeoutMs"]) delete config[key];
    return { adapterType: "codex_local", adapterConfig: { ...config, dangerouslyBypassApprovalsAndSandbox: config.dangerouslyBypassApprovalsAndSandbox ?? true } };
  }
  if (native && harness !== "codex_local" && choice === "paperclip") return { adapterType, adapterConfig: normalizeLegacyRunnerProvider(config) };
  if (!availability.supportedRunners.includes("paperclip")) throw unprocessable(input.target?.driver === "sandbox"
    ? "Paperclip Runner is unavailable for this sandbox. Choose an immutable OCI image digest and run its environment connection probe to qualify the OS, architecture and libc."
    : "Paperclip Runner is unavailable for this harness and environment. Choose a supported harness or environment.", { code: "agent_runner_unavailable" });
  if (native) return { adapterType, adapterConfig: normalizeLegacyRunnerProvider(config) };
  if (harness === "cursor_cloud") {
    const unsupported = ["promptTemplate", "bootstrapPromptTemplate"].filter(key => typeof config[key] === "string" && config[key].trim());
    if (unsupported.length) incompatible(unsupported);
    for (const [legacy, current] of [["runtimeEnvType", "cloudEnvType"], ["runtimeEnvName", "cloudEnvName"], ["repoStartingRef", "repoRef"], ["repoPullRequestUrl", "prUrl"]]) {
      if (config[legacy] !== undefined) {
        if (config[current] !== undefined && config[current] !== config[legacy]) incompatible([legacy, current]);
        config[current] = config[legacy];
      }
      delete config[legacy];
    }
    config = { ...config, provider: "cursor_cloud", lifecycleMode: "per_turn" };
    if (input.setupOnly && !config.model) return { adapterType: "paperclip_runner", adapterConfig: config };
    try { resolvePaperclipRunnerNativeProviderInput({ backend: "cursor_cloud_api", adapterConfig: config }); }
    catch (error) {
      if (error instanceof PaperclipRunnerProviderProfileError) throw unprocessable(error.message, { code: error.code });
      throw error;
    }
    return { adapterType: "paperclip_runner", adapterConfig: config };
  }
  if (harness === "grok_local") {
    config = resolveGrokRunnerConfig(config);
    try { resolvePaperclipRunnerNativeProviderInput({ backend: "acpx_runtime", adapterConfig: config }); }
    catch (error) {
      if (error instanceof PaperclipRunnerProviderProfileError) throw unprocessable(error.message, { code: error.code });
      throw error;
    }
    return { adapterType: "paperclip_runner", adapterConfig: config };
  }
  if (harness === "pi_local") {
    config = resolvePiRunnerConfig(config);
    if (input.setupOnly && !config.model) return { adapterType: "paperclip_runner", adapterConfig: config };
    if (typeof config.model !== "string" || !/^[^/\s]+\/\S+$/.test(config.model)) throw unprocessable("Pi requires an explicit provider/model. Select a model before testing or hiring.", { code: "agent_runner_config_incompatible", fields: ["model"] });
    try { resolvePaperclipRunnerNativeProviderInput({ backend: "acpx_runtime", adapterConfig: config }); }
    catch (error) {
      if (error instanceof PaperclipRunnerProviderProfileError) throw unprocessable(error.message, { code: error.code });
      throw error;
    }
    return { adapterType: "paperclip_runner", adapterConfig: config };
  }
  if (harness === "opencode_local") {
    config = resolveOpenCodeRunnerConfig(config);
    if (input.setupOnly && !config.model) return { adapterType: "paperclip_runner", adapterConfig: config };
    try { resolvePaperclipRunnerNativeProviderInput({ backend: "opencode_server", adapterConfig: config }); }
    catch (error) {
      if (error instanceof PaperclipRunnerProviderProfileError) throw unprocessable(error.message, { code: error.code });
      throw error;
    }
    return { adapterType: "paperclip_runner", adapterConfig: config };
  }
  if (harness === "claude_local") {
    config = resolveClaudeRunnerConfig(config);
    try { resolvePaperclipRunnerNativeProviderInput({ backend: "acpx_runtime", adapterConfig: config }); }
    catch (error) {
      if (error instanceof PaperclipRunnerProviderProfileError) throw unprocessable(error.message, { code: error.code });
      throw error;
    }
    return { adapterType: "paperclip_runner", adapterConfig: config };
  }
  const aliasSources = new Map<string, string>();
  for (const [canonical, alias] of [
    ["agentCommand", "acpAgentCommand"], ["stateDir", "acpStateDir"],
    ["mode", "acpMode"], ["permissionMode", "acpPermissionMode"],
    ["nonInteractivePermissions", "acpNonInteractivePermissions"],
  ]) {
    if (config[alias] === undefined) continue;
    const canonicalValue = typeof config[canonical] === "string" ? config[canonical].trim() : "";
    const aliasValue = typeof config[alias] === "string" ? config[alias].trim() : "";
    if (canonicalValue || aliasValue) {
      config[canonical] = canonicalValue || aliasValue;
      if (!canonicalValue) aliasSources.set(canonical, alias);
    } else if (config[alias] !== null && typeof config[alias] !== "string") incompatible([alias]);
    else if (typeof config[canonical] === "string") delete config[canonical];
    delete config[alias];
  }
  if (config.acpWarmHandleIdleMs !== undefined) {
    if (config.warmHandleIdleMs == null && config.acpWarmHandleIdleMs != null) {
      config.warmHandleIdleMs = config.acpWarmHandleIdleMs;
      aliasSources.set("warmHandleIdleMs", "acpWarmHandleIdleMs");
    }
    delete config.acpWarmHandleIdleMs;
  }
  const unsupported = ["agentCommand", "stateDir", "warmHandleIdleMs", "extraArgs", "args", "search", "fastMode", "variant", "filesystemScope", "filesystemExtraPaths", "filesystemSandboxCommand", "networkScope", "networkAllowlist", "permissionMode", "maxTurns", "disableWebSearch", "outputInactivityTimeoutMs", "terminalResultCleanupGraceMs"]
    .filter(key => config[key] !== undefined && config[key] !== false && config[key] !== "" && config[key] !== 0 && !(Array.isArray(config[key]) && config[key].length === 0));
  if (config.command && config.command !== "codex") unsupported.push("command");
  if (config.mode && config.mode !== "persistent") unsupported.push("mode");
  if (config.engine && config.engine !== "cli" && config.engine !== "acp") unsupported.push("engine");
  if (config.nonInteractivePermissions && config.nonInteractivePermissions !== "deny") unsupported.push("nonInteractivePermissions");
  if (config.dangerouslyBypassApprovalsAndSandbox === false) unsupported.push("dangerouslyBypassApprovalsAndSandbox");
  if (config.dangerouslyBypassSandbox === false) unsupported.push("dangerouslyBypassSandbox");
  if (unsupported.length) incompatible(unsupported.map(field => aliasSources.get(field) ?? field));
  const env = config.env && typeof config.env === "object" && !Array.isArray(config.env)
    ? config.env as Record<string, unknown> : {};
  const network = env.PAPERCLIP_CODEX_ACP_NETWORK_ACCESS;
  const binding = network && typeof network === "object" && !Array.isArray(network)
    ? network as Record<string, unknown> : null;
  if (config.engine !== "cli" && (network === "false"
    || (binding?.type === "plain" && binding.value === "false")
    || binding?.type === "secret_ref" || binding?.type === "user_secret_ref")) {
    incompatible(["env.PAPERCLIP_CODEX_ACP_NETWORK_ACCESS"]);
  }
  const effort = config.modelReasoningEffort ?? config.reasoningEffort ?? config.effort;
  for (const key of ["engine", "command", "extraArgs", "args", "agentCommand", "mode", "nonInteractivePermissions", "stateDir", "warmHandleIdleMs", "dangerouslyBypassApprovalsAndSandbox", "dangerouslyBypassSandbox", "fastMode", "reasoningEffort", "effort"]) delete config[key];
  if (config.model !== undefined && typeof config.model !== "string") incompatible(["model"]);
  config = { ...config, provider: "codex", model: typeof config.model === "string" && config.model.trim() ? config.model.trim() : PAPERCLIP_RUNNER_DEFAULT_MODELS.codex, codexPermissionMode: config.codexPermissionMode ?? "never", ...(config.lifecycleMode === undefined ? {} : { lifecycleMode: config.lifecycleMode }), ...(effort === undefined ? {} : { modelReasoningEffort: effort }) };
  try { resolvePaperclipRunnerNativeProviderInput({ backend: "codex_app_server", adapterConfig: config }); }
  catch (error) {
    if (error instanceof PaperclipRunnerProviderProfileError) throw unprocessable(error.message, { code: error.code });
    throw error;
  }
  return { adapterType: "paperclip_runner", adapterConfig: config };
}

export async function assertRunnerTaskEnvironmentSupportsHarness(db: Db, companyId: string, input: {
  adapterType: string; adapterConfig?: Record<string, unknown>; defaultEnvironmentId?: string | null;
  pluginWorkers?: PluginRunnerTaskWorkers;
}) {
  if (input.adapterType !== "paperclip_runner") return;
  const harness = agentHarnessName(input.adapterType, input.adapterConfig ?? {});
  if (
    harness === "cursor_cloud" ||
    harness === "azure_foundry" ||
    (harness === "aws_agentcore" && isAwsAgentCoreRuntimeAgentConfig(input.adapterConfig ?? {}))
  ) {
    return;
  }
  const { instanceSettingsService } = await import("./instance-settings.js");
  const { environmentService } = await import("./environments.js");
  const settings = await instanceSettingsService(db).get();
  if (settings.general?.executionMode === "kubernetes") return;
  const environmentId = input.defaultEnvironmentId ?? settings.defaultEnvironmentId;
  const environment = environmentId ? await environmentService(db).getById(environmentId) : null;
  if (environment?.driver !== "plugin") return;
  const driver = await pluginEnvironmentRunnerTaskDriver(db, environment, input.pluginWorkers);
  if (driver?.supportedAdapters && !driver.supportedAdapters.includes(harness)) {
    throw unsupportedHarness(harness);
  }
}

export async function resolveNewAgentRunnerForCompany(db: Db, companyId: string, input: AgentRunnerSelection & {
  defaultEnvironmentId?: string | null;
  pluginWorkers?: PluginRunnerTaskWorkers;
}) {
  const disabledTypes = await adapterSettingsService(db).getDisabledTypes();
  input = { ...input, disabledTypes };
  const harnessType = agentHarnessType(input.adapterType ?? "process", input.adapterConfig);
  const awsAgentCoreRuntime =
    harnessType === "aws_agentcore" &&
    isAwsAgentCoreRuntimeAgentConfig(input.adapterConfig) &&
    input.runner !== "legacy" &&
    (input.adapterType === "paperclip_runner" || input.runner === "paperclip");
  if (awsAgentCoreRuntime) {
    const { instanceSettingsService } = await import("./instance-settings.js");
    const settings = await instanceSettingsService(db).get();
    if (disabledTypes.includes("aws_agentcore") || disabledTypes.includes("paperclip_runner")) {
      throw unprocessable("AWS AgentCore is disabled on this instance. Enable its adapter or choose another harness.", { code: "agent_runner_unavailable" });
    }
    assertProviderApiPlacementPolicy(settings.general ?? {}, "aws_agentcore");
    const selected = resolveNewAgentRunner({ ...input, target: localAgentRunnerTarget() });
    try { if (!input.setupOnly) resolveProviderApiPlacement({ agent: selected }); }
    catch (error) {
      if (error instanceof PaperclipRunnerProviderProfileError) throw unprocessable(error.message, { code: error.code });
      throw error;
    }
    return { ...selected, defaultEnvironmentId: null };
  }
  const azureFoundry = harnessType === "azure_foundry"
    && input.runner !== "legacy"
    && (input.adapterType === "paperclip_runner" || input.runner === "paperclip");
  if (azureFoundry) {
    const { instanceSettingsService } = await import("./instance-settings.js");
    const settings = await instanceSettingsService(db).get();
    if (disabledTypes.includes("azure_foundry") || disabledTypes.includes("paperclip_runner")) {
      throw unprocessable("Microsoft Foundry is disabled on this instance. Enable its adapter or choose another harness.", { code: "agent_runner_unavailable" });
    }
    assertProviderApiPlacementPolicy(settings.general ?? {}, "azure_foundry");
    const selected = resolveNewAgentRunner({ ...input, target: localAgentRunnerTarget() });
    try { if (!input.setupOnly) resolveProviderApiPlacement({ agent: selected }); }
    catch (error) {
      if (error instanceof PaperclipRunnerProviderProfileError) throw unprocessable(error.message, { code: error.code });
      throw error;
    }
    return { ...selected, defaultEnvironmentId: null };
  }
  const cursor = harnessType === "cursor_cloud";
  const nativeCursor = cursor && input.runner !== "legacy"
    && (input.adapterType === "paperclip_runner" || input.runner === "paperclip");
  const cursorSetupDefault = cursor && input.setupOnly === true
    && (input.runner === undefined || input.runner === "auto");
  if (nativeCursor || cursorSetupDefault) {
    const { instanceSettingsService } = await import("./instance-settings.js");
    const settings = await instanceSettingsService(db).get();
    // Only a held new setup may adopt the API-only managed default. Existing
    // legacy agents still require an explicit conversion decision.
    const useSetupDefault = cursorSetupDefault && managedCursorApiDefaultEnabled(settings.experimental);
    if (nativeCursor || useSetupDefault) {
      if (disabledTypes.includes("cursor_cloud") || disabledTypes.includes("paperclip_runner")) {
        throw unprocessable("Cursor Cloud is disabled on this instance. Enable its adapter or choose another harness.", { code: "agent_runner_unavailable" });
      }
      assertProviderApiPlacementPolicy(settings.general ?? {});
      const selected = resolveNewAgentRunner({ ...input, ...(useSetupDefault ? { runner: "paperclip" as const } : {}), target: localAgentRunnerTarget() });
      try { if (!input.setupOnly) resolveProviderApiPlacement({ agent: selected }); }
      catch (error) {
        if (error instanceof PaperclipRunnerProviderProfileError) throw unprocessable(error.message, { code: error.code });
        throw error;
      }
      return { ...selected, defaultEnvironmentId: null };
    }
  }
  const runnerProfile = paperclipRunnerProfileForHarness(harnessType);
  let managedDefaultId: string | undefined;
  if (input.defaultEnvironmentId === undefined && input.runner !== "legacy") {
    if (input.adapterType === "paperclip_runner" && (harnessType === "openai_dot" || harnessType === "grok_bot" || harnessType === "claude_duet" || harnessType === "muse")) {
      if (getManagedInstanceConfig()?.pluginEnvironments.length) {
        managedDefaultId = await resolveExternalRunnerEnvironmentId(db, companyId, harnessType, input.pluginWorkers);
      }
    } else if (runnerProfile && !cursor) {
      managedDefaultId = await resolveManagedRunnerDefaultForNewAgent(db, companyId, agentHarnessName(input.adapterType ?? "process", input.adapterConfig), input.pluginWorkers);
    }
  }
  if (managedDefaultId) input = { ...input, defaultEnvironmentId: managedDefaultId };
  const placement = managedDefaultId ? { defaultEnvironmentId: managedDefaultId } : {};
  if (!runnerProfile
    || input.runner === "legacy" || (input.adapterType === "paperclip_runner" && (input.runner === undefined || input.runner === "paperclip"))) {
    const selected = resolveNewAgentRunner(input);
    await assertRunnerTaskEnvironmentSupportsHarness(db, companyId, { ...selected, defaultEnvironmentId: input.defaultEnvironmentId, pluginWorkers: input.pluginWorkers });
    return { ...selected, ...placement };
  }
  const target = await resolveAgentRunnerTargetForCompany(db, companyId, input.defaultEnvironmentId, input.disabledTypes, input.pluginWorkers);
  const selected = resolveNewAgentRunner({ ...input, target });
  assertRunnerTargetSupportsHarness(target, selected);
  return { ...selected, ...placement };
}

function assertRunnerTargetSupportsHarness(target: RunnerTarget, selected: { adapterType: string; adapterConfig: Record<string, unknown> }) {
  if (selected.adapterType !== "paperclip_runner" || !target.runnerTasks || !target.supportedAdapters) return;
  const harness = agentHarnessName(selected.adapterType, selected.adapterConfig);
  if (!target.supportedAdapters.includes(harness)) throw unsupportedHarness(harness);
}

function unsupportedHarness(harness: string) {
  return unprocessable("This environment does not support the selected harness. Choose a supported harness or environment.", {
    code: "agent_runner_unavailable", harness,
  });
}

export async function resolveAgentRunnerTargetForCompany(db: Db, companyId: string, defaultEnvironmentId?: string | null, disabledTypes?: string[],
  pluginWorkers?: PluginRunnerTaskWorkers): Promise<RunnerTarget> {
  await waitForExternalAdapters();
  const { environment, driver, executionMode } = await resolveAgentRunnerEnvironmentForCompany(db, companyId, defaultEnvironmentId);
  const withPolicy = (value: RunnerTarget): RunnerTarget => ({ ...value, ...(executionMode ? { executionMode } : {}) });
  let target: RunnerTarget = driver === "local" ? await ensureLocalAgentRunnerTarget()
    : { driver };
  if (driver === "plugin" && environment) {
    const taskDriver = await pluginEnvironmentRunnerTaskDriver(db, environment, pluginWorkers);
    if (taskDriver) target = { driver, runnerTasks: true, ...(taskDriver.warmTaskVersion === 1 ? { warmTaskVersion: 1 as const } : {}),
      ...(taskDriver.warmAdapters ? { warmAdapters: taskDriver.warmAdapters } : {}),
      ...(taskDriver.supportedAdapters ? { supportedAdapters: taskDriver.supportedAdapters } : {}) };
  }
  if (driver === "sandbox" && environment) {
    if (usesManagedCloudSandboxImage(environment, null)) {
      const { environmentCustomImageService } = await import("./environment-custom-images.js");
      const template = await environmentCustomImageService(db).getActiveTemplate({
        environmentId: environment.id,
        provider: typeof environment.config.provider === "string" ? environment.config.provider : null,
      });
      if (!template?.templateRef) return withPolicy({ driver, managedCloudImage: true });
      try {
        const parsed = parseEnvironmentDriverConfig(environment);
        if (parsed.driver === "sandbox" && !environmentCustomImageTemplateMatchesBaseConfig({
          template,
          baseConfig: parsed.config,
          secretRefExcludePaths: await resolveSandboxProviderSecretRefPaths(db, template.provider),
        })) return withPolicy({ driver, managedCloudImage: true });
      } catch {
        return withPolicy({ driver });
      }
    }
    const { readSandboxPlatformQualification } = await import("./environment-probe.js");
    const qualified = await readSandboxPlatformQualification(db, environment, companyId);
    if (qualified) target = { driver, ...qualified };
  }
  const disabledForSsh = driver === "ssh" && environment
    ? disabledTypes ?? await adapterSettingsService(db).getDisabledTypes() : [];
  if (driver === "ssh" && environment && ["codex_local", "claude_local", "opencode_local", "pi_local", "grok_local"].some(harness => runnerAdaptersAvailable(harness, driver, disabledForSsh))) {
    const parsed = await resolveEnvironmentDriverConfigForRuntime(db, companyId, environment);
    if (parsed.driver !== "ssh") throw unprocessable("The selected SSH environment is unavailable.");
    let output: string;
    try { output = (await runSshCommand(parsed.config, AGENT_RUNNER_SSH_PLATFORM_COMMAND, { timeoutMs: 10_000 })).stdout; }
    catch { throw unprocessable("Could not check the SSH host's platform. Check its connection and retry.", { code: "agent_runner_platform_probe_failed" }); }
    const [os = "", arch = "", libc, glibcVersion] = output.trim().split(/\r?\n/);
    target = { driver, platform: os === "Linux" ? "linux" : os === "Darwin" ? "darwin" : "unknown", architecture: arch === "x86_64" ? "x64" : ["aarch64", "arm64"].includes(arch) ? "arm64" : arch, ...(os === "Linux" && libc !== undefined ? { libc: libc === "glibc" || libc === "musl" ? libc : "unknown", ...(libc === "glibc" && glibcVersion !== undefined ? { glibcVersion } : {}) } : {}) };
  }
  return withPolicy(target);
}

export async function resolveAgentRunnerEnvironmentForCompany(db: Db, companyId: string, defaultEnvironmentId?: string | null) {
  const resolved = await resolveAgentEnvironmentForCompany(db, companyId, defaultEnvironmentId);
  if (resolved.environment?.driver === "sandbox" && resolved.environment.config?.provider === "fake") throw unprocessable("The fake sandbox provider cannot execute runs.");
  return resolved;
}

// Hiring defaults inspect capabilities without probing or qualifying an already selected runner.
export async function resolveAgentRunnerTaskDriverForCompany(db: Db, companyId: string, defaultEnvironmentId?: string | null) {
  const { environment, driver } = await resolveAgentEnvironmentForCompany(db, companyId, defaultEnvironmentId);
  return driver === "plugin" && environment ? pluginEnvironmentRunnerTaskDriver(db, environment) : undefined;
}

/**
 * Prefer the deployment's qualified default for new Runner agents while an
 * older managed sandbox still owns the saved instance default. Existing
 * agents continue to resolve their previously admitted environments.
 */
async function resolveManagedRunnerDefaultForNewAgent(db: Db, companyId: string, harness: string, workers?: PluginRunnerTaskWorkers) {
  const spec = getManagedInstanceConfig()?.pluginEnvironments.find(environment => environment.instanceDefault);
  if (!spec) return;
  const { instanceSettingsService } = await import("./instance-settings.js");
  const { environmentService } = await import("./environments.js");
  const settings = await instanceSettingsService(db).get();
  if (settings.general.executionMode === "kubernetes" || !settings.defaultEnvironmentId) return;
  const environments = environmentService(db);
  const current = await environments.getById(settings.defaultEnvironmentId);
  if (current?.driver !== "sandbox" || current.metadata?.managedByPaperclip !== true) return;

  return findQualifiedManagedPluginEnvironment(db, companyId, harness, [spec], workers);
}

async function findQualifiedManagedPluginEnvironment(db: Db, companyId: string, harness: string,
  specs: readonly ManagedPluginEnvironmentSpec[], workers?: PluginRunnerTaskWorkers, savedDefaultId?: string | null) {
  if (!specs.length) return;
  const markers = specs.map(managedPluginEnvironmentMarker);
  const candidates = await listManagedPluginEnvironmentRunnerCandidates(db, companyId, markers, savedDefaultId);
  const byMarker = new Map(candidates.map(candidate => [candidate.marker, candidate]));
  const savedDefault = candidates.find(candidate => candidate.id === savedDefaultId);
  const declared = specs.flatMap(spec => {
    const candidate = byMarker.get(managedPluginEnvironmentMarker(spec));
    return candidate && candidate.config.pluginKey === spec.pluginKey && candidate.config.driverKey === spec.driverKey
      ? [candidate] : [];
  });
  for (const candidate of savedDefault ? [savedDefault, ...declared] : declared) {
    let config;
    try { config = parseEnvironmentDriverConfig({ driver: "plugin", config: candidate.config }); }
    catch { continue; }
    if (config.driver !== "plugin") continue;
    const driver = declaredPluginRunnerTaskDriver(candidate.plugin, config.config.driverKey, workers);
    if (driver?.supportedAdapters?.includes(harness)) return candidate.id;
  }
}

export async function resolveExternalRunnerEnvironmentId(db: Db, companyId: string,
  provider: "openai_dot" | "grok_bot" | "claude_duet" | "muse", workers?: PluginRunnerTaskWorkers) {
  const { instanceSettingsService } = await import("./instance-settings.js");
  const settings = await instanceSettingsService(db).get();
  if (settings.general.executionMode !== "kubernetes") {
    const specs = getManagedInstanceConfig()?.pluginEnvironments ?? [];
    const preferred = await findQualifiedManagedPluginEnvironment(db, companyId, provider, [
      ...specs.filter(spec => spec.instanceDefault),
      ...specs.filter(spec => !spec.instanceDefault),
    ], workers, settings.defaultEnvironmentId);
    if (preferred) return preferred === settings.defaultEnvironmentId ? undefined : preferred;
  }
  const defaultDriver = await resolveAgentRunnerTaskDriverForCompany(db, companyId);
  if (!defaultDriver?.supportedAdapters || defaultDriver.supportedAdapters.includes(provider)) return;
  // Older deployments still need a controller sandbox while the task driver
  // does not advertise the external provider.
  const { environmentService } = await import("./environments.js");
  return (await environmentService(db).findManagedSandboxEnvironment(companyId))?.id;
}

async function resolveAgentEnvironmentForCompany(db: Db, companyId: string, defaultEnvironmentId?: string | null) {
  const { instanceSettingsService } = await import("./instance-settings.js");
  const { environmentService } = await import("./environments.js");
  const settings = await instanceSettingsService(db).get();
  const executionMode = settings.general?.executionMode;
  const envs = environmentService(db);
  const environmentId = defaultEnvironmentId ?? settings.defaultEnvironmentId;
  let environment = environmentId ? await envs.getById(environmentId) : null;
  if (managedSandboxRequired(settings.experimental) && (!environment || environment.driver === "local")) {
    environment = typeof envs.findManagedExecutionEnvironment === "function"
      ? await envs.findManagedExecutionEnvironment(companyId)
      : await envs.findManagedSandboxEnvironment(companyId);
    if (!environment) throw unprocessable("The managed sandbox is unavailable. Restore Paperclip Sandbox and retry.", {
      code: "managed_sandbox_unavailable", ...(executionMode ? { executionMode } : {}),
    });
  }
  if (settings.general?.executionMode === "kubernetes") {
    environment = await envs.findKubernetesEnvironment(companyId);
    if (!environment) return { environment: null, driver: "sandbox", executionMode };
  }
  if (environmentId && !environment) throw unprocessable("Environment not found.");
  if (environment) {
    const boundCompanyIds = await envs.listBoundCompanyIds(environment.id);
    if (boundCompanyIds.length > 0 && !boundCompanyIds.includes(companyId)) throw forbidden("The selected environment belongs to another company.", { code: "environment_company_mismatch" });
    if (environment.status === "archived") throw unprocessable("Environment is archived.");
  }
  return { environment, driver: environment?.driver ?? "local", executionMode };
}

