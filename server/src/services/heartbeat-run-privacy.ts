import type { Db } from "@paperclipai/db";
import { executionWorkspaces, issues, heartbeatRuns } from "@paperclipai/db";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import {
  canActorReadExecutionWorkspace,
  executionWorkspaceReadSqlCondition,
  issuePrivacyMode,
  issueReadSqlCondition,
  type AuthorizationActor,
  type AuthorizationDecision,
  type authorizationService,
} from "./authorization.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { preparedStatement } from "./prepared-statements.js";

function supportsPreparedStatements(db: Db): boolean {
  return typeof (db as { transaction?: unknown }).transaction === "function" && "_" in db;
}

const heartbeatRunPrivacyExistingIssuesStatement = preparedStatement((db: Db) =>
  db
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.companyId, sql.placeholder("companyId")), sql`${issues.id} = ANY(${sql.placeholder("ids")}::uuid[])`))
    .prepare("heartbeat_run_privacy_existing_issues"),
);

type RunIssueBinding = {
  companyId: string;
  scopeKind?: "company" | "issue" | null;
  issueId?: string | null;
};

export type HeartbeatRunReadOptions = {
  /**
   * Company ID for which the caller already verified `company_scope:read`
   * in this request. When set for an eligible board actor, existence and
   * privacy are evaluated in one SQL query via `issueReadSqlCondition`
   * instead of separate issue-existence, issue-privacy, and project reads.
   */
  verifiedCompanyScopeReadId?: string;
};

export function canUseBoardSqlPushdownForActor(
  actor: AuthorizationActor,
  verifiedCompanyScopeReadId?: string,
): verifiedCompanyScopeReadId is string {
  return Boolean(
    verifiedCompanyScopeReadId
    && actor.type === "board"
    && actor.source !== "mcp_oauth"
    && !actor.ignoreInstanceAdmin
    && !actor.authorizingUserId
    && issuePrivacyMode() !== "shadow",
  );
}

export function buildHeartbeatRunBoardReadSql(boardReadCondition: SQL<boolean>) {
  return sql<boolean>`coalesce(
    ${heartbeatRuns.scopeKind} = 'company'
    or (
      ${heartbeatRuns.issueId} is not null
      and exists (
        select 1
        from ${issues}
        where ${issues.companyId} = ${heartbeatRuns.companyId}
          and ${issues.id} = ${heartbeatRuns.issueId}
          and ${boardReadCondition}
      )
    ),
    false
  )`.as("_canRead");
}

async function readableIssueIdsForCompany(
  db: Db,
  actor: AuthorizationActor,
  companyId: string,
  issueIds: readonly string[],
): Promise<Set<string>> {
  const allowedIds = new Set<string>();
  if (issueIds.length === 0) return allowedIds;
  const readCondition = await retryIdempotentDatabaseOperation(() => issueReadSqlCondition(db, actor));
  if (issueIds.length === 1) {
    const [singleIssueId] = issueIds;
    const readable = await retryIdempotentDatabaseOperation(() => db
      .select({ id: issues.id })
      .from(issues)
      .where(and(eq(issues.id, singleIssueId!), eq(issues.companyId, companyId), readCondition)));
    for (const { id } of readable) allowedIds.add(id);
    return allowedIds;
  }
  for (let offset = 0; offset < issueIds.length; offset += 500) {
    const chunk = issueIds.slice(offset, offset + 500);
    const readable = await retryIdempotentDatabaseOperation(() => db
      .select({ id: issues.id })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), sql`${issues.id} = ANY(${sql.param(chunk)}::uuid[])`, readCondition)));
    for (const { id } of readable) allowedIds.add(id);
  }
  return allowedIds;
}

