import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readInstructionsFile } from "@paperclipai/adapter-utils/folder-files";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE,
  asNumber,
  asString,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  ensureAbsoluteDirectory,
  hydrateFreshSessionHandoff,
  isPaperclipRecoveryWakePayload,
  joinPromptSections,
  parseObject,
  readPaperclipIssueWorkModeFromContext,
  redactEnvForLogs,
  refreshPaperclipWorkspaceEnvForExecution,
  renderTemplate,
  runChildProcess,
  selectInitialCommunicationGuidance,
  selectPaperclipPromptSections,
} from "@paperclipai/adapter-utils/server-utils";
import {
  buildVibeCliArgs,
  ensureVibeHomeDir,
  resolveVibeApprovalPolicy,
  resolveVibeCommand,
  resolveVibeHome,
  resolveVibeModel,
  resolveVibeThinking,
} from "./config.js";
import { createVibeStreamParser, isVibeUnknownSessionError, parseVibeExport, type VibeExportSummary } from "./parse.js";
import { ensureVibeSkillsLinked } from "./skills.js";

function selectErrorLine(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const errorLine = lines.find((line) => line.startsWith("Error:"));
  return errorLine ?? lines[lines.length - 1] ?? "";
}

interface VibeAttempt {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  summary: VibeExportSummary | null;
  stream: ReturnType<typeof createVibeStreamParser>;
  attemptedSessionId: string | null;
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken } = ctx;
  const command = resolveVibeCommand(config);
  const vibeHome = resolveVibeHome(config, agent.companyId, agent.id);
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
  const cwd = workspaceCwd || asString(config.cwd, "").trim() || process.cwd();
  const model = resolveVibeModel(config);
  const thinking = resolveVibeThinking(config);
  const approvalPolicy = resolveVibeApprovalPolicy(config);
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 20);

  try {
    await ensureAbsoluteDirectory(cwd);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: `Vibe cannot start: ${reason}`,
      model,
    };
  }

  await ensureVibeHomeDir(vibeHome);
  await ensureVibeSkillsLinked(config, agent.companyId, agent.id, onLog);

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
    workspaceCwd,
    workspaceSource,
    workspaceId,
    workspaceRepoUrl,
    workspaceRepoRef,
    workspaceHints,
    agentHome,
    executionTargetIsRemote: false,
    executionCwd: cwd,
  });
  if (authToken) env.PAPERCLIP_API_KEY = authToken;
  env.VIBE_HOME = vibeHome;

  const promptTemplate = asString(
    config.promptTemplate,
    context.conversationMode === true
      ? DEFAULT_PAPERCLIP_CONVERSATION_PROMPT_TEMPLATE
      : DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  );
  const templateData = {
    agentId: agent.id,
    companyId: agent.companyId,
    runId,
    company: { id: agent.companyId },
    agent,
    run: { id: runId, source: "on_demand" },
    context,
  };

  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const resolvedInstructionsFilePath = instructionsFilePath
    ? path.resolve(cwd, instructionsFilePath)
    : "";
  const instructionsDir = resolvedInstructionsFilePath ? `${path.dirname(resolvedInstructionsFilePath)}/` : "";
  let instructionsPrefix = "";
  if (resolvedInstructionsFilePath) {
    try {
      const instructionsContents = await readInstructionsFile(ctx, resolvedInstructionsFilePath);
      instructionsPrefix =
        `${instructionsContents}\n\n` +
        `The above agent instructions were loaded from ${resolvedInstructionsFilePath}. ` +
        `Resolve any relative file references from ${instructionsDir}.\n\n`;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await onLog(
        "stdout",
        `[paperclip] Warning: could not read agent instructions file "${resolvedInstructionsFilePath}": ${reason}\n`,
      );
    }
  }

  const runtimeSessionParams = parseObject(runtime.sessionParams);
  const storedSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "").trim();
  const storedCwd = asString(runtimeSessionParams.cwd, "").trim();
  const storedVibeHome = asString(runtimeSessionParams.vibeHome, "").trim();
  const canResumeSession =
    storedSessionId.length > 0 &&
    (storedCwd.length === 0 || path.resolve(storedCwd) === path.resolve(cwd)) &&
    (storedVibeHome.length === 0 || path.resolve(storedVibeHome) === path.resolve(vibeHome));

  if (storedSessionId && !canResumeSession) {
    await onLog(
      "stdout",
      `[paperclip] Vibe session "${storedSessionId}" belongs to a different cwd or VIBE_HOME and will not be resumed. Starting a fresh session.\n`,
    );
  }

  const buildPrompt = (resumedSession: boolean): string => {
    const { taskContextNote, wakePrompt } = selectPaperclipPromptSections(context, {
      resumedSession,
      includeCommunicationGuidance: false,
    });
    const shouldUseResumeDeltaPrompt = resumedSession && wakePrompt.length > 0;
    const renderedPrompt = shouldUseResumeDeltaPrompt || isPaperclipRecoveryWakePayload(context.paperclipWake)
      ? ""
      : renderTemplate(promptTemplate, templateData);
    const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
    return joinPromptSections([
      selectInitialCommunicationGuidance(context, { resumedSession }),
      instructionsPrefix,
      wakePrompt,
      taskContextNote,
      sessionHandoffNote,
      renderedPrompt,
    ]);
  };

  const runAttempt = async (resumeSessionId: string | null): Promise<VibeAttempt> => {
    const attemptedSessionId = resumeSessionId ?? crypto.randomUUID();
    const resumedSession = resumeSessionId !== null;
    const runDir = await fs.mkdtemp(path.join(os.tmpdir(), `vibe-local-${runId}-`));
    try {
      await hydrateFreshSessionHandoff(ctx, { resumedSession });
      const prompt = buildPrompt(resumedSession);
      const promptFilePath = path.join(runDir, "prompt.md");
      await fs.writeFile(promptFilePath, prompt, { encoding: "utf8", mode: 0o600 });
      const args = buildVibeCliArgs({
        promptFilePath,
        cwd,
        outputDir: runDir,
        model,
        thinking,
        approvalPolicy,
        resumeSessionId,
        sessionId: resumeSessionId ? null : attemptedSessionId,
      });
      if (onMeta) {
        await onMeta({
          adapterType: "vibe_local",
          command,
          cwd,
          commandArgs: args,
          env: redactEnvForLogs(env),
          prompt,
        });
      }
      const proc = await runChildProcess(runId, command, args, {
        cwd,
        env,
        timeoutSec,
        graceSec,
        onLog,
        onSpawn,
      });
      let summary: VibeExportSummary | null = null;
      try {
        summary = parseVibeExport(await fs.readFile(path.join(runDir, "export.json"), "utf8"));
      } catch {
        summary = null;
      }
      const stream = createVibeStreamParser();
      for (const line of proc.stdout.split(/\r?\n/)) {
        stream.parseLine(line);
      }
      return {
        exitCode: proc.exitCode,
        signal: proc.signal,
        timedOut: proc.timedOut,
        stdout: proc.stdout,
        stderr: proc.stderr,
        summary,
        stream,
        attemptedSessionId,
      };
    } finally {
      await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  const toResult = (attempt: VibeAttempt, clearSessionOnMissingSession: boolean): AdapterExecutionResult => {
    const observedSessionId = attempt.summary?.sessionId ?? attempt.stream.state.sessionId ?? null;
    const completedSessionId = attempt.exitCode === 0 ? attempt.attemptedSessionId : null;
    const resolvedSessionId = clearSessionOnMissingSession
      ? observedSessionId ?? completedSessionId
      : observedSessionId ?? completedSessionId ?? (canResumeSession ? storedSessionId : null);
    const stderrLine = selectErrorLine(attempt.stderr);
    const errorMessage = attempt.timedOut
      ? `Timed out after ${timeoutSec}s`
      : attempt.exitCode !== 0 && attempt.exitCode !== null
        ? stderrLine || `Vibe exited with code ${attempt.exitCode}`
        : null;
    const result: AdapterExecutionResult = {
      exitCode: attempt.exitCode,
      signal: attempt.signal,
      timedOut: attempt.timedOut,
      errorMessage,
      usage: attempt.summary
        ? {
            inputTokens: attempt.summary.usage.inputTokens,
            outputTokens: attempt.summary.usage.outputTokens,
            cachedInputTokens: attempt.summary.usage.cachedInputTokens,
          }
        : undefined,
      usageBasis: attempt.summary ? "per_run" : null,
      costUsd: attempt.summary?.costUsd ?? null,
      sessionId: resolvedSessionId,
      sessionParams: resolvedSessionId
        ? { sessionId: resolvedSessionId, cwd, vibeHome }
        : null,
      sessionDisplayId: resolvedSessionId,
      model,
      summary: attempt.stream.state.lastAssistantText,
      clearSession: Boolean(clearSessionOnMissingSession && !resolvedSessionId),
    };
    const resultJson: Record<string, unknown> = {};
    if (attempt.summary?.outcome) resultJson.outcome = attempt.summary.outcome;
    if (attempt.summary?.stopReason) resultJson.stopReason = attempt.summary.stopReason;
    if (attempt.stream.state.approvalsDenied > 0) {
      resultJson.approvalsDenied = attempt.stream.state.approvalsDenied;
    }
    if (Object.keys(resultJson).length > 0) result.resultJson = resultJson;
    return result;
  };

  let initial: VibeAttempt;
  try {
    initial = await runAttempt(canResumeSession ? storedSessionId : null);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await onLog("stderr", `[paperclip] Vibe cannot start: ${reason}\n`);
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: `Vibe cannot start: ${reason}`,
      model,
    };
  }
  const resumeFailed =
    canResumeSession &&
    !initial.timedOut &&
    initial.exitCode !== 0 &&
    isVibeUnknownSessionError(initial.stdout, initial.stderr);
  if (resumeFailed) {
    await onLog(
      "stdout",
      `[paperclip] Vibe session "${storedSessionId}" is unknown; retrying with a fresh session.\n`,
    );
    const retry = await runAttempt(null);
    return toResult(retry, true);
  }
  return toResult(initial, false);
}
