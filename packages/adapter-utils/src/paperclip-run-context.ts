import {
  asString,
  buildPaperclipEnv,
  buildRuntimeToolsEnv,
  parseObject,
  readPaperclipIssueWorkModeFromContext,
  refreshPaperclipWorkspaceEnvForExecution,
} from "./server-utils.js";
import type { AdapterExecutionContext } from "./types.js";

export interface PaperclipWorkspaceContext {
  workspaceCwd: string;
  source: string;
  strategy: string;
  workspaceId: string | null;
  repoUrl: string | null;
  repoRef: string | null;
  branch: string | null;
  worktreePath: string | null;
  agentHome: string | null;
  hints: Array<Record<string, unknown>>;
  effectiveWorkspaceCwd: string;
  cwd: string;
}

export function resolvePaperclipWorkspaceContext(
  config: Record<string, unknown>,
  context: Record<string, unknown>,
): PaperclipWorkspaceContext {
  const workspace = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspace.cwd, "");
  const source = asString(workspace.source, "");
  const configuredCwd = asString(config.cwd, "");
  const effectiveWorkspaceCwd =
    source === "agent_home" && configuredCwd.length > 0 ? "" : workspaceCwd;
  return {
    workspaceCwd,
    source,
    strategy: asString(workspace.strategy, ""),
    workspaceId: asString(workspace.workspaceId, "") || null,
    repoUrl: asString(workspace.repoUrl, "") || null,
    repoRef: asString(workspace.repoRef, "") || null,
    branch: asString(workspace.branchName, "") || null,
    worktreePath: asString(workspace.worktreePath, "") || null,
    agentHome: asString(workspace.agentHome, "") || null,
    hints: Array.isArray(context.paperclipWorkspaces)
      ? context.paperclipWorkspaces.filter(
          (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
        )
      : [],
    effectiveWorkspaceCwd,
    cwd: effectiveWorkspaceCwd || configuredCwd || process.cwd(),
  };
}

export function hasNonEmptyEnvValue(
  env: Record<string, string | undefined>,
  key: string,
): boolean {
  const raw = env[key];
  return typeof raw === "string" && raw.trim().length > 0;
}

function firstNonBlankString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

export function buildPaperclipWakeEnv(context: Record<string, unknown>): Record<string, string> {
  const env: Record<string, string> = {};
  const assign = (key: string, value: string | null) => {
    if (value) env[key] = value;
  };
  assign("PAPERCLIP_TASK_ID", firstNonBlankString(context.taskId, context.issueId));
  assign("PAPERCLIP_ISSUE_WORK_MODE", readPaperclipIssueWorkModeFromContext(context));
  assign("PAPERCLIP_WAKE_REASON", firstNonBlankString(context.wakeReason));
  assign("PAPERCLIP_WAKE_COMMENT_ID", firstNonBlankString(context.wakeCommentId, context.commentId));
  assign("PAPERCLIP_APPROVAL_ID", firstNonBlankString(context.approvalId));
  assign("PAPERCLIP_APPROVAL_STATUS", firstNonBlankString(context.approvalStatus));
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  if (linkedIssueIds.length > 0) env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
  return env;
}

function readRecordList(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    : [];
}

export interface PaperclipRunEnv {
  env: Record<string, string>;
  refreshWorkspace(executionCwd: string): void;
}

export function createPaperclipRunEnv(input: {
  ctx: Pick<
    AdapterExecutionContext,
    "runId" | "agent" | "agentIdentity" | "runtimeTools" | "authToken" | "context" | "config"
  >;
  workspace: PaperclipWorkspaceContext;
  executionTargetIsRemote: boolean;
  executionCwd: string;
}): PaperclipRunEnv {
  const { ctx, workspace } = input;
  const env: Record<string, string> = {
    ...buildPaperclipEnv(ctx.agent, ctx.agentIdentity),
    ...buildRuntimeToolsEnv(ctx.runtimeTools),
    PAPERCLIP_RUN_ID: ctx.runId,
    ...buildPaperclipWakeEnv(ctx.context),
  };
  const runtimeServiceIntents = readRecordList(ctx.context.paperclipRuntimeServiceIntents);
  if (runtimeServiceIntents.length > 0) {
    env.PAPERCLIP_RUNTIME_SERVICE_INTENTS_JSON = JSON.stringify(runtimeServiceIntents);
  }
  const runtimeServices = readRecordList(ctx.context.paperclipRuntimeServices);
  if (runtimeServices.length > 0) env.PAPERCLIP_RUNTIME_SERVICES_JSON = JSON.stringify(runtimeServices);
  const runtimePrimaryUrl = asString(ctx.context.paperclipRuntimePrimaryUrl, "");
  if (runtimePrimaryUrl) env.PAPERCLIP_RUNTIME_PRIMARY_URL = runtimePrimaryUrl;
  if (ctx.authToken) env.PAPERCLIP_API_KEY = ctx.authToken;

  const envConfig = parseObject(ctx.config.env);
  const refreshWorkspace = (executionCwd: string) => {
    refreshPaperclipWorkspaceEnvForExecution({
      env,
      envConfig,
      workspaceCwd: workspace.effectiveWorkspaceCwd,
      workspaceSource: workspace.source,
      workspaceStrategy: workspace.strategy,
      workspaceId: workspace.workspaceId,
      workspaceRepoUrl: workspace.repoUrl,
      workspaceRepoRef: workspace.repoRef,
      workspaceBranch: workspace.branch,
      workspaceWorktreePath: workspace.worktreePath,
      workspaceHints: workspace.hints,
      agentHome: workspace.agentHome,
      executionTargetIsRemote: input.executionTargetIsRemote,
      executionCwd,
    });
  };
  refreshWorkspace(input.executionCwd);
  return { env, refreshWorkspace };
}

export function renderPaperclipEnvNote(env: Record<string, string>): string {
  const paperclipKeys = Object.keys(env)
    .filter((key) => key.startsWith("PAPERCLIP_"))
    .sort();
  if (paperclipKeys.length === 0) return "";
  return [
    "Paperclip runtime note:",
    `The following PAPERCLIP_* environment variables are available in this run: ${paperclipKeys.join(", ")}`,
    "Do not assume these variables are missing without checking your shell environment.",
    "",
    "",
  ].join("\n");
}

export function renderPaperclipApiAccessNote(env: Record<string, string>): string {
  if (!hasNonEmptyEnvValue(env, "PAPERCLIP_API_URL") || !hasNonEmptyEnvValue(env, "PAPERCLIP_API_KEY")) return "";
  return [
    "Paperclip API access note:",
    "Use shell commands with curl to make Paperclip API requests when needed.",
    "Include X-Paperclip-Run-Id on mutating requests.",
    "",
    "",
  ].join("\n");
}
