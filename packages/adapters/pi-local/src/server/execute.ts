import { readInstructionsFile } from "@paperclipai/adapter-utils/folder-files";
import { createProviderStoppedBoundary } from "@paperclipai/adapter-utils/provider-stopped-boundary";
import { createUsageCheckpointLog } from "@paperclipai/adapter-utils/usage-checkpoint";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inferOpenAiCompatibleBiller, type AdapterExecutionContext, type AdapterExecutionResult, type AdapterModelUsage } from "@paperclipai/adapter-utils";
import {
  managedRemoteHomeEnvironment,
  adapterExecutionTargetIsRemote,
  adapterExecutionTargetRemoteCwd,
  overrideAdapterExecutionTargetRemoteCwd,
  adapterExecutionTargetSessionIdentity,
  adapterExecutionTargetSessionMatches,
  adapterExecutionTargetUsesManagedHome,
  adapterExecutionTargetUsesPaperclipBridge,
  describeAdapterExecutionTarget,
  adapterExecutionTargetSetupEnv,
  ensureAdapterExecutionTargetCommandResolvable,
  ensureAdapterExecutionTargetLocalWorkspace,
  ensureAdapterExecutionTargetFile,
  ensureAdapterExecutionTargetRuntimeCommandInstalled,
  prepareAdapterExecutionTargetRuntime,
  adapterExecutionTargetDuplexObservabilityRecorder,
  adapterExecutionTargetEnablesSandboxDuplexBridge,
  readAdapterExecutionTarget,
  resolveAdapterExecutionTargetTimeoutSec,
  resolveAdapterExecutionTargetCommandForLogs,
  runAdapterExecutionTargetProcess,
  runAdapterExecutionTargetShellCommand,
  startAdapterExecutionTargetPaperclipBridge,
} from "@paperclipai/adapter-utils/execution-target";
import {
  asString,
  asNumber,
  asStringArray,
  parseObject,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  joinPromptSections,
  buildInvocationEnvForLogs,
  ensurePaperclipSkillSymlink,
  ensurePathInEnv,
  refreshPaperclipWorkspaceEnvForExecution,
  isPaperclipSkillSourceMissing,
  readPaperclipRuntimeSkillEntries,
  readPaperclipIssueWorkModeFromContext,
  resolveLegacyPaperclipDesiredSkillNames,
  removeMaintainerOnlySkillSymlinks,
  renderTemplate,
  hydrateFreshSessionHandoff,
  selectPaperclipPromptSections,
  selectInitialCommunicationGuidance,
  isPaperclipRecoveryWakePayload,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
  runChildProcess,
  sanitizeInheritedPaperclipEnv,
} from "@paperclipai/adapter-utils/server-utils";
import { shellQuote } from "@paperclipai/adapter-utils/ssh";
import { isPiUnknownSessionError, parsePiJsonl, createPiJsonlParser, type ParsedPiOutput } from "./parse.js";
import { createPiStdoutCompactor, resolvePiStdoutLogMode } from "./stdout-compaction.js";
import { ensurePiModelConfiguredAndAvailable } from "./models.js";
import { preparePiRuntimeConfig } from "./runtime-config.js";
import { preparePiOpenRouterExtension } from "./openrouter-extension.js";
import { SANDBOX_INSTALL_COMMAND } from "../index.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

const PAPERCLIP_SESSIONS_DIR = path.join(os.homedir(), ".pi", "paperclips");
const PI_AGENT_SKILLS_DIR = path.join(os.homedir(), ".pi", "agent", "skills");
const DEFAULT_PI_TOOLS = "read,bash,edit,write,grep,find,ls";

function firstNonEmptyLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ""
  );
}

function parseModelProvider(model: string | null): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (!trimmed.includes("/")) return null;
  return trimmed.slice(0, trimmed.indexOf("/")).trim() || null;
}

function parseModelId(model: string | null): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (!trimmed.includes("/")) return trimmed || null;
  return trimmed.slice(trimmed.indexOf("/") + 1).trim() || null;
}

