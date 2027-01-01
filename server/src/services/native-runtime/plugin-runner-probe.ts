import { resolveGrokDisableWebSearch } from "../../vendor/paperclip-runner/index.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterEnvironmentTestContext, AdapterEnvironmentTestResult } from "@paperclipai/adapter-utils";
import { resolvePaperclipRunnerCursorMode, resolvePaperclipRunnerPiThinkingLevel } from "@paperclipai/adapter-utils";
import { environmentTaskResultSchema } from "@paperclipai/plugin-sdk";
import { NativeEnvironmentProbeCleanupError, configuredEnvironmentProjection, probeNativeRunnerEnvironment, resolveClaudeEffort, resolveGrokEffort } from "../../vendor/paperclip-runner/index.js";
import { AI_AUTH_ENV_KEYS } from "../ai-connection-runtime.js";
import { hasEnvBoundPluginRunnerCredential } from "../plugin-runner-ai-connection.js";
import { pluginTaskConfiguredEnvironment } from "./plugin-configured-environment.js";
import { preparePluginRunnerCredentials } from "./plugin-runner-credentials.js";
import { createPluginRunnerTaskOwner } from "./plugin-runner-task.js";
import { resolvePaperclipRunnerProviderProfile } from "./provider-profile.js";
import { resolveAcpxQualification } from "./acpx-qualification.js";
import { antigravityConnectionRefusal } from "./antigravity-connection-policy.js";
import { antigravityReleasePending } from "./antigravity-release.js";
import { isRunnerRevisionMismatch, runnerRevisionMismatchTestResult } from "../runner-revision-mismatch.js";
import { safeProviderFailureDiagnostics, setupProbeFailure } from "./setup-probe-failure.js";
import { readProbeShutdownFacts } from "./probe-shutdown-facts.js";
import { logger } from "../../middleware/logger.js";

