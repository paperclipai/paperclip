import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { loadAgentInstructions, type AgentInstructions } from "@paperclipai/adapter-utils/agent-instructions";
import {
  adapterExecutionTargetDuplexObservabilityRecorder,
  adapterExecutionTargetEnablesSandboxDuplexBridge,
  adapterExecutionTargetIsRemote,
  adapterExecutionTargetRemoteCwd,
  adapterExecutionTargetSessionIdentity,
  adapterExecutionTargetUsesManagedHome,
  adapterExecutionTargetUsesPaperclipBridge,
  describeAdapterExecutionTarget,
  ensureAdapterExecutionTargetCommandResolvable,
  ensureAdapterExecutionTargetLocalWorkspace,
  ensureAdapterExecutionTargetRuntimeCommandInstalled,
  overrideAdapterExecutionTargetRemoteCwd,
  prepareAdapterExecutionTargetRuntime,
  readAdapterExecutionTarget,
  resolveAdapterExecutionTargetCommandForLogs,
  resolveAdapterExecutionTargetTimeoutSec,
  runAdapterExecutionTargetProcess,
  startAdapterExecutionTargetPaperclipBridge,
} from "@paperclipai/adapter-utils/execution-target";
import {
  createPaperclipRunEnv,
  renderPaperclipApiAccessNote,
  renderPaperclipEnvNote,
  resolvePaperclipWorkspaceContext,
} from "@paperclipai/adapter-utils/paperclip-run-context";
import { buildPaperclipRunPrompt } from "@paperclipai/adapter-utils/paperclip-run-prompt";
import { createProviderStoppedBoundary } from "@paperclipai/adapter-utils/provider-stopped-boundary";
import { createRuntimeEventForwardingLog } from "@paperclipai/adapter-utils/runtime-event-log";
import {
  asNumber,
  asString,
  buildInvocationEnvForLogs,
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
  hydrateFreshSessionHandoff,
} from "@paperclipai/adapter-utils/server-utils";
import { decideSavedSessionResume } from "@paperclipai/adapter-utils/session-resume";
import { linkDesiredSkills } from "@paperclipai/adapter-utils/skills-dir";
import { COPILOT_REASONING_EFFORTS, SANDBOX_INSTALL_COMMAND, resolveCopilotReasoningEffort } from "../index.js";
import { buildCopilotArgs, readCopilotAllowAll, readCopilotExtraArgs } from "./copilot-args.js";
import {
  buildCopilotHeadlessEnv,
  buildCopilotRuntimeEnv,
  buildCopilotSkillsEnv,
  resolveCopilotBilling,
} from "./env.js";
import { extractCopilotRuntimeEvents, isCopilotSessionUnrecoverableError, parseCopilotJsonl } from "./parse.js";
import { buildCopilotRunResult } from "./run-result.js";
import { savedSessionUsage } from "./session.js";
import { readCopilotSkills } from "./skills.js";
import { parseCopilotUsageFile } from "./usage.js";
import { createCopilotUsageFile } from "./usage-file.js";

const REMOTE_FALLBACK_RUNTIME_DIR = "/tmp";

interface StagedSkills {
  dir: string | null;
  count: number;
}

async function stageDesiredSkills(runDir: string, config: Record<string, unknown>): Promise<StagedSkills> {
  const { entries, desiredKeys } = await readCopilotSkills(config);
  if (desiredKeys.length === 0) return { dir: null, count: 0 };
  const dir = path.join(runDir, "skills");
  const linked = await linkDesiredSkills({ targetDir: dir, entries, desiredKeys });
  return linked.length > 0 ? { dir, count: linked.length } : { dir: null, count: 0 };
}