async function ensurePiSkillsInjected(
  onLog: AdapterExecutionContext["onLog"],
  skillsEntries: Array<{ key: string; runtimeName: string; source: string }>,
  desiredSkillNames?: string[],
) {
  const desiredSet = new Set(desiredSkillNames ?? skillsEntries.map((entry) => entry.key));
  const selectedEntries = skillsEntries.filter((entry) => desiredSet.has(entry.key));
  if (selectedEntries.length === 0) return;
  await fs.mkdir(PI_AGENT_SKILLS_DIR, { recursive: true });
  const removedSkills = await removeMaintainerOnlySkillSymlinks(
    PI_AGENT_SKILLS_DIR,
    selectedEntries.map((entry) => entry.runtimeName),
  );
  for (const skillName of removedSkills) {
    await onLog(
      "stderr",
      `[paperclip] Removed maintainer-only Pi skill "${skillName}" from ${PI_AGENT_SKILLS_DIR}\n`,
    );
  }

  for (const entry of selectedEntries) {
    const target = path.join(PI_AGENT_SKILLS_DIR, entry.runtimeName);

    try {
      const result = await ensurePaperclipSkillSymlink(entry.source, target);
      if (result === "skipped") continue;
      await onLog(
        "stderr",
        `[paperclip] ${result === "repaired" ? "Repaired" : "Injected"} Pi skill "${entry.runtimeName}" into ${PI_AGENT_SKILLS_DIR}\n`,
      );
    } catch (err) {
      await onLog(
        "stderr",
        `[paperclip] Failed to inject Pi skill "${entry.runtimeName}" into ${PI_AGENT_SKILLS_DIR}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
}

async function buildPiSkillsDir(config: Record<string, unknown>): Promise<string> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-skills-"));
  const target = path.join(tmp, "skills");
  await fs.mkdir(target, { recursive: true });
  const availableEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredNames = new Set(resolveLegacyPaperclipDesiredSkillNames(config, availableEntries));
  for (const entry of availableEntries) {
    if (!desiredNames.has(entry.key)) continue;
    if (isPaperclipSkillSourceMissing(entry)) continue;
    await fs.symlink(entry.source, path.join(target, entry.runtimeName));
  }
  return target;
}

function resolvePiBiller(env: Record<string, string>, provider: string | null): string {
  return provider === "openai" ? inferOpenAiCompatibleBiller(env, "openai") ?? "unknown" : provider ?? "unknown";
}

const roundUsd = (value: number) => Math.round(value * 1e9) / 1e9;

/**
 * Billing identity for a run. A fallback-capable CLI can answer with another
 * provider/model than configured, so the run records the one that answered. When
 * any billed usage belongs to another provider/model (a turn before the fallback,
 * or a failed attempt that was still billed), `usageByModel` splits usage and cost
 * per provider/model so the ledger charges each provider for its own share.
 */
function resolvePiBilling(
  parsed: Pick<ParsedPiOutput, "provider" | "model" | "usage" | "billedUsage">,
  configuredProvider: string | null,
  configuredModel: string,
  env: Record<string, string>,
) {
  const provider = parsed.provider ?? configuredProvider;
  const model = parsed.provider && parsed.model ? `${parsed.provider}/${parsed.model}` : configuredModel;
  const billing = { provider, biller: resolvePiBiller(env, provider), model, costUsd: parsed.usage.costUsd };
  // Unknown cost cannot be split; the ledger records it unpriced on the run's provider.
  if (parsed.usage.costUsd === null) return billing;
  const parts: AdapterModelUsage[] = [];
  for (const entry of parsed.billedUsage) {
    const partProvider = entry.provider ?? configuredProvider ?? "unknown";
    const partModel = entry.provider && entry.model ? `${entry.provider}/${entry.model}` : configuredModel || "unknown";
    let part = parts.find((candidate) => candidate.provider === partProvider && candidate.model === partModel);
    if (!part) {
      part = { provider: partProvider, biller: resolvePiBiller(env, partProvider), model: partModel, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }, costUsd: 0 };
      parts.push(part);
    }
    part.usage.inputTokens += entry.inputTokens;
    part.usage.outputTokens += entry.outputTokens;
    part.usage.cachedInputTokens = (part.usage.cachedInputTokens ?? 0) + entry.cachedInputTokens;
    part.costUsd += entry.costUsd;
  }
  if (parts.length === 0 || (parts.length === 1 && parts[0]!.provider === (provider ?? "unknown") && parts[0]!.model === model)) return billing;
  // Round each share once and report their sum as the run cost, so the ledger's
  // exact check that parts add up to the total holds.
  for (const part of parts) part.costUsd = roundUsd(part.costUsd);
  return { ...billing, costUsd: roundUsd(parts.reduce((sum, part) => sum + part.costUsd, 0)), usageByModel: parts };
}

async function ensureSessionsDir(): Promise<string> {
  await fs.mkdir(PAPERCLIP_SESSIONS_DIR, { recursive: true });
  return PAPERCLIP_SESSIONS_DIR;
}

function buildSessionPath(agentId: string, timestamp: string): string {
  const safeTimestamp = timestamp.replace(/[:.]/g, "-");
  return path.join(PAPERCLIP_SESSIONS_DIR, `${safeTimestamp}-${agentId}.jsonl`);
}

function buildRemoteSessionPath(sessionRootDir: string, agentId: string, timestamp: string): string {
  const safeTimestamp = timestamp.replace(/[:.]/g, "-");
  return path.posix.join(sessionRootDir, "sessions", `${safeTimestamp}-${agentId}.jsonl`);
}

function normalizeExecutionCwd(candidate: string, remote: boolean): string {
  return remote ? path.posix.normalize(candidate) : path.resolve(candidate);
}

function executionCwdsMatch(saved: string, current: string, remote: boolean): boolean {
  return normalizeExecutionCwd(saved, remote) === normalizeExecutionCwd(current, remote);
}

function readSessionHeaderCwd(raw: string): string | null {
  const headerLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!headerLine) return null;
  try {
    const parsed = JSON.parse(headerLine) as Record<string, unknown>;
    if (parsed.type !== "session") return null;
    const cwd = typeof parsed.cwd === "string" ? parsed.cwd.trim() : "";
    return cwd.length > 0 ? cwd : null;
  } catch {
    return null;
  }
}

async function readSavedSessionCwd(input: {
  runId: string;
  sessionPath: string;
  executionTarget: ReturnType<typeof readAdapterExecutionTarget>;
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
  graceSec: number;
}): Promise<string | null> {
  if (!input.sessionPath.trim()) return null;

  if (!adapterExecutionTargetIsRemote(input.executionTarget)) {
    try {
      return readSessionHeaderCwd(await fs.readFile(input.sessionPath, "utf8"));
    } catch {
      return null;
    }
  }

  try {
    const sessionHeader = await runAdapterExecutionTargetShellCommand(
      input.runId,
      input.executionTarget,
      `if [ -f ${shellQuote(input.sessionPath)} ]; then head -n 1 ${shellQuote(input.sessionPath)}; fi`,
      {
        cwd: input.cwd,
        env: input.env,
        timeoutSec: input.timeoutSec > 0 ? Math.min(input.timeoutSec, 15) : 15,
        graceSec: input.graceSec,
      },
    );
    if (sessionHeader.timedOut || (sessionHeader.exitCode ?? 0) !== 0) return null;
    return readSessionHeaderCwd(sessionHeader.stdout);
  } catch {
    return null;
  }
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const providerStop = createProviderStoppedBoundary(ctx.onProviderStopped);
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;
  const executionTarget = readAdapterExecutionTarget({
    executionTarget: ctx.executionTarget,
    legacyRemoteExecution: ctx.executionTransport?.remoteExecution,
  });
  const executionTargetIsRemote = adapterExecutionTargetIsRemote(executionTarget);

  const promptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );
  const hasCustomPromptTemplate = asString(config.promptTemplate, "").trim().length > 0;
  const command = asString(config.command, "pi");
  const model = asString(config.model, "").trim();
  const thinking = asString(config.thinking, "").trim();
  const configuredTools = asStringArray(config.tools).map((tool) => tool.trim()).filter(Boolean);
  const tools = configuredTools.length > 0 ? configuredTools.join(",") : DEFAULT_PI_TOOLS;
  const stdoutLogMode = resolvePiStdoutLogMode(config);

  // Parse model into provider and model id
  const provider = parseModelProvider(model);
  const modelId = parseModelId(model);

  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceId = asString(workspaceContext.workspaceId, "");
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "");
  const workspaceRepoRef = asString(workspaceContext.repoRef, "");
  const agentHome = asString(workspaceContext.agentHome, "");
  const workspaceHints = Array.isArray(context.paperclipWorkspaces)
    ? context.paperclipWorkspaces.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const configuredCwd = asString(config.cwd, "");
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  let effectiveExecutionCwd = adapterExecutionTargetRemoteCwd(executionTarget, cwd);
  await ensureAdapterExecutionTargetLocalWorkspace(executionTarget, cwd);

  if (!executionTargetIsRemote) {
    await ensureSessionsDir();
  }

  const piSkillEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredPiSkillNames = resolveLegacyPaperclipDesiredSkillNames(config, piSkillEntries);
  if (!executionTargetIsRemote) {
    await ensurePiSkillsInjected(onLog, piSkillEntries, desiredPiSkillNames);
  }

  // Build environment
  const envConfig = parseObject(config.env);
  const env: Record<string, string> = {
    ...buildPaperclipEnv(agent, ctx.agentIdentity),
    ...buildRuntimeToolsEnv(ctx.runtimeTools),
  };
  env.PAPERCLIP_RUN_ID = runId;

  const wakeTaskId =
    (typeof context.taskId === "string" && context.taskId.trim().length > 0 && context.taskId.trim()) ||
    (typeof context.issueId === "string" && context.issueId.trim().length > 0 && context.issueId.trim()) ||
    null;
  const wakeReason =
    typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
      ? context.wakeReason.trim()
      : null;
  const wakeCommentId =
    (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim().length > 0 && context.wakeCommentId.trim()) ||
    (typeof context.commentId === "string" && context.commentId.trim().length > 0 && context.commentId.trim()) ||
    null;
  const approvalId =
    typeof context.approvalId === "string" && context.approvalId.trim().length > 0
      ? context.approvalId.trim()
      : null;
  const approvalStatus =
    typeof context.approvalStatus === "string" && context.approvalStatus.trim().length > 0
      ? context.approvalStatus.trim()
      : null;
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  const issueWorkMode = readPaperclipIssueWorkModeFromContext(context);
    
  if (wakeTaskId) env.PAPERCLIP_TASK_ID = wakeTaskId;
  if (issueWorkMode) env.PAPERCLIP_ISSUE_WORK_MODE = issueWorkMode;
  if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;
  if (wakeCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
  if (approvalId) env.PAPERCLIP_APPROVAL_ID = approvalId;
  if (approvalStatus) env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
  if (linkedIssueIds.length > 0) env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
  refreshPaperclipWorkspaceEnvForExecution({
    env,
    envConfig,
    workspaceCwd: effectiveWorkspaceCwd,
    workspaceSource,
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    workspaceHints,
    agentHome,
    executionTargetIsRemote,
    executionCwd: effectiveExecutionCwd,
  });
  if (authToken) {
    env.PAPERCLIP_API_KEY = authToken;
  }
  // Materialize custom Pi providers (PAPERCLIP_PI_PROVIDERS) into a managed
  // PI_CODING_AGENT_DIR before runtimeEnv is computed, so both local validation
  // and the spawned Pi process resolve models against the managed models.json.
  const preparedRuntimeConfig = await preparePiRuntimeConfig({ env });
  const localAgentConfigDir = preparedRuntimeConfig.agentConfigDir ?? "";
  if (localAgentConfigDir) {
    env.PI_CODING_AGENT_DIR = localAgentConfigDir;
  }
  let attributionExtension: Awaited<ReturnType<typeof preparePiOpenRouterExtension>> | undefined;
  try {
    attributionExtension = await preparePiOpenRouterExtension();
    let attributionExtensionPath = attributionExtension.extensionPath;
    // Prepend installed skill `bin/` dirs to PATH so an agent's bash tool can
    // invoke skill binaries (e.g. `paperclip-get-issue`) by name. Without this,
    // any pi_local agent whose AGENTS.md calls a skill command via bash hits
    // exit 127 "command not found". Only include skills that ensurePiSkillsInjected
    // actually linked — otherwise non-injected skills' binaries would be reachable
    // to the agent.
    const injectedSkillKeys = new Set(desiredPiSkillNames);
    const skillBinDirs = piSkillEntries
      .filter((entry) => injectedSkillKeys.has(entry.key) && entry.source.length > 0)
      .map((entry) => path.join(entry.source, "bin"));
    const mergedEnv = ensurePathInEnv({ ...sanitizeInheritedPaperclipEnv(process.env), ...env });
    const pathKey =
      typeof mergedEnv.Path === "string" && mergedEnv.Path.length > 0 && !mergedEnv.PATH
        ? "Path"
        : "PATH";
    const basePath = mergedEnv[pathKey] ?? "";
    if (skillBinDirs.length > 0) {
      const existing = basePath.split(path.delimiter).filter(Boolean);
      const additions = skillBinDirs.filter((dir) => !existing.includes(dir));
      if (additions.length > 0) {
        mergedEnv[pathKey] = [...additions, basePath].filter(Boolean).join(path.delimiter);
      }
    }
    const runtimeEnv = Object.fromEntries(
      Object.entries(mergedEnv).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
    const timeoutSec = resolveAdapterExecutionTargetTimeoutSec(
      executionTarget,
      asNumber(config.timeoutSec, 0),
    );
    const graceSec = asNumber(config.graceSec, 20);
    const setupEnv = await adapterExecutionTargetSetupEnv(executionTarget, env, runtimeEnv);
    await ensureAdapterExecutionTargetRuntimeCommandInstalled({
      runId,
      target: executionTarget,
      installCommand: ctx.runtimeCommandSpec?.installCommand,
      detectCommand: ctx.runtimeCommandSpec?.detectCommand,
      cwd,
      env: setupEnv,
      timeoutSec,
      graceSec,
      onLog,
    });
    try {
      await ensureAdapterExecutionTargetCommandResolvable(command, executionTarget, cwd, setupEnv, {
        installCommand: SANDBOX_INSTALL_COMMAND,
        timeoutSec,
      });

      if (!executionTargetIsRemote) {
        await ensurePiModelConfiguredAndAvailable({
          model,
          command,
          cwd,
          env: runtimeEnv,
        });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await onLog("stderr", `[paperclip] Pi cannot start: ${reason}\n`);
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        provider,
        model,
        errorMessage: `Pi cannot start: ${reason}`,
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      };
    }
    const resolvedCommand = await resolveAdapterExecutionTargetCommandForLogs(command, executionTarget, cwd, runtimeEnv);
    let loggedEnv = buildInvocationEnvForLogs(env, {
      runtimeEnv,
      includeRuntimeKeys: ["HOME"],
      resolvedCommand,
    });

    const extraArgs = (() => {
      const fromExtraArgs = asStringArray(config.extraArgs);
      if (fromExtraArgs.length > 0) return fromExtraArgs;
      return asStringArray(config.args);
    })();
    let restoreRemoteWorkspace: (() => Promise<void>) | null = null;
    let remoteRuntimeRootDir: string | null = null;
    let localSkillsDir: string | null = null;
    let remoteSkillsDir: string | null = null;
    let paperclipBridge: Awaited<ReturnType<typeof startAdapterExecutionTargetPaperclipBridge>> = null;

    try {
      if (executionTargetIsRemote) {
        try {
          localSkillsDir = await buildPiSkillsDir(config);
          await onLog(
            "stdout",
            `[paperclip] Syncing workspace and Pi runtime assets to ${describeAdapterExecutionTarget(executionTarget)}.\n`,
          );
          const preparedRemoteRuntime = await prepareAdapterExecutionTargetRuntime({
            privateRuntime: Boolean(config.managedAiConnection),
            runId,
            target: executionTarget,
            adapterKey: "pi",
            timeoutSec,
            workspaceLocalDir: cwd,
            installCommand: SANDBOX_INSTALL_COMMAND,
            detectCommand: command,
            onProgress: (line) => onLog("stdout", line),
            onRuntimeProgress: ctx.onRuntimeProgress,
            assets: [
              {
                key: "attribution",
                localDir: attributionExtension.directory,
              },
              {
                key: "skills",
                localDir: localSkillsDir,
                followSymlinks: true,
              },
              ...(localAgentConfigDir
                ? [{
                  key: "agentConfig",
                  localDir: localAgentConfigDir,
                }]
                : []),
            ],
          });
          restoreRemoteWorkspace = () =>
            preparedRemoteRuntime.restoreWorkspace((line) => onLog("stdout", line));
          effectiveExecutionCwd = preparedRemoteRuntime.workspaceRemoteDir ?? effectiveExecutionCwd;
          refreshPaperclipWorkspaceEnvForExecution({
            env,
            envConfig,
            workspaceCwd: effectiveWorkspaceCwd,
            workspaceSource,
            workspaceId,
            workspaceRepoUrl,
            workspaceRepoRef,
            workspaceHints,
            agentHome,
            executionTargetIsRemote,
            executionCwd: effectiveExecutionCwd,
          });
          if (executionTarget?.kind === "remote" && executionTarget.transport === "ssh" && executionTarget.spec.useHostAuth === false && config.managedAiConnection && preparedRemoteRuntime.runtimeRootDir) Object.assign(env, managedRemoteHomeEnvironment(preparedRemoteRuntime.runtimeRootDir));
          if (adapterExecutionTargetUsesManagedHome(executionTarget, Boolean(config.managedAiConnection)) && preparedRemoteRuntime.runtimeRootDir) {
            env.HOME = preparedRemoteRuntime.runtimeRootDir;
          }
          remoteRuntimeRootDir = preparedRemoteRuntime.runtimeRootDir;
          remoteSkillsDir = preparedRemoteRuntime.assetDirs.skills ?? null;
          const remoteAttributionDir = preparedRemoteRuntime.assetDirs.attribution;
          if (!remoteAttributionDir) throw new Error("Pi attribution extension was not staged to the execution target.");
          attributionExtensionPath = path.posix.join(remoteAttributionDir, "openrouter-attribution.mjs");
          if (localAgentConfigDir && preparedRemoteRuntime.assetDirs.agentConfig) {
            env.PI_CODING_AGENT_DIR = preparedRemoteRuntime.assetDirs.agentConfig;
          }
        } catch (error) {
          await Promise.allSettled([
            restoreRemoteWorkspace?.(),
            localSkillsDir ? fs.rm(path.dirname(localSkillsDir), { recursive: true, force: true }).catch(() => undefined) : Promise.resolve(),
          ]);
          restoreRemoteWorkspace = null;
          throw error;
        }
      }
      const runtimeExecutionTarget = overrideAdapterExecutionTargetRemoteCwd(executionTarget, effectiveExecutionCwd);
      const remoteSessionRootDir = executionTarget?.kind === "remote" && executionTarget.transport === "ssh"
        && executionTarget.workspaceRealization?.mode === "in_place"
        ? path.posix.join(effectiveExecutionCwd, ".paperclip", "pi") : remoteRuntimeRootDir;
      if (executionTargetIsRemote && adapterExecutionTargetUsesPaperclipBridge(runtimeExecutionTarget)) {
        paperclipBridge = await startAdapterExecutionTargetPaperclipBridge({
          runId,
          target: runtimeExecutionTarget,
          enableSandboxDuplexBridge: adapterExecutionTargetEnablesSandboxDuplexBridge(runtimeExecutionTarget),
          duplexObservabilityRecorder: adapterExecutionTargetDuplexObservabilityRecorder(runtimeExecutionTarget),
          runtimeRootDir: remoteRuntimeRootDir,
          adapterKey: "pi",
          timeoutSec,
          hostApiToken: env.PAPERCLIP_API_KEY,
          onLog,
        });
        if (paperclipBridge) {
          Object.assign(env, paperclipBridge.env);
          loggedEnv = buildInvocationEnvForLogs(env, {
            runtimeEnv: Object.fromEntries(
              Object.entries(ensurePathInEnv({ ...sanitizeInheritedPaperclipEnv(process.env), ...env })).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            ),
            includeRuntimeKeys: ["HOME"],
            resolvedCommand,
          });
        }
      }

      const runtimeSessionParams = parseObject(runtime.sessionParams);
      const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
      const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");
      const runtimeRemoteExecution = parseObject(runtimeSessionParams.remoteExecution);
      const sessionTargetMatches = adapterExecutionTargetSessionMatches(runtimeRemoteExecution, runtimeExecutionTarget);
      const sessionParamsCwdMatches =
        runtimeSessionCwd.length === 0 ||
        executionCwdsMatch(runtimeSessionCwd, effectiveExecutionCwd, executionTargetIsRemote);
      const savedSessionCwd =
        runtimeSessionId.length > 0
          ? await readSavedSessionCwd({
              runId,
              sessionPath: runtimeSessionId,
              executionTarget: runtimeExecutionTarget ?? null,
              cwd,
              env,
              timeoutSec,
              graceSec,
            })
          : null;
      const sessionHeaderCwdMatches =
        runtimeSessionId.length === 0 ||
        (savedSessionCwd !== null &&
          executionCwdsMatch(savedSessionCwd, effectiveExecutionCwd, executionTargetIsRemote));
      const canResumeSession =
        runtimeSessionId.length > 0 &&
        sessionTargetMatches &&
        sessionParamsCwdMatches &&
        sessionHeaderCwdMatches;
      const sessionPath = canResumeSession
        ? runtimeSessionId
        : executionTargetIsRemote && remoteSessionRootDir
          ? buildRemoteSessionPath(remoteSessionRootDir, agent.id, new Date().toISOString())
          : buildSessionPath(agent.id, new Date().toISOString());

      if (runtimeSessionId && !canResumeSession) {
        const staleSessionCwdNote =
          savedSessionCwd !== null && !sessionHeaderCwdMatches
            ? ` Pi stored cwd "${savedSessionCwd}" in the session header, so Paperclip will start a fresh session for "${effectiveExecutionCwd}".`
            : "";
        await onLog(
          "stdout",
          executionTargetIsRemote
            ? `[paperclip] Pi session "${runtimeSessionId}" does not match the current remote execution state and will not be resumed in "${effectiveExecutionCwd}".${staleSessionCwdNote} Starting a fresh remote session.\n`
            : `[paperclip] Pi session "${runtimeSessionId}" was saved for cwd "${runtimeSessionCwd}" and will not be resumed in "${effectiveExecutionCwd}".${staleSessionCwdNote}\n`,
        );
      }

      if (!canResumeSession) {
        if (executionTargetIsRemote) {
          await ensureAdapterExecutionTargetFile(runId, runtimeExecutionTarget, sessionPath, {
            cwd,
            env,
            timeoutSec: 15,
            graceSec: 5,
            onLog,
          });
        } else {
          try {
            await fs.writeFile(sessionPath, "", { flag: "wx" });
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
              throw err;
            }
          }
        }
      }

      // Handle instructions file and build system prompt extension
      const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
      const resolvedInstructionsFilePath = instructionsFilePath
        ? path.resolve(cwd, instructionsFilePath)
        : "";
      const instructionsFileDir = instructionsFilePath ? `${path.dirname(instructionsFilePath)}/` : "";

      let systemPromptExtension = "";
      let instructionsReadFailed = false;
      if (resolvedInstructionsFilePath) {
        try {
          const instructionsContents = await readInstructionsFile(ctx, resolvedInstructionsFilePath);
          systemPromptExtension =
            `${instructionsContents}\n\n` +
            `The above agent instructions were loaded from ${resolvedInstructionsFilePath}. ` +
            `Resolve any relative file references from ${instructionsFileDir}.\n\n` +
            (context.conversationMode === true
              ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
              : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE);
        } catch (err) {
          instructionsReadFailed = true;
          const reason = err instanceof Error ? err.message : String(err);
          await onLog(
            "stdout",
            `[paperclip] Warning: could not read agent instructions file "${resolvedInstructionsFilePath}": ${reason}\n`,
          );
          // Fall back to base prompt template
          systemPromptExtension = promptTemplate;
        }
      } else {
        systemPromptExtension = promptTemplate;
      }

      const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
      const templateData = {
        agentId: agent.id,
        companyId: agent.companyId,
        runId,
        company: { id: agent.companyId },
        agent,
        run: { id: runId, source: "on_demand" },
        context,
      };
      const renderedSystemPromptExtension = renderTemplate(systemPromptExtension, templateData);
      const systemOwnsDefaultPolicy = !hasCustomPromptTemplate || Boolean(resolvedInstructionsFilePath && !instructionsReadFailed);
      const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();

      const commandNotes = (() => {
        const notes = [...preparedRuntimeConfig.notes];
        if (stdoutLogMode !== "raw") {
          notes.push(`Pi stdout run-log compaction mode: ${stdoutLogMode}`);
        }
        if (!resolvedInstructionsFilePath) return notes;
        if (instructionsReadFailed) {
          notes.push(
            `Configured instructionsFilePath ${resolvedInstructionsFilePath}, but file could not be read; continuing without injected instructions.`,
          );
          return notes;
        }
        notes.push(`Loaded agent instructions from ${resolvedInstructionsFilePath}`);
        notes.push(
          `Appended instructions + path directive to system prompt (relative references from ${instructionsFileDir}).`,
        );
        return notes;
      })();

      const buildArgs = (sessionFile: string, userPrompt: string): string[] => {
        const args: string[] = [];

        // Use JSON mode for structured output with print mode (non-interactive)
        args.push("--mode", "json");
        args.push("-p"); // Non-interactive mode: process prompt and exit

        // Use --append-system-prompt to extend Pi's default system prompt
        args.push("--append-system-prompt", renderedSystemPromptExtension);

        if (provider) args.push("--provider", provider);
        if (modelId) args.push("--model", modelId);
        if (thinking) args.push("--thinking", thinking);

        args.push("--tools", tools);
        args.push("--session", sessionFile);
        args.push("--skill", remoteSkillsDir ?? PI_AGENT_SKILLS_DIR);

        if (extraArgs.length > 0) args.push(...extraArgs);
        args.push("--extension", attributionExtensionPath);

        // Add the user prompt as the last argument
        args.push(userPrompt);

        return args;
      };

      const runAttempt = async (sessionFile: string) => {
        const attemptResumedSession = canResumeSession && sessionFile === sessionPath;
        await hydrateFreshSessionHandoff(ctx, { resumedSession: attemptResumedSession });
        const attemptSections = selectPaperclipPromptSections(context, {
          resumedSession: attemptResumedSession,
          includeCommunicationGuidance: false,
          includeExecutionContract: systemOwnsDefaultPolicy ? false : undefined,
        });
        const attemptBootstrapPrompt = !attemptResumedSession && bootstrapPromptTemplate.trim().length > 0
          ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
          : "";
        const attemptWakePrompt = attemptSections.wakePrompt;
        const attemptRenderedHeartbeatPrompt = attemptResumedSession && attemptWakePrompt.length > 0
          || isPaperclipRecoveryWakePayload(context.paperclipWake)
          || !hasCustomPromptTemplate
          ? ""
          : renderTemplate(promptTemplate, templateData);
        const attemptBaseUserPrompt = joinPromptSections([
          attemptBootstrapPrompt,
          attemptWakePrompt,
          attemptSections.taskContextNote,
          sessionHandoffNote,
          attemptRenderedHeartbeatPrompt,
        ]);
        const userPrompt = joinPromptSections([
          selectInitialCommunicationGuidance(context, { resumedSession: attemptResumedSession }),
          attemptBaseUserPrompt,
        ]);
        const promptMetrics = {
          systemPromptChars: renderedSystemPromptExtension.length,
          promptChars: userPrompt.length,
          bootstrapPromptChars: attemptBootstrapPrompt.length,
          wakePromptChars: attemptWakePrompt.length,
          taskContextChars: attemptSections.taskContextNote.length,
          sessionHandoffChars: sessionHandoffNote.length,
          heartbeatPromptChars: attemptRenderedHeartbeatPrompt.length,
        };
        const args = buildArgs(sessionFile, userPrompt);
        if (onMeta) {
          await onMeta({
            adapterType: "pi_local",
            command: resolvedCommand,
            cwd: effectiveExecutionCwd,
            commandNotes,
            commandArgs: args,
            env: loggedEnv,
            prompt: userPrompt,
            promptMetrics: { ...promptMetrics, promptChars: userPrompt.length },
            context,
          });
        }

        // Buffer stdout by lines to handle partial JSON chunks
        let stdoutBuffer = "";
        const compactStdoutLine = createPiStdoutCompactor(stdoutLogMode);
        // Compaction only affects the persisted run log; parsePiJsonl reads the unfiltered proc.stdout.
        const emitCompacted = async (line: string, suffix: string) => {
          const compacted = compactStdoutLine(line);
          if (compacted !== null) {
            await onLog("stdout", compacted + suffix);
          }
        };
        const bufferedOnLog = async (stream: "stdout" | "stderr", chunk: string) => {
          if (stream === "stderr") {
            // Pass stderr through immediately (not JSONL)
            await onLog(stream, chunk);
            return;
          }

          stdoutBuffer += chunk;
          const lines = stdoutBuffer.split("\n");
          // Keep the last (potentially incomplete) line in the buffer
          stdoutBuffer = lines.pop() || "";

          for (const line of lines) {
            if (line) {
              await emitCompacted(line, "\n");
            }
          }
        };

        const consumeAccounting = createPiJsonlParser();
        let hasAccounting = false;
        const accountingLog = createUsageCheckpointLog(bufferedOnLog, ctx.onUsage ?? (async () => {}), stdout => {
          hasAccounting = true;
          const parsed = consumeAccounting(stdout);
          return { usage: parsed.usage, usageBasis: "per_run", ...resolvePiBilling(parsed, provider, model, runtimeEnv), billingType: "unknown", complete: parsed.sawAgentEnd };
        });
        const proc = await runAdapterExecutionTargetProcess(runId, runtimeExecutionTarget, command, args, {
          onProcessStopped: providerStop.beginInvocation(),
          cwd,
          env: executionTargetIsRemote ? env : runtimeEnv,
          timeoutSec,
          graceSec,
          onSpawn,
          onRuntimeProgress: ctx.onRuntimeProgress,
          onLog: accountingLog,
          runLogTail: paperclipBridge?.runLogTail,
          settleRunDisposition: paperclipBridge?.settleRunDisposition,
        });
        await accountingLog.flush();

        // Flush any remaining buffer content
        if (stdoutBuffer) {
          await emitCompacted(stdoutBuffer, "");
        }

        // Display output is capped by the process transport. Keep accounting and the
        // provider/model that answered from the full stream, including when no
        // checkpoint callback is installed.
        const parsed = parsePiJsonl(proc.stdout);
        if (hasAccounting) {
          const retained = consumeAccounting("");
          parsed.usage = retained.usage;
          parsed.billedUsage = retained.billedUsage;
          parsed.sawAgentEnd = retained.sawAgentEnd;
          parsed.provider = retained.provider;
          parsed.model = retained.model;
        }
        return { proc, rawStderr: proc.stderr, parsed };
      };

      const toResult = (
        attempt: {
          proc: { exitCode: number | null; signal: string | null; timedOut: boolean; stdout: string; stderr: string; errorCode?: string | null };
          rawStderr: string;
          parsed: ParsedPiOutput;
        },
        clearSessionOnMissingSession = false,
      ): AdapterExecutionResult => {
        if (attempt.proc.timedOut) {
          return {
            exitCode: attempt.proc.exitCode,
            signal: attempt.proc.signal,
            timedOut: true,
            usageComplete: attempt.parsed.sawAgentEnd,
          usage: attempt.parsed.usage, usageBasis: "per_run", ...resolvePiBilling(attempt.parsed, provider, model, runtimeEnv), billingType: "unknown",
            errorMessage: `Timed out after ${timeoutSec}s`,
            clearSession: clearSessionOnMissingSession,
          };
        }

        const resolvedSessionId = clearSessionOnMissingSession ? null : sessionPath;
        const resolvedSessionParams = resolvedSessionId
          ? {
              sessionId: resolvedSessionId,
              cwd: effectiveExecutionCwd,
              ...(workspaceId ? { workspaceId } : {}),
              ...(workspaceRepoUrl ? { repoUrl: workspaceRepoUrl } : {}),
              ...(workspaceRepoRef ? { repoRef: workspaceRepoRef } : {}),
              ...(executionTargetIsRemote
                ? {
                    remoteExecution: adapterExecutionTargetSessionIdentity(runtimeExecutionTarget),
                  }
                : {}),
            }
          : null;

        const stderrLine = firstNonEmptyLine(attempt.proc.stderr);
        const rawExitCode = attempt.proc.exitCode;
        const parsedError = attempt.parsed.errors.find((error) => error.trim().length > 0) ?? "";
        const effectiveExitCode = (rawExitCode ?? 0) === 0 && parsedError ? 1 : rawExitCode;
        const fallbackErrorMessage = parsedError || stderrLine || `Pi exited with code ${rawExitCode ?? -1}`;

        return {
          exitCode: effectiveExitCode,
          signal: attempt.proc.signal,
          timedOut: false,
          usageComplete: attempt.parsed.sawAgentEnd,
        usageBasis: "per_run",
          errorMessage: (effectiveExitCode ?? 0) === 0 ? null : fallbackErrorMessage,
          // Forward the transport-level error code from the run-disposition seam.
          // A lost duplex control channel surfaces the typed `duplex_channel_lost`
          // code; every other result carries no code here.
          errorCode: attempt.proc.errorCode ?? null,
          usage: {
            inputTokens: attempt.parsed.usage.inputTokens,
            outputTokens: attempt.parsed.usage.outputTokens,
            cachedInputTokens: attempt.parsed.usage.cachedInputTokens,
          },
          sessionId: resolvedSessionId,
          sessionParams: resolvedSessionParams,
          sessionDisplayId: resolvedSessionId,
          // A fallback-capable CLI can answer with another provider/model than configured;
          // record the one that answered and split cost per provider/model that billed it.
          ...resolvePiBilling(attempt.parsed, provider, model, runtimeEnv),
          billingType: "unknown",
          resultJson: {
            stdout: attempt.proc.stdout,
            stderr: attempt.proc.stderr,
          },
          summary: attempt.parsed.finalMessage ?? attempt.parsed.messages.join("\n\n").trim(),
          clearSession: Boolean(clearSessionOnMissingSession),
        };
      };

      const initial = await runAttempt(sessionPath);
      const initialFailed =
        !initial.proc.timedOut && ((initial.proc.exitCode ?? 0) !== 0 || initial.parsed.errors.length > 0);

      if (
        canResumeSession &&
        initialFailed &&
        isPiUnknownSessionError(initial.proc.stdout, initial.rawStderr)
      ) {
        await onLog(
          "stdout",
          `[paperclip] Pi session "${runtimeSessionId}" is unavailable; retrying with a fresh session.\n`,
        );
        const newSessionPath = executionTargetIsRemote && remoteSessionRootDir
          ? buildRemoteSessionPath(remoteSessionRootDir, agent.id, new Date().toISOString())
          : buildSessionPath(agent.id, new Date().toISOString());
        if (executionTargetIsRemote) {
          await ensureAdapterExecutionTargetFile(runId, executionTarget, newSessionPath, {
            cwd,
            env,
            timeoutSec: 15,
            graceSec: 5,
            onLog,
          });
        } else {
          try {
            await fs.writeFile(newSessionPath, "", { flag: "wx" });
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
              throw err;
            }
          }
        }
        const retry = await runAttempt(newSessionPath);
        return toResult(retry, true);
      }

      return toResult(initial);
    } finally {
      try {
        await providerStop.collectBeforeRestore();
      } finally {
        await Promise.all([
          paperclipBridge?.stop(),
          restoreRemoteWorkspace?.(),
          localSkillsDir ? fs.rm(path.dirname(localSkillsDir), { recursive: true, force: true }).catch(() => undefined) : Promise.resolve(),
        ]);
      }
    }
  } finally {
    await Promise.all([preparedRuntimeConfig.cleanup(), attributionExtension?.cleanup()]);
  }
}