/** Core verifies a real Runner; providers only implement their task API. */
export async function probePluginRunnerEnvironment(context: AdapterEnvironmentTestContext,
  managed?: { identity: string; accountIdentity: string; home?: string },
): Promise<AdapterEnvironmentTestResult> {
  const testedAt = new Date().toISOString();
  const target = context.executionTarget;
  if (target?.kind !== "remote" || target.transport !== "sandbox" || !target.runnerTask || !target.runnerTaskProbe || !target.leaseId) {
    throw new Error("Plugin Runner setup requires a Core-issued probe lease");
  }
  const task = target.runnerTask;
  const binding = target.runnerTaskProbe;
  const runnerId = `probe-${randomUUID()}`;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paperclip-runner-probe-")));
  let cleanupConfirmed = false;
  let probeStarted = false;
  let probeProvider: string | undefined;
  let probeModel: string | null | undefined;
  try {
    const environment = (context.config.env ?? {}) as NodeJS.ProcessEnv;
    const isAntigravityConfig = context.config.provider === "acpx" && context.config.acpxAgent === "antigravity";
    if (isAntigravityConfig) {
      const refusal = antigravityConnectionRefusal({
        apiKey: Boolean(environment.GEMINI_API_KEY?.trim()),
        remote: true,
        releasePending: antigravityReleasePending(),
        remoteCandidateAdmitted: false,
      });
      if (refusal) {
        return { adapterType: "paperclip_runner", status: "fail", testedAt,
          checks: [{ code: refusal.code, level: "error", message: refusal.message }] };
      }
    }
    const profile = resolvePaperclipRunnerProviderProfile(context.config);
    probeProvider = profile.provider === "acpx" ? (profile.acpxAgent ?? profile.provider) : profile.provider;
    probeModel = profile.model;
    if (profile.provider !== "codex" && profile.provider !== "opencode" && profile.provider !== "acpx") throw new Error("Plugin Runner setup requires a workspace harness");
    const allowsEnvBoundCredential = !managed && hasEnvBoundPluginRunnerCredential({
      adapterConfig: context.config,
    });
    if (!managed && !allowsEnvBoundCredential && (isAntigravityConfig || context.config.managedAiConnection || Object.values(environment).some(value => Boolean(value)))) {
      return { adapterType: "paperclip_runner", status: "fail", testedAt,
        checks: [{ code: "runner_account_selection_required", level: "error",
          message: "Select a saved AI account, or remove local environment overrides to test the installed account." }] };
    }
    const description = environmentTaskResultSchema.parse(await task({ kind: "describe" }));
    if (description.kind !== "description" || description.launchPreparationVersion !== 1 || description.projectAuthCheckVersion !== 1) throw new Error("Plugin Runner launch preparation v1 unavailable");
    const harness = profile.provider === "acpx" ? profile.acpxAgent! : profile.provider;
    const aiAuthEnvKeySet = new Set<string>(AI_AUTH_ENV_KEYS);
    const probeConfiguredCandidates = Object.fromEntries(
      Object.entries(environment).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === "string" && !(entry[1] === "" && aiAuthEnvKeySet.has(entry[0])),
      ),
    );
    const taskConfiguredEnvironment = pluginTaskConfiguredEnvironment(
      configuredEnvironmentProjection(probeConfiguredCandidates),
      harness,
    );
    if (
      harness === "codex"
      && Boolean(environment.PAPERCLIP_AI_PROVIDER_URL?.trim())
      && description.configuredEnvironmentVersion !== 1
    ) {
      throw new Error("Update the environment plugin to support configured environment v1 for routed Codex connections.");
    }
    const credentials = await preparePluginRunnerCredentials({
      provider: harness,
      identity: managed?.identity, accountIdentity: managed?.accountIdentity,
      home: managed?.home, environment,
    });
    const owner = createPluginRunnerTaskOwner({ ...credentials, taskId: description.taskId, projectAuthCheckVersion: description.projectAuthCheckVersion,
      githubCredentialBrokerVersion: description.githubCredentialBrokerVersion,
      configuredEnvironmentVersion: description.configuredEnvironmentVersion,
      configuredEnvironment: taskConfiguredEnvironment,
      task, projectIds: [],
      harness,
      credentialIdentity: managed?.identity });
    probeStarted = true;
    const effort = context.config.modelReasoningEffort ?? context.config.reasoningEffort ?? context.config.effort;
    const isAntigravity = profile.provider === "acpx" && profile.acpxAgent === "antigravity";
    const deliveredProbeEnvironment =
      description.configuredEnvironmentVersion === 1 && Object.keys(taskConfiguredEnvironment).length > 0
        ? configuredEnvironmentProjection(taskConfiguredEnvironment)
        : {};
    const result = await probeNativeRunnerEnvironment({ runtimeDirectory: root, provider: profile.provider,
      // Plugin preparation selects the physical workspace; the probe uses its own logical scope.
      model: profile.model, timeoutMs: 45_000,
      ...(isAntigravity ? { admissionOnly: true } : {}),
      ...(profile.provider === "codex" && typeof effort === "string" && effort ? { reasoningEffort: effort } : {}),
      environment: deliveredProbeEnvironment,
      transportOptions: {
        ...owner.driver, runnerArtifact: description.runner,
        onDiagnostic: message => {
          const facts = readProbeShutdownFacts(message);
          if (facts) logger.warn({ provider: profile.provider, environmentLeaseId: target.leaseId, probeRunId: binding.runId, ...facts },
            "native account test has not confirmed its shutdown");
        },
        ...(profile.provider === "opencode" ? { opencodePermissionMode: "deny" } : {}),
        ...(profile.provider === "acpx" ? { acpxAgent: profile.acpxAgent, acpxPermissionMode: "deny-all", acpxPermissionModePinned: true,
          ...(profile.acpxAgent === "pi" ? { piThinkingLevel: resolvePaperclipRunnerPiThinkingLevel("acpx", "pi", context.config.piThinkingLevel) } : {}),
          ...(profile.acpxAgent === "cursor" ? { acpxMode: resolvePaperclipRunnerCursorMode("acpx", "cursor", context.config.acpxSessionMode) } : {}),
          ...(profile.acpxAgent === "claude" ? { claudeEffort: resolveClaudeEffort("claude", context.config.modelReasoningEffort ?? context.config.reasoningEffort ?? context.config.effort) } : {}),
          ...(profile.acpxAgent === "grok" ? { grokEffort: resolveGrokEffort("grok", context.config.modelReasoningEffort ?? context.config.reasoningEffort ?? context.config.effort), grokDisableWebSearch: resolveGrokDisableWebSearch("grok", context.config.disableWebSearch) } : {}),
          acpxCandidateProfile: profile.acpxAgent === "pi" || profile.acpxAgent === "cursor" || profile.acpxAgent === "kimi" ? undefined : resolveAcpxQualification({ kind: "acpx", agent: profile.acpxAgent, model: profile.model }, process.env) } : {}),
        prpIdentity: { runnerInstanceId: runnerId, environmentLeaseId: target.leaseId, runId: binding.runId,
          normalizedSessionId: binding.sessionId, turnId: `turn-${binding.runId}`, itemId: `item-${binding.runId}` },
      },
      onCleanupConfirmed: async () => { rmSync(root, { recursive: true, force: true }); cleanupConfirmed = true; },
    });
    if (isAntigravity) {
      if (result.provider !== "acpx" || result.providerDriver !== "acpx_runtime" || result.effectiveModel !== profile.model
        || result.sessionAdmissionPassed !== true || result.admissionOnly !== true || result.helloProbePassed !== false) {
        throw new Error("The selected Google runtime returned no matching account and model admission receipt.");
      }
      return { adapterType: "paperclip_runner", status: "pass", testedAt,
        checks: [{ code: "antigravity_metadata_verified", level: "info",
          message: "Google Antigravity verified the selected connection and exact model. No model prompt was sent." }] };
    }
    return { adapterType: "paperclip_runner", status: "pass", testedAt,
      checks: [{ code: "runner_hello_probe_passed", level: "info", message: `Runner verified ${result.providerDriver} with model ${result.effectiveModel}.` }] };
  } catch (error) {
    if (error instanceof NativeEnvironmentProbeCleanupError) throw error;
    if (isRunnerRevisionMismatch(error)) return runnerRevisionMismatchTestResult("paperclip_runner", testedAt);
    const diagnostics = safeProviderFailureDiagnostics(error, { model: probeModel, fallbackProvider: probeProvider });
    if (diagnostics) {
      logger.warn(
        { ...diagnostics, environmentLeaseId: target.leaseId, probeRunId: binding.runId },
        "native account test failed with provider failure",
      );
    }
    // Provider failures may contain credentials or private addressing.
    return { adapterType: "paperclip_runner", status: "fail", testedAt,
      checks: [setupProbeFailure(error, { model: probeModel })] };
  } finally {
    if (!probeStarted || cleanupConfirmed) rmSync(root, { recursive: true, force: true });
  }
}