function describeInvocation(input: {
  effort: string;
  allowAll: boolean;
  skillsDir: string | null;
  skillCount: number;
  addDirs: readonly string[];
  droppedExtraArgs: readonly string[];
  instructions: AgentInstructions;
}): string[] {
  const notes = [
    "Prompt is passed to Copilot on stdin, so it is not limited by the argument size.",
    input.allowAll
      ? "Added --output-format json --stream off --allow-all --no-ask-user for structured, unattended output."
      : "Added --output-format json --stream off --no-ask-user for structured, unattended output. --allow-all is off because dangerouslySkipPermissions is false, so Copilot refuses every tool call that extraArgs do not pre-approve.",
    "Set headless env (NO_COLOR=1, COPILOT_AUTO_UPDATE=false) so output stays parseable and no update starts mid-run.",
    "Added --usage-output-file because Copilot's event stream carries no token counts.",
  ];
  if (input.effort.trim() && !resolveCopilotReasoningEffort(input.effort)) {
    notes.push(
      `Ignored reasoning effort "${input.effort}"; Copilot accepts ${COPILOT_REASONING_EFFORTS.join(", ")}.`,
    );
  }
  if (input.skillsDir) {
    notes.push(`Loading ${input.skillCount} desired skill(s) via COPILOT_SKILLS_DIRS=${input.skillsDir}.`);
  }
  for (const dir of input.addDirs) {
    notes.push(`Added --add-dir ${dir} so sibling instruction files are readable.`);
  }
  if (input.droppedExtraArgs.length > 0) {
    notes.push(
      `Ignored extra arguments owned by the adapter: ${input.droppedExtraArgs.join(", ")}.`,
    );
  }
  const { filePath, dir, prefix } = input.instructions;
  if (filePath) {
    notes.push(
      prefix
        ? `Loaded agent instructions from ${filePath} and prepended them to the prompt (relative references resolve from ${dir}).`
        : `Configured instructionsFilePath ${filePath}, but the file could not be read; continuing without injected instructions.`,
    );
  }
  return notes;
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const providerStop = createProviderStoppedBoundary(ctx.onProviderStopped);
  const { runId, agent, runtime, config, context, onLog, onMeta, onEvent, onSpawn } = ctx;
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
  const command = asString(config.command, "copilot");
  const model = asString(config.model, "").trim();
  const effort = asString(config.effort, "");

  const workspace = resolvePaperclipWorkspaceContext(config, context);
  const cwd = workspace.cwd;
  let effectiveExecutionCwd = adapterExecutionTargetRemoteCwd(executionTarget, cwd);
  await ensureAdapterExecutionTargetLocalWorkspace(executionTarget, cwd);

  const paperclipEnv = createPaperclipRunEnv({
    ctx,
    workspace,
    executionTargetIsRemote,
    executionCwd: effectiveExecutionCwd,
  });
  const env = paperclipEnv.env;
  const runtimeEnv = buildCopilotRuntimeEnv(env);
  const cliEnv = executionTargetIsRemote ? env : runtimeEnv;
  const billing = resolveCopilotBilling(cliEnv);
  const timeoutSec = resolveAdapterExecutionTargetTimeoutSec(executionTarget, asNumber(config.timeoutSec, 0));
  const graceSec = asNumber(config.graceSec, 20);

  await ensureAdapterExecutionTargetRuntimeCommandInstalled({
    runId,
    target: executionTarget,
    installCommand: ctx.runtimeCommandSpec?.installCommand,
    detectCommand: ctx.runtimeCommandSpec?.detectCommand,
    cwd,
    env: runtimeEnv,
    timeoutSec,
    graceSec,
    onLog,
  });
  await ensureAdapterExecutionTargetCommandResolvable(command, executionTarget, cwd, runtimeEnv, {
    installCommand: SANDBOX_INSTALL_COMMAND,
    timeoutSec,
  });
  const resolvedCommand = await resolveAdapterExecutionTargetCommandForLogs(command, executionTarget, cwd, runtimeEnv);
  const { args: extraArgs, dropped: droppedExtraArgs } = readCopilotExtraArgs(config);
  const allowAll = readCopilotAllowAll(config);

  let restoreRemoteWorkspace: (() => Promise<void>) | null = null;
  let remoteRuntimeRootDir: string | null = null;
  let paperclipBridge: Awaited<ReturnType<typeof startAdapterExecutionTargetPaperclipBridge>> = null;
  let createdScratchDir: string | null = null;

  try {
    const scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-copilot-run-"));
    createdScratchDir = scratchDir;
    const stagedSkills = await stageDesiredSkills(scratchDir, config);
    let skillsDir = stagedSkills.dir;

    if (executionTargetIsRemote) {
      await onLog(
        "stdout",
        `[paperclip] Syncing workspace and Copilot runtime assets to ${describeAdapterExecutionTarget(executionTarget)}.\n`,
      );
      const prepared = await prepareAdapterExecutionTargetRuntime({
        runId,
        target: executionTarget,
        adapterKey: "copilot",
        timeoutSec,
        workspaceLocalDir: cwd,
        installCommand: SANDBOX_INSTALL_COMMAND,
        detectCommand: command,
        onProgress: (line) => onLog("stdout", line),
        onRuntimeProgress: ctx.onRuntimeProgress,
        assets: stagedSkills.dir ? [{ key: "skills", localDir: stagedSkills.dir, followSymlinks: true }] : [],
      });
      restoreRemoteWorkspace = () => prepared.restoreWorkspace((line) => onLog("stdout", line));
      effectiveExecutionCwd = prepared.workspaceRemoteDir ?? effectiveExecutionCwd;
      paperclipEnv.refreshWorkspace(effectiveExecutionCwd);
      remoteRuntimeRootDir = prepared.runtimeRootDir;
      if (adapterExecutionTargetUsesManagedHome(executionTarget) && remoteRuntimeRootDir) {
        env.HOME = remoteRuntimeRootDir;
      }
      if (stagedSkills.dir) {
        skillsDir = prepared.assetDirs.skills ?? null;
        if (!skillsDir) {
          await onLog("stderr", "[paperclip] Copilot skills were staged but not uploaded to the remote target; running without them.\n");
        }
      }
    }

    const runtimeExecutionTarget = overrideAdapterExecutionTargetRemoteCwd(executionTarget, effectiveExecutionCwd);
    if (executionTargetIsRemote && adapterExecutionTargetUsesPaperclipBridge(executionTarget)) {
      paperclipBridge = await startAdapterExecutionTargetPaperclipBridge({
        runId,
        target: runtimeExecutionTarget,
        enableSandboxDuplexBridge: adapterExecutionTargetEnablesSandboxDuplexBridge(runtimeExecutionTarget),
        duplexObservabilityRecorder: adapterExecutionTargetDuplexObservabilityRecorder(runtimeExecutionTarget),
        runtimeRootDir: remoteRuntimeRootDir,
        adapterKey: "copilot",
        timeoutSec,
        hostApiToken: env.PAPERCLIP_API_KEY,
        onLog,
      });
      if (paperclipBridge) Object.assign(env, paperclipBridge.env);
    }

    const skills = buildCopilotSkillsEnv(skillsDir, cliEnv.COPILOT_SKILLS_DIRS);
    if (skills.warning) {
      await onLog("stderr", `[paperclip] ${skills.warning}\n`);
    } else if (skillsDir) {
      await onLog(
        "stderr",
        `[paperclip] Prepared ${stagedSkills.count} Copilot skill(s) for COPILOT_SKILLS_DIRS delivery.\n`,
      );
    }

    const savedSession = decideSavedSessionResume({
      runtime,
      executionCwd: effectiveExecutionCwd,
      executionTarget: runtimeExecutionTarget,
      adapterLabel: "Copilot",
    });
    if (savedSession.notice) await onLog("stdout", savedSession.notice);
    const sessionId = savedSession.sessionId;
    const usageBefore = sessionId ? savedSessionUsage(runtime.sessionParams) : null;

    const instructions = await loadAgentInstructions(config.instructionsFilePath, onLog);
    const addDirs = !executionTargetIsRemote && instructions.filePath ? [path.dirname(instructions.filePath)] : [];
    const commandNotes = describeInvocation({
      effort,
      allowAll,
      skillsDir: skills.warning ? null : skillsDir,
      skillCount: stagedSkills.count,
      addDirs,
      droppedExtraArgs,
      instructions,
    });

    const templateData = {
      agentId: agent.id,
      companyId: agent.companyId,
      runId,
      company: { id: agent.companyId },
      agent,
      run: { id: runId, source: "on_demand" },
      context,
    };
    const sessionScope = {
      cwd: effectiveExecutionCwd,
      workspaceId: workspace.workspaceId,
      repoUrl: workspace.repoUrl,
      repoRef: workspace.repoRef,
      remoteExecution: executionTargetIsRemote ? adapterExecutionTargetSessionIdentity(runtimeExecutionTarget) : null,
    };

    const runAttempt = async (resumeSessionId: string | null, attempt: number) => {
      await hydrateFreshSessionHandoff(ctx, { resumedSession: Boolean(resumeSessionId) });
      const { prompt, metrics } = buildPaperclipRunPrompt({
        context,
        resumedSession: Boolean(resumeSessionId),
        templateData,
        promptTemplate,
        bootstrapPromptTemplate: asString(config.bootstrapPromptTemplate, ""),
        instructionsPrefix: instructions.prefix,
        runtimeNotes: [renderPaperclipEnvNote(env), renderPaperclipApiAccessNote(env)],
      });
      const usageFile = createCopilotUsageFile({
        runId,
        attempt,
        target: runtimeExecutionTarget,
        localDir: scratchDir,
        remoteDir: remoteRuntimeRootDir ?? REMOTE_FALLBACK_RUNTIME_DIR,
        remoteCwd: effectiveExecutionCwd,
      });
      const args = buildCopilotArgs({
        model,
        effort,
        resumeSessionId,
        usageOutputFile: usageFile.path,
        addDirs,
        extraArgs,
        allowAll,
      });
      const invocationEnv = { ...buildCopilotHeadlessEnv(env), ...skills.env };
      if (onMeta) {
        await onMeta({
          adapterType: "copilot_local",
          command: resolvedCommand,
          cwd: effectiveExecutionCwd,
          commandNotes,
          commandArgs: args,
          env: buildInvocationEnvForLogs(invocationEnv, {
            runtimeEnv,
            includeRuntimeKeys: ["HOME"],
            resolvedCommand,
          }),
          prompt,
          promptMetrics: metrics,
          context,
        });
      }

      const eventForwarder = createRuntimeEventForwardingLog(onLog, onEvent, extractCopilotRuntimeEvents);
      try {
        const proc = await runAdapterExecutionTargetProcess(runId, runtimeExecutionTarget, command, args, {
          stdin: prompt,
          onProcessStopped: providerStop.beginInvocation(),
          cwd,
          env: invocationEnv,
          timeoutSec,
          graceSec,
          onSpawn,
          onRuntimeProgress: ctx.onRuntimeProgress,
          onLog: eventForwarder.log,
          runLogTail: paperclipBridge?.runLogTail,
          settleRunDisposition: paperclipBridge?.settleRunDisposition,
        });
        await eventForwarder.flush();
        const rawUsage = await usageFile.read();
        return {
          proc,
          parsed: parseCopilotJsonl(proc.stdout),
          usage: rawUsage ? parseCopilotUsageFile(rawUsage) : null,
        };
      } finally {
        await usageFile.remove();
      }
    };

    const toResult = (
      attempt: Awaited<ReturnType<typeof runAttempt>>,
      resumedSessionId: string | null,
      afterStaleResume: boolean,
    ): AdapterExecutionResult =>
      buildCopilotRunResult({
        proc: attempt.proc,
        parsed: attempt.parsed,
        usage: attempt.usage,
        usageBefore,
        resumedSessionId,
        afterStaleResume,
        configuredModel: model,
        billing,
        timeoutSec,
        session: sessionScope,
      });

    const initial = await runAttempt(sessionId, 1);
    if (
      sessionId &&
      !initial.proc.timedOut &&
      (initial.proc.exitCode ?? 0) !== 0 &&
      isCopilotSessionUnrecoverableError(initial.proc.stdout, initial.proc.stderr)
    ) {
      await onLog(
        "stdout",
        `[paperclip] Copilot resume session "${sessionId}" is unavailable; retrying with a fresh session.\n`,
      );
      return toResult(await runAttempt(null, 2), null, true);
    }
    return toResult(initial, sessionId, false);
  } finally {
    try {
      await providerStop.collectBeforeRestore();
    } finally {
      await Promise.all([
        paperclipBridge?.stop(),
        restoreRemoteWorkspace?.(),
        createdScratchDir ? fs.rm(createdScratchDir, { recursive: true, force: true }).catch(() => undefined) : undefined,
      ]);
    }
  }
}
