import { agents, issues, type Db } from "@paperclipai/db";
import { and, eq, inArray } from "drizzle-orm";
import { parseObject } from "../adapters/utils.js";
import {
  buildExecutionWorkspaceAdapterConfig,
  parseIssueAssigneeAdapterOverrides,
} from "./execution-workspace-policy.js";

export const CLAUDE_CODE_VERSION_FAILURE = "claude_cli_version_incompatible";

type VersionRun = { status: string; errorCode: string | null; error?: string | null; resultJson?: unknown };

export function isClaudeCodeVersionFailure(run: VersionRun | null | undefined): run is VersionRun {
  return run?.status === "failed" && run.errorCode === CLAUDE_CODE_VERSION_FAILURE;
}

function usedClaudeCli(run: VersionRun) {
  return parseObject(run.resultJson).claudeCodeEngine === "cli" || run.error?.includes(" on the CLI lane;");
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

// Only read adapter settings for tasks whose assigned agent hit this preflight.
// Recheck the same ACP constraint so a new binary, model or engine releases the hold.
export async function claudeCodeRetryBlocks(db: Pick<Db, "select">, companyId: string, candidates: readonly {
  issueId: string;
  run: (VersionRun & { agentId: string | null }) | undefined;
}[]): Promise<Map<string, string>> {
  const blocked = new Map<string, string>();
  const failed = new Map(candidates.flatMap(({ issueId, run }) =>
    isClaudeCodeVersionFailure(run) && !usedClaudeCli(run) ? [[issueId, run.agentId] as const] : []));
  if (!failed.size) return blocked;
  const rows = await db.select({
    issueId: issues.id, agentId: agents.id, adapterConfig: agents.adapterConfig, overrides: issues.assigneeAdapterOverrides,
  }).from(issues).innerJoin(agents, and(eq(agents.companyId, issues.companyId), eq(agents.id, issues.assigneeAgentId)))
    .where(and(eq(issues.companyId, companyId), eq(agents.adapterType, "claude_local"), inArray(issues.id, [...failed.keys()])));
  const { buildClaudeAcpConfig, localClaudeAcpVersionMismatch, resolveClaudeExecutionEngine } =
    await import("@paperclipai/adapter-claude-local/server");
  await Promise.all(rows.map(async row => {
    if (row.agentId !== failed.get(row.issueId)) return;
    const config = buildExecutionWorkspaceAdapterConfig({
      agentConfig: parseObject(row.adapterConfig),
      adapterConfigOverrides: parseIssueAssigneeAdapterOverrides(row.overrides)?.adapterConfig,
      projectPolicy: null, issueSettings: null, mode: "agent_default", legacyUseProjectWorkspace: null,
    });
    if (resolveClaudeExecutionEngine(config).engine !== "acp") return;
    const mismatch = await localClaudeAcpVersionMismatch(buildClaudeAcpConfig(config, process.env));
    if (mismatch) blocked.set(row.issueId, bundledClaudeCodeMessage(mismatch.bundledCliVersion, mismatch.minimumCliVersion));
  }));
  return blocked;
}

export async function readTaskClaudeCodeRetryBlock(db: Db, issue: {
  id: string; companyId: string; status: string; assigneeAgentId: string | null;
}): Promise<string | undefined> {
  if (issue.status !== "blocked" || !issue.assigneeAgentId) return;
  const { loadLatestInterruptionRuns } = await import("./task-interruption-loaders.js");
  const [run] = await loadLatestInterruptionRuns(db, issue.companyId, [issue.id]);
  return (await claudeCodeRetryBlocks(db, issue.companyId, [{ issueId: issue.id, run }])).get(issue.id);
}