export async function canActorReadHeartbeatRun(
  db: Db,
  access: {
    decideReads?: ReturnType<typeof authorizationService>["decideReads"];
    decide(input: {
      actor: AuthorizationActor;
      action: "issue:read";
      resource: {
        type: "issue";
        companyId: string;
        issueId: string;
        projectId: null;
        parentIssueId: null;
        assigneeAgentId: null;
        assigneeUserId: null;
      };
    }): Promise<AuthorizationDecision>;
  },
  actor: AuthorizationActor,
  run: RunIssueBinding,
  options?: HeartbeatRunReadOptions,
): Promise<boolean> {
  if (run.scopeKind === "company") return true;
  const issueId = run.issueId;
  if (!issueId) return false;

  const verifiedCompanyId = options?.verifiedCompanyScopeReadId;
  if (
    canUseBoardSqlPushdownForActor(actor, verifiedCompanyId)
    && run.companyId === verifiedCompanyId
  ) {
    const allowedIds = await readableIssueIdsForCompany(db, actor, verifiedCompanyId, [issueId]);
    return allowedIds.has(issueId);
  }

  // Callers pass the pooled Db, not a transaction. The existence check and
  // the issue:read decision only read, so each rebuilds after a transient
  // disconnect without replaying the other.
  const issueExists = await retryIdempotentDatabaseOperation(() => db
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId)))
    .then((rows) => rows.length > 0));
  if (!issueExists) return false;

  const decision = await retryIdempotentDatabaseOperation(() => access.decide({
    actor,
    action: "issue:read",
    resource: {
      type: "issue",
      companyId: run.companyId,
      issueId,
      projectId: null,
      parentIssueId: null,
      assigneeAgentId: null,
      assigneeUserId: null,
    },
  }));
  return decision.allowed;
}

