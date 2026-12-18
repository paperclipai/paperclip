import { managedSandboxRequired } from "./managed-sandbox-host-floor.js";
import { agents, environments, executionWorkspaces, issues, projects, projectWorkspaces, type Db } from "@paperclipai/db";
import { LEGACY_CLAUDE_CLI_VERSION_ERROR_MARKER } from "@paperclipai/adapter-claude-local";
import { agentHarnessType, envBindingSchema, reconcileTaskOverrideHarness } from "@paperclipai/shared";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { parseObject } from "../adapters/utils.js";
import { mergeExecutionEnv, readRoutineExecutionEnvironments } from "./execution-environment-bindings.js";
import {
  buildExecutionWorkspaceAdapterConfig,
  parseIssueAssigneeAdapterOverridesForHarness,
  parseIssueExecutionWorkspaceSettings,
  resolveExecutionWorkspaceEnvironmentId,
} from "./execution-workspace-policy.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";

export const CLAUDE_CODE_VERSION_FAILURE = "claude_cli_version_incompatible";

type VersionRun = { status: string; errorCode: string | null; error?: string | null; resultJson?: unknown };

export function isClaudeCodeVersionFailure(run: VersionRun | null | undefined): run is VersionRun & {
  status: "failed";
  errorCode: typeof CLAUDE_CODE_VERSION_FAILURE;
} {
  return run?.status === "failed" && run.errorCode === CLAUDE_CODE_VERSION_FAILURE;
}

function usedClaudeCli(run: VersionRun) {
  const engine = parseObject(run.resultJson).claudeCodeEngine;
  return engine === "cli" || (engine !== "acp" && run.error?.includes(LEGACY_CLAUDE_CLI_VERSION_ERROR_MARKER));
}

function version(value: unknown) {
  return typeof value === "string" && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(value) ? value : null;
}

function bundledClaudeCodeMessage(detected: string | null, required: string | null) {
  const current = detected ? `The ACP engine uses bundled Claude Code ${detected}.` : "The ACP engine uses bundled Claude Code.";
  const minimum = required ? `This model requires Claude Code ${required} or later.` : "This model requires a newer version.";
  return `${current} ${minimum} Set CLAUDE_CODE_EXECUTABLE in the agent environment to the path of a compatible Claude Code executable, or use engine: cli with a compatible installation.`;
}

export function describeClaudeCodeVersionFailure(run: VersionRun) {
  const result = parseObject(run.resultJson);
  const detected = version(result.detectedClaudeCodeVersion);
  const required = version(result.requiredClaudeCodeVersion);
  if (!usedClaudeCli(run)) return bundledClaudeCodeMessage(detected, required);
  const current = detected ? `The installed Claude Code version is ${detected}.` : "Paperclip could not find a compatible Claude Code executable.";
  const minimum = required ? `This model requires Claude Code ${required} or later.` : "This model requires a newer version.";
  return `${current} ${minimum} Upgrade Claude Code or select a compatible model in the agent settings.`;
}

const CLAUDE_MODEL_ENV_KEYS = [
  "ANTHROPIC_MODEL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "ANTHROPIC_BEDROCK_BASE_URL",
] as const;

function readClaudePreflightEnv(model: unknown, bindings: Record<string, unknown>) {
  const keys = typeof model === "string" && model.trim()
    ? ["CLAUDE_CODE_EXECUTABLE"]
    : ["CLAUDE_CODE_EXECUTABLE", ...CLAUDE_MODEL_ENV_KEYS];
  const env: Record<string, string> = {};
  for (const key of keys) {
    if (!Object.hasOwn(bindings, key)) continue;
    const parsed = envBindingSchema.safeParse(bindings[key]);
    // A read or retry request cannot resolve a run's secrets. The adapter
    // owns the check when its model or executable depends on a secret.
    if (!parsed.success) return null;
    const binding = parsed.data;
    if (typeof binding === "string") env[key] = binding;
    else if (binding.type === "plain") env[key] = binding.value;
    else return null;
  }
  return env;
}

// Only read adapter settings for tasks whose assigned agent hit this preflight.
// Recheck the same ACP constraint so a new binary, model or engine releases the hold.
export async function claudeCodeRetryBlocks(db: Db, companyId: string, candidates: readonly {
  issueId: string;
  run: (VersionRun & { agentId: string | null; claudeExecutionPolicy: unknown }) | undefined;
  pendingOverrides?: unknown;
}[]): Promise<Map<string, string>> {
  const blocked = new Map<string, string>();
  const failed = new Map(candidates.flatMap(({ issueId, run, pendingOverrides }) =>
    isClaudeCodeVersionFailure(run) && !usedClaudeCli(run)
      ? [[issueId, { run, pendingOverrides }] as const] : []));
  if (!failed.size) return blocked;
  const sourceProject = alias(projects, "claude_workspace_source_project");
  const rows = await db.select({
    issueId: issues.id, agentId: agents.id, adapterType: agents.adapterType, adapterConfig: agents.adapterConfig, overrides: issues.assigneeAdapterOverrides,
    defaultEnvironmentId: agents.defaultEnvironmentId, permissions: agents.permissions, runtimeConfig: agents.runtimeConfig,
    originKind: issues.originKind, originId: issues.originId, originRunId: issues.originRunId,
    executionPolicy: issues.executionPolicy, workspaceSettings: issues.executionWorkspaceSettings,
    projectEnv: projects.env, projectPolicy: projects.executionWorkspacePolicy,
    sourceProjectPolicy: sourceProject.executionWorkspacePolicy,
  }).from(issues).innerJoin(agents, and(eq(agents.companyId, issues.companyId), eq(agents.id, issues.assigneeAgentId)))
    .leftJoin(projects, and(eq(projects.companyId, issues.companyId), eq(projects.id, issues.projectId)))
    .leftJoin(executionWorkspaces, and(eq(executionWorkspaces.companyId, issues.companyId), eq(executionWorkspaces.id, issues.executionWorkspaceId)))
    .leftJoin(projectWorkspaces, and(eq(projectWorkspaces.companyId, issues.companyId), eq(projectWorkspaces.id, issues.projectWorkspaceId)))
    .leftJoin(sourceProject, and(eq(sourceProject.companyId, issues.companyId), sql`${sourceProject.id} = case
      when ${executionWorkspaces.id} is not null then ${executionWorkspaces.projectId}
      when ${issues.workspaceSelection}->'selection'->>'kind' = 'task_directory' then null
      else ${projectWorkspaces.projectId} end`, sql`${sourceProject.id} is distinct from ${issues.projectId}`))
    .where(and(eq(issues.companyId, companyId), eq(agents.adapterType, "claude_local"), inArray(issues.id, [...failed.keys()])));
  const active = rows.flatMap(row => {
    const failure = failed.get(row.issueId);
    return failure && row.agentId === failure.run.agentId ? [{ row, failure }] : [];
  });
  if (!active.length) return blocked;
  const { instanceSettingsService } = await import("./instance-settings.js");
  const settings = await instanceSettingsService(db).get();
  // Dispatch owns remote configuration and never uses the host's ACP bundle
  // when local execution is forbidden.
  if (settings.general.executionMode === "kubernetes" || managedSandboxRequired(settings.experimental)) return blocked;
  const candidatesWithConfig = active.map(({ row, failure }) => {
    const trust = resolveCoreTrustPreset({
      companyId,
      agent: { companyId, permissions: row.permissions },
      project: { companyId, executionWorkspacePolicy: row.projectPolicy },
      workspaceSourceProject: { companyId, executionWorkspacePolicy: row.sourceProjectPolicy },
      issue: { companyId, executionPolicy: row.executionPolicy },
      run: { companyId, executionPolicy: failure.run.claudeExecutionPolicy },
    });
    return { row, failure, issueEnvironmentId: trust.kind === "low_trust_review"
      ? parseIssueExecutionWorkspaceSettings(row.workspaceSettings, { includeEnvironmentId: true })?.environmentId : null };
  });
  const environmentIds = [...new Set([settings.defaultEnvironmentId, ...candidatesWithConfig
    .flatMap(({ row, issueEnvironmentId }) => [row.defaultEnvironmentId, issueEnvironmentId])]
    .filter((id): id is string => Boolean(id)))];
  const environmentRows = await db.select({ id: environments.id, driver: environments.driver, env: environments.envVars })
    .from(environments).where(or(eq(environments.driver, "local"),
      environmentIds.length ? inArray(environments.id, environmentIds) : undefined));
  const byId = new Map(environmentRows.map(env => [env.id, env]));
  const localEnvironment = environmentRows.find(env => env.driver === "local");
  const { buildClaudeAcpConfig, createLocalClaudeAcpVersionCheck, resolveClaudeExecutionEngine } =
    await import("@paperclipai/adapter-claude-local/server");
  const localCandidates = candidatesWithConfig.flatMap(({ row, failure, issueEnvironmentId }) => {
    const { environmentId } = resolveExecutionWorkspaceEnvironmentId({
      lowTrustIssueEnvironmentId: issueEnvironmentId,
      agentDefaultEnvironmentId: row.defaultEnvironmentId,
      instanceDefaultEnvironmentId: settings.defaultEnvironmentId,
      // A read can precede the first dispatch, which provisions the local row.
      localDefaultEnvironmentId: localEnvironment?.id ?? "",
    });
    const environment = byId.get(environmentId);
    if (environmentId && environment?.driver !== "local") return [];
    const config = buildExecutionWorkspaceAdapterConfig({
      agentConfig: parseObject(row.adapterConfig),
      adapterConfigOverrides: parseIssueAssigneeAdapterOverridesForHarness(
        failure.pendingOverrides === undefined ? row.overrides : reconcileTaskOverrideHarness(row.overrides, failure.pendingOverrides),
        agentHarnessType(row.adapterType, parseObject(row.adapterConfig)),
      ).overrides?.adapterConfig,
      projectPolicy: null, issueSettings: null, mode: "agent_default", legacyUseProjectWorkspace: null,
    });
    return resolveClaudeExecutionEngine(config).engine === "acp" ? [{ row, config, environment }] : [];
  });
  const routines = await readRoutineExecutionEnvironments(db, companyId, localCandidates.map(({ row }) => row));
  const checkVersion = createLocalClaudeAcpVersionCheck();
  await Promise.all(localCandidates.map(async ({ row, config, environment }) => {
    const bindings = mergeExecutionEnv({
      environment: parseObject(environment?.env),
      agent: parseObject(config.env),
      project: parseObject(row.projectEnv),
      routine: parseObject(routines.get(row)?.env),
    });
    const managedBindings = parseObject(row.runtimeConfig).aiConnection
      ? (await import("./ai-connection-runtime.js")).stripAiAuthBindings(bindings) : bindings;
    const env = readClaudePreflightEnv(config.model, managedBindings);
    if (!env) return;
    const mismatch = await checkVersion(buildClaudeAcpConfig({ ...config, env }, process.env));
    if (mismatch) blocked.set(row.issueId, bundledClaudeCodeMessage(mismatch.bundledCliVersion, mismatch.minimumCliVersion));
  }));
  return blocked;
}

export async function readTaskClaudeCodeRetryBlock(db: Db, issue: {
  id: string; companyId: string; status: string; assigneeAgentId: string | null;
}, pendingOverrides?: unknown): Promise<string | undefined> {
  if (issue.status !== "blocked" || !issue.assigneeAgentId) return;
  const { loadLatestInterruptionRuns } = await import("./task-interruption-loaders.js");
  const [run] = await loadLatestInterruptionRuns(db, issue.companyId, [issue.id]);
  return (await claudeCodeRetryBlocks(db, issue.companyId, [{ issueId: issue.id, run, pendingOverrides }])).get(issue.id);
}