export async function getHeartbeatRunReadDecisions(
  db: Db,
  access: Parameters<typeof canActorReadHeartbeatRun>[1],
  actor: AuthorizationActor,
  runs: readonly RunIssueBinding[],
  options?: HeartbeatRunReadOptions,
): Promise<boolean[]> {
  const decideReads = access.decideReads;
  if (decideReads) {
    const bindings = runs.map(run => ({ companyId: run.companyId, scopeKind: run.scopeKind, issueId: run.issueId }));
    const key = (companyId: string, issueId: string) => JSON.stringify([companyId, issueId]);
    const issuesByCompany = new Map<string, Set<string>>();
    for (const run of bindings) {
      if (run.scopeKind === "company" || !run.issueId) continue;
      let ids = issuesByCompany.get(run.companyId);
      if (!ids) { ids = new Set(); issuesByCompany.set(run.companyId, ids); }
      ids.add(run.issueId);
    }
    const verifiedCompanyId = options?.verifiedCompanyScopeReadId;
    const verifiedCompanyIssueIds = verifiedCompanyId ? issuesByCompany.get(verifiedCompanyId) : undefined;
    if (
      canUseBoardSqlPushdownForActor(actor, verifiedCompanyId)
      && bindings.every((run) => run.companyId === verifiedCompanyId)
      && issuesByCompany.size === 1
      && verifiedCompanyIssueIds
    ) {
      const allowedIds = await readableIssueIdsForCompany(db, actor, verifiedCompanyId, [...verifiedCompanyIssueIds]);
      return bindings.map(run => run.scopeKind === "company" || Boolean(run.issueId && allowedIds.has(run.issueId)));
    }
    const usePrepared = supportsPreparedStatements(db);
    const resources: Parameters<typeof decideReads>[1] = [];
    for (const [companyId, issueIds] of issuesByCompany) {
      const ids = [...issueIds];
      for (let offset = 0; offset < ids.length; offset += 500) {
        const chunk = ids.slice(offset, offset + 500);
        const existing = await retryIdempotentDatabaseOperation(() => (usePrepared
          ? heartbeatRunPrivacyExistingIssuesStatement(db).execute({ companyId, ids: chunk })
          : db
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.companyId, companyId), inArray(issues.id, chunk)))));
        for (const { id: issueId } of existing) resources.push({
          type: "issue", companyId, issueId, projectId: null, parentIssueId: null,
          assigneeAgentId: null, assigneeUserId: null,
        });
      }
    }
    const allowed = new Map<string, boolean>();
    if (resources.length) {
      const decisions = await retryIdempotentDatabaseOperation(() => decideReads(actor, resources));
      for (let index = 0; index < resources.length; index++) {
        const resource = resources[index];
        if (resource.type === "issue" && resource.issueId) {
          allowed.set(key(resource.companyId, resource.issueId), decisions[index]?.allowed === true);
        }
      }
    }
    return bindings.map(run => run.scopeKind === "company" || Boolean(run.issueId && allowed.get(key(run.companyId, run.issueId))));
  }
  const decisions = new Map<string, Promise<boolean>>();
  return Promise.all(runs.map(run => {
    const binding = { companyId: run.companyId, scopeKind: run.scopeKind, issueId: run.issueId };
    const key = JSON.stringify([binding.companyId, binding.scopeKind === "company", binding.issueId ?? null]);
    let decision = decisions.get(key);
    if (!decision) {
      decision = canActorReadHeartbeatRun(db, access, actor, binding, options);
      decisions.set(key, decision);
    }
    return decision;
  }));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function firstFinite(...values: unknown[]): number | null {
  for (const value of values) {
    const parsed = finiteNumber(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

function pickTokenUsage(value: unknown) {
  const usage = asRecord(value);
  if (!usage) return null;
  const picked = {
    inputTokens: firstFinite(usage.inputTokens, usage.input_tokens),
    cachedInputTokens: firstFinite(usage.cachedInputTokens, usage.cached_input_tokens),
    outputTokens: firstFinite(usage.outputTokens, usage.output_tokens),
    totalTokens: firstFinite(usage.totalTokens, usage.total_tokens),
  };
  return Object.values(picked).some((item) => item !== null) ? picked : null;
}

function runDurationMs(row: Record<string, unknown>) {
  const startedAt = row.startedAt instanceof Date ? row.startedAt : new Date(String(row.startedAt ?? ""));
  const finishedAt = row.finishedAt instanceof Date ? row.finishedAt : new Date(String(row.finishedAt ?? ""));
  if (Number.isNaN(startedAt.getTime())) return null;
  const endMs = Number.isNaN(finishedAt.getTime()) ? Date.now() : finishedAt.getTime();
  return Math.max(0, endMs - startedAt.getTime());
}

/**
 * Locked list-row disclosure for an issue-bound run the actor cannot read.
 * Keep only identity, timing, status, and budget-oversight fields.
 */
export function redactHeartbeatRunListRow<T extends Record<string, unknown> & { id: string }>(row: T) {
  const usage = asRecord(row.usageJson);
  const result = asRecord(row.resultJson);
  const costUsd = firstFinite(
    row.costUsd,
    result?.costUsd,
    result?.cost_usd,
    result?.total_cost_usd,
    usage?.costUsd,
    usage?.cost_usd,
    usage?.total_cost_usd,
  );

  return {
    id: row.id,
    companyId: row.companyId,
    agentId: row.agentId,
    agentName: row.agentName,
    adapterType: row.adapterType,
    invocationSource: row.invocationSource,
    status: row.status,
    startedAt: row.startedAt ?? null,
    finishedAt: row.finishedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    durationMs: runDurationMs(row),
    costUsd,
    usageJson: pickTokenUsage(row.usageJson ?? {
      inputTokens: row.inputTokens,
      cachedInputTokens: row.cachedInputTokens,
      outputTokens: row.outputTokens,
      totalTokens: row.totalTokens,
    }),
    redacted: true,
  };
}

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export type WorkspaceOperationPrivacyTarget = {
  companyId: string;
  issueId?: string | null;
  heartbeatRunId?: string | null;
  executionWorkspaceId?: string | null;
  metadata?: Record<string, unknown> | null;
};

function collectWorkspaceOperationSourceIds(
  metadata: Record<string, unknown> | null | undefined,
  key: string,
  current?: string | null,
): Set<string> {
  const history = asRecord(metadata?.[key]);
  return new Set([...Object.keys(history ?? {}), ...(current ? [current] : [])]);
}

function normalizedCompanyEntityKey(companyId: string, id: string): string {
  return JSON.stringify([companyId, id.toLowerCase()]);
}

export async function canActorReadWorkspaceOperation(
  db: Db,
  access: Parameters<typeof canActorReadHeartbeatRun>[1],
  actor: AuthorizationActor,
  operation: WorkspaceOperationPrivacyTarget,
): Promise<boolean> {
  const readable = await filterReadableWorkspaceOperations(db, access, actor, [operation]);
  return readable.length > 0;
}

export async function filterReadableWorkspaceOperations<T extends WorkspaceOperationPrivacyTarget>(
  db: Db,
  access: Parameters<typeof canActorReadHeartbeatRun>[1],
  actor: AuthorizationActor,
  operations: readonly T[],
  options?: {
    verifiedRun?: {
      id: string;
      companyId: string;
      scopeKind?: "company" | "issue" | null;
      issueId?: string | null;
    };
    verifiedCompanyScopeReadId?: string;
  },
): Promise<T[]> {
  if (operations.length === 0) return [];

  const allowedRunKeys = new Set<string>();
  const allowedIssueKeys = new Set<string>();
  const verifiedRun = options?.verifiedRun;
  if (verifiedRun) {
    allowedRunKeys.add(normalizedCompanyEntityKey(verifiedRun.companyId, verifiedRun.id));
    if (verifiedRun.scopeKind !== "company" && verifiedRun.issueId) {
      allowedIssueKeys.add(normalizedCompanyEntityKey(verifiedRun.companyId, verifiedRun.issueId));
    }
  }

  const runsToLoadByCompany = new Map<string, Set<string>>();
  const issueBindingsByKey = new Map<string, RunIssueBinding>();
  const candidates: Array<{
    op: T;
    issueKeys: string[];
    runKeys: string[];
    executionWorkspaceId: string | null;
  }> = [];

  for (const op of operations) {
    const issueIds = collectWorkspaceOperationSourceIds(op.metadata, "_issuePrivacySources", op.issueId);
    const runIds = collectWorkspaceOperationSourceIds(op.metadata, "_runPrivacySources", op.heartbeatRunId);
    const executionWorkspaceId = op.executionWorkspaceId ?? null;

    if (issueIds.size === 0 && runIds.size === 0 && !executionWorkspaceId) continue;

    const issueKeys: string[] = [];
    let valid = true;
    for (const issueId of issueIds) {
      if (!UUID_RE.test(issueId)) {
        valid = false;
        break;
      }
      const normalizedIssueId = issueId.toLowerCase();
      const issueKey = normalizedCompanyEntityKey(op.companyId, normalizedIssueId);
      issueKeys.push(issueKey);
      if (!allowedIssueKeys.has(issueKey) && !issueBindingsByKey.has(issueKey)) {
        issueBindingsByKey.set(issueKey, {
          companyId: op.companyId,
          scopeKind: "issue",
          issueId: normalizedIssueId,
        });
      }
    }
    if (!valid) continue;

    const runKeys: string[] = [];
    for (const runId of runIds) {
      if (!UUID_RE.test(runId)) {
        valid = false;
        break;
      }
      const normalizedRunId = runId.toLowerCase();
      const runKey = normalizedCompanyEntityKey(op.companyId, normalizedRunId);
      runKeys.push(runKey);
      if (!allowedRunKeys.has(runKey)) {
        let ids = runsToLoadByCompany.get(op.companyId);
        if (!ids) {
          ids = new Set();
          runsToLoadByCompany.set(op.companyId, ids);
        }
        ids.add(normalizedRunId);
      }
    }
    if (!valid) continue;

    candidates.push({ op, issueKeys, runKeys, executionWorkspaceId });
  }

  if (candidates.length === 0) return [];

  const runIssueKeyByRunKey = new Map<string, string>();
  for (const [companyId, runIds] of runsToLoadByCompany) {
    const ids = [...runIds];
    if (ids.length === 1) {
      const targetRunId = ids[0]!;
      const [row] = await retryIdempotentDatabaseOperation(() => db
        .select({
          companyId: heartbeatRuns.companyId,
          scopeKind: heartbeatRuns.scopeKind,
          issueId: heartbeatRuns.issueId,
        })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.id, targetRunId), eq(heartbeatRuns.companyId, companyId)))
        .limit(1));
      if (row) {
        const runKey = normalizedCompanyEntityKey(row.companyId, targetRunId);
        if (row.scopeKind === "company") {
          allowedRunKeys.add(runKey);
        } else if (row.issueId) {
          const normalizedIssueId = row.issueId.toLowerCase();
          const issueKey = normalizedCompanyEntityKey(row.companyId, normalizedIssueId);
          runIssueKeyByRunKey.set(runKey, issueKey);
          if (!allowedIssueKeys.has(issueKey) && !issueBindingsByKey.has(issueKey)) {
            issueBindingsByKey.set(issueKey, {
              companyId: row.companyId,
              scopeKind: "issue",
              issueId: normalizedIssueId,
            });
          }
        }
      }
      continue;
    }

    for (let offset = 0; offset < ids.length; offset += 500) {
      const chunk = ids.slice(offset, offset + 500);
      const rows = await retryIdempotentDatabaseOperation(() => db
        .select({
          companyId: heartbeatRuns.companyId,
          scopeKind: heartbeatRuns.scopeKind,
          issueId: heartbeatRuns.issueId,
          id: heartbeatRuns.id,
        })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, chunk))));
      for (const row of rows) {
        const runKey = normalizedCompanyEntityKey(row.companyId, row.id);
        if (row.scopeKind === "company") {
          allowedRunKeys.add(runKey);
        } else if (row.issueId) {
          const normalizedIssueId = row.issueId.toLowerCase();
          const issueKey = normalizedCompanyEntityKey(row.companyId, normalizedIssueId);
          runIssueKeyByRunKey.set(runKey, issueKey);
          if (!allowedIssueKeys.has(issueKey) && !issueBindingsByKey.has(issueKey)) {
            issueBindingsByKey.set(issueKey, {
              companyId: row.companyId,
              scopeKind: "issue",
              issueId: normalizedIssueId,
            });
          }
        }
      }
    }
  }

  if (issueBindingsByKey.size > 0) {
    const entries = [...issueBindingsByKey.entries()];
    const decisions = await getHeartbeatRunReadDecisions(
      db,
      access,
      actor,
      entries.map(([, binding]) => binding),
      options?.verifiedCompanyScopeReadId
        ? { verifiedCompanyScopeReadId: options.verifiedCompanyScopeReadId }
        : undefined,
    );
    for (let index = 0; index < entries.length; index++) {
      if (decisions[index]) allowedIssueKeys.add(entries[index]![0]);
    }
  }

  for (const [runKey, issueKey] of runIssueKeyByRunKey) {
    if (allowedIssueKeys.has(issueKey)) allowedRunKeys.add(runKey);
  }

  const passedIssueAndRun = candidates.filter(({ issueKeys, runKeys }) => {
    for (const issueKey of issueKeys) {
      if (!allowedIssueKeys.has(issueKey)) return false;
    }
    for (const runKey of runKeys) {
      if (!allowedRunKeys.has(runKey)) return false;
    }
    return true;
  });

  if (passedIssueAndRun.length === 0) return [];

  const distinctWorkspaceIds = new Set<string>();
  for (const { executionWorkspaceId } of passedIssueAndRun) {
    if (executionWorkspaceId) distinctWorkspaceIds.add(executionWorkspaceId);
  }
  const allowedWorkspaceIds = new Set<string>();
  if (distinctWorkspaceIds.size === 1) {
    const [workspaceId] = distinctWorkspaceIds;
    if (await retryIdempotentDatabaseOperation(() => canActorReadExecutionWorkspace(db, actor, workspaceId!))) {
      allowedWorkspaceIds.add(workspaceId!);
    }
  } else if (distinctWorkspaceIds.size > 1) {
    const readCondition = await retryIdempotentDatabaseOperation(() => executionWorkspaceReadSqlCondition(db, actor));
    const ids = [...distinctWorkspaceIds];
    for (let offset = 0; offset < ids.length; offset += 500) {
      const chunk = ids.slice(offset, offset + 500);
      const readableWorkspaces = await retryIdempotentDatabaseOperation(() => db
        .select({ id: executionWorkspaces.id })
        .from(executionWorkspaces)
        .where(and(inArray(executionWorkspaces.id, chunk), readCondition)));
      for (const { id } of readableWorkspaces) allowedWorkspaceIds.add(id);
    }
  }

  return passedIssueAndRun
    .filter(({ executionWorkspaceId }) => !executionWorkspaceId || allowedWorkspaceIds.has(executionWorkspaceId))
    .map(({ op }) => op);
}
