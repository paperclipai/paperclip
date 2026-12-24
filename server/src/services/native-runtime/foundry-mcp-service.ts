import type { Request } from "express";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import type {
  PrpStructuredRunResult,
  PrpTerminalState,
} from "../../vendor/paperclip-runner/index.js";
import { conflict, forbidden } from "../../errors.js";
import { logActivity } from "../activity-log.js";
import { authorizationService } from "../authorization.js";
import { assertIssueReviewVerdictActorAllowed } from "../issue-review-policy.js";
import { issueService } from "../issues.js";
import { recordsService } from "../records.js";
import {
  resolveRecordServiceActor,
  type RecordServiceActor,
} from "../records/common.js";
import {
  assertFoundryMcpToolAllowedForGrant,
  authenticateFoundryRunMcpToken,
  buildFoundryAgentAuthActor,
  clearAllFoundryRunMcpTokensForTest as clearAuthTokensForTest,
  effectiveFoundryGrantKeyScope,
  filterFoundryMcpToolsForGrant,
  mintFoundryRunMcpToken,
  revokeFoundryRunMcpTokensForRun as revokeAuthTokensForRun,
  type FoundryRunMcpGrant,
  type MintedFoundryRunMcpToken,
} from "./foundry-mcp-auth.js";

const runsWithPostedTaskComment = new Set<string>();

function runTaskCommentKey(runId: string, issueId: string): string {
  return `${runId}:${issueId}`;
}

function clearPostedTaskCommentsForRun(runId: string): void {
  const prefix = `${runId}:`;
  for (const key of runsWithPostedTaskComment) {
    if (key.startsWith(prefix)) {
      runsWithPostedTaskComment.delete(key);
    }
  }
}

export function revokeFoundryRunMcpTokensForRun(runId: string): number {
  clearPostedTaskCommentsForRun(runId);
  return revokeAuthTokensForRun(runId);
}

export function clearAllFoundryRunMcpTokensForTest(): void {
  runsWithPostedTaskComment.clear();
  clearAuthTokensForTest();
}

function asPlainObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isConversationBoundIssue(issue: {
  conversationAgentId?: string | null;
  conversationUserId?: string | null;
}): boolean {
  return Boolean(issue.conversationAgentId || issue.conversationUserId);
}

export function buildDeferredFoundryMcpStatusSql(
  status: "done" | "in_review" | "blocked",
  summary: string,
): SQL {
  const deferredPatch: Record<string, string> = {
    foundryMcpRequestedStatus: status,
    foundryMcpRequestedStatusAt: new Date().toISOString(),
    ...(summary ? { foundryMcpRequestedSummary: summary } : {}),
  };
  return sql`(coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) - 'foundryMcpRequestedSummary') || ${JSON.stringify(deferredPatch)}::jsonb`;
}

export function buildClearedFoundryMcpStatusSql(): SQL {
  return sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) - 'foundryMcpRequestedStatus' - 'foundryMcpRequestedStatusAt' - 'foundryMcpRequestedSummary'`;
}

export function applyDeferredFoundryMcpCompletion(
  runResultJson: unknown,
  input: {
    result: PrpStructuredRunResult;
    terminal: PrpTerminalState;
  },
): {
  changed: boolean;
  result: PrpStructuredRunResult;
  terminal: PrpTerminalState;
} {
  if (
    input.terminal.runTerminalState !== "succeeded" ||
    input.result.reportedWorkDisposition !== "done"
  ) {
    return { changed: false, result: input.result, terminal: input.terminal };
  }
  const runMeta = asPlainObject(runResultJson);
  const requestedStatus = runMeta.foundryMcpRequestedStatus;
  const requestedSummary =
    typeof runMeta.foundryMcpRequestedSummary === "string"
      ? runMeta.foundryMcpRequestedSummary.trim()
      : "";
  const existingSummary =
    typeof input.result.summary === "string" ? input.result.summary.trim() : "";

  if (requestedStatus === "in_review") {
    const reviewSummary =
      requestedSummary ||
      existingSummary ||
      "Human review requested by Microsoft Foundry agent.";
    return {
      changed: true,
      result: {
        ...input.result,
        reportedWorkDisposition: "needs_review",
        attentionRequests: [
          {
            kind: "review",
            summary: reviewSummary,
            ownerClass: "human",
          },
        ],
      },
      terminal: {
        ...input.terminal,
        reportedWorkDisposition: "needs_review",
      },
    };
  }

  if (requestedStatus === "blocked") {
    const blockerSummary =
      requestedSummary ||
      existingSummary ||
      "Task blocked by Microsoft Foundry agent.";
    return {
      changed: true,
      result: {
        ...input.result,
        reportedWorkDisposition: "blocked",
        blocker: {
          reasonCode: "permission_denied",
          owner: {
            kind: "user",
            name: "board",
          },
          unblockAction: blockerSummary,
          scope: "task_wide",
        },
        completionClaim: {
          ...input.result.completionClaim,
          objectiveSatisfied: false,
          remainingWork: [
            {
              description: blockerSummary,
              blocksCompletion: true,
            },
          ],
        },
        attentionRequests: [],
      },
      terminal: {
        ...input.terminal,
        reportedWorkDisposition: "blocked",
      },
    };
  }

  return { changed: false, result: input.result, terminal: input.terminal };
}

export {
  assertFoundryMcpToolAllowedForGrant,
  authenticateFoundryRunMcpToken,
  buildFoundryAgentAuthActor,
  filterFoundryMcpToolsForGrant,
  mintFoundryRunMcpToken,
  type FoundryRunMcpGrant,
  type MintedFoundryRunMcpToken,
};

export const FOUNDRY_MCP_TOOL_DEFINITIONS = [
  {
    name: "paperclip_get_task",
    description:
      "Read details and recent comments of the current Paperclip task or another task in the same company.",
    inputSchema: {
      type: "object",
      properties: {
        issueId: {
          type: "string",
          description:
            "Optional issue UUID or identifier. Defaults to the current task.",
        },
        includeComments: {
          type: "boolean",
          description: "Include up to 20 recent comments (default true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paperclip_comment_on_task",
    description:
      "Post a progress update or findings comment on a Paperclip task in this company.",
    inputSchema: {
      type: "object",
      required: ["body"],
      properties: {
        issueId: {
          type: "string",
          description:
            "Optional issue UUID or identifier. Defaults to the current task.",
        },
        body: {
          type: "string",
          description: "Markdown comment body.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paperclip_create_subtask",
    description: "Create a child task under the current Paperclip task.",
    inputSchema: {
      type: "object",
      required: ["title"],
      properties: {
        title: { type: "string", description: "Short imperative task title." },
        description: {
          type: "string",
          description: "Optional task details in Markdown.",
        },
        priority: {
          type: "string",
          enum: ["low", "medium", "high", "urgent"],
          description: "Task priority (default medium).",
        },
        assigneeAgentId: {
          type: "string",
          description:
            "Optional agent UUID within this company to assign the subtask to.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paperclip_update_task_status",
    description:
      "Update the status of the current Paperclip task (done, in_review, blocked, or in_progress).",
    inputSchema: {
      type: "object",
      required: ["status"],
      properties: {
        issueId: {
          type: "string",
          description:
            "Optional issue UUID or identifier. Defaults to the current task.",
        },
        status: {
          type: "string",
          enum: ["done", "in_review", "blocked", "in_progress"],
          description: "New task status.",
        },
        comment: {
          type: "string",
          description: "Optional note explaining the status change.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paperclip_list_record_databases",
    description:
      "List Paperclip Record Databases accessible to this agent in the company.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: {
          type: "string",
          description: "Optional folder path prefix filter.",
        },
        search: { type: "string", description: "Optional search string." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paperclip_query_records",
    description: "Query rows in a company Paperclip Record Database.",
    inputSchema: {
      type: "object",
      required: ["database"],
      properties: {
        database: { type: "string", description: "Database path or UUID." },
        search: { type: "string", description: "Optional free-text search." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Max rows to return.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paperclip_upsert_record",
    description:
      "Create or update a record in a company Paperclip Record Database.",
    inputSchema: {
      type: "object",
      required: ["database", "recordKey", "title"],
      properties: {
        database: { type: "string", description: "Database path or UUID." },
        recordKey: {
          type: "string",
          description: "Stable idempotent key for the record.",
        },
        title: { type: "string", description: "Record title." },
        properties: {
          type: "object",
          description: "Structured column key-value properties.",
          additionalProperties: true,
        },
        documentBody: {
          type: "string",
          description: "Optional Markdown body for the record.",
        },
      },
      additionalProperties: false,
    },
  },
] as const;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function buildFoundryRecordActor(
  db: Db,
  grant: FoundryRunMcpGrant,
): Promise<RecordServiceActor> {
  const actor = await resolveRecordServiceActor(
    db,
    { actor: buildFoundryAgentAuthActor(grant) } as unknown as Request,
    grant.companyId,
    { allowLowTrustRecordBoundary: true },
  );
  return {
    ...actor,
    sourceIssueId: actor.sourceIssueId ?? grant.issueId,
  };
}

async function assertFoundryIssueAccess(
  db: Db,
  grant: FoundryRunMcpGrant,
  issue: {
    id: string;
    companyId: string;
    projectId?: string | null;
    parentId?: string | null;
    assigneeAgentId?: string | null;
    assigneeUserId?: string | null;
    originKind?: string | null;
    originId?: string | null;
    responsibleUserId?: string | null;
    status: string;
  },
  action: "issue:read" | "issue:comment" | "issue:mutate",
): Promise<void> {
  const decision = await authorizationService(db).decide({
    actor: buildFoundryAgentAuthActor(grant),
    action,
    resource: {
      type: "issue",
      companyId: issue.companyId,
      issueId: issue.id,
      projectId: issue.projectId ?? null,
      parentIssueId: issue.parentId ?? null,
      assigneeAgentId: issue.assigneeAgentId ?? null,
      assigneeUserId: issue.assigneeUserId ?? null,
      originKind: issue.originKind ?? null,
      originId: issue.originId ?? null,
      responsibleUserId: issue.responsibleUserId ?? null,
      status: issue.status,
    },
    scope: {
      issueId: issue.id,
      projectId: issue.projectId ?? null,
      parentIssueId: issue.parentId ?? null,
      assigneeAgentId: issue.assigneeAgentId ?? null,
      assigneeUserId: issue.assigneeUserId ?? null,
    },
  });
  if (!decision.allowed) {
    throw forbidden(
      decision.explanation ||
        "Task is outside this agent's authorization boundary.",
    );
  }
}

async function assertFoundrySubtaskAssignAllowed(
  db: Db,
  grant: FoundryRunMcpGrant,
  parent: { id: string; projectId?: string | null },
  assigneeAgentId: string | null,
): Promise<void> {
  const scope = {
    issueId: null,
    projectId: parent.projectId ?? null,
    parentIssueId: parent.id,
    assigneeAgentId,
    assigneeUserId: null,
  };
  const decision = await authorizationService(db).decide({
    actor: buildFoundryAgentAuthActor(grant),
    action: "tasks:assign",
    resource: {
      type: "issue",
      companyId: grant.companyId,
      issueId: null,
      projectId: parent.projectId ?? null,
      parentIssueId: parent.id,
      assigneeAgentId,
      assigneeUserId: null,
    },
    scope,
  });
  if (!decision.allowed) {
    throw forbidden(
      decision.explanation ||
        "Agent is not authorized to assign subtasks to the requested target.",
    );
  }
}

async function assertStatusChangeKeepsLiveRunBound(
  db: Db,
  grant: FoundryRunMcpGrant,
  issue: {
    id: string;
    companyId: string;
    checkoutRunId?: string | null;
    executionRunId?: string | null;
  },
  requestedStatus: string,
): Promise<{ executionRunId: string | null; checkoutRunId: string | null } | null> {
  if (requestedStatus === "in_progress") return null;
  const lock = {
    executionRunId: issue.executionRunId ?? null,
    checkoutRunId: issue.checkoutRunId ?? null,
  };
  const foreignLockRunIds = [
    ...new Set([lock.executionRunId, lock.checkoutRunId]),
  ].filter((runId): runId is string => Boolean(runId) && runId !== grant.runId);

  for (const foreignRunId of foreignLockRunIds) {
    const [foreignRun] = await db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        status: heartbeatRuns.status,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, foreignRunId),
          eq(heartbeatRuns.companyId, issue.companyId),
        ),
      )
      .limit(1);
    if (
      foreignRun &&
      foreignRun.companyId === issue.companyId &&
      foreignRun.id !== grant.runId &&
      (foreignRun.status === "running" || foreignRun.status === "queued")
    ) {
      throw conflict(
        "Cannot change task status while another active run holds the execution lock.",
      );
    }
  }
  return lock;
}

async function resolveCompanyIssueOrThrow(
  db: Db,
  grant: FoundryRunMcpGrant,
  requestedIssueRef: unknown,
  action: "issue:read" | "issue:comment" | "issue:mutate",
) {
  const issuesSvc = issueService(db);
  const targetRef =
    typeof requestedIssueRef === "string" && requestedIssueRef.trim().length > 0
      ? requestedIssueRef.trim()
      : grant.issueId;
  const keyScope = effectiveFoundryGrantKeyScope(grant);
  if (keyScope.kind === "skill_test" && targetRef !== keyScope.issueId) {
    throw forbidden(
      "Skill-test runs may only access their own harness task.",
    );
  }
  const issue = await issuesSvc.getById(targetRef);
  if (!issue || issue.companyId !== grant.companyId) {
    throw new Error("Task not found within this company scope");
  }
  if (keyScope.kind === "skill_test" && issue.id !== keyScope.issueId) {
    throw forbidden(
      "Skill-test runs may only access their own harness task.",
    );
  }
  await assertFoundryIssueAccess(db, grant, issue, action);
  return issue;
}

export async function callFoundryMcpTool(
  db: Db,
  grant: FoundryRunMcpGrant,
  name: string,
  rawArgs: unknown,
): Promise<unknown> {
  assertFoundryMcpToolAllowedForGrant(grant, name);
  const args = asRecord(rawArgs);
  const issuesSvc = issueService(db);
  const recordsSvc = recordsService(db);

  switch (name) {
    case "paperclip_get_task": {
      const issue = await resolveCompanyIssueOrThrow(
        db,
        grant,
        args.issueId,
        "issue:read",
      );
      const includeComments = args.includeComments !== false;
      const comments = includeComments
        ? await issuesSvc.listComments(issue.id, {
            companyId: grant.companyId,
            order: "desc",
            limit: 20,
          })
        : [];
      return {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        description: issue.description,
        status: issue.status,
        priority: issue.priority,
        parentId: issue.parentId,
        assigneeAgentId: issue.assigneeAgentId,
        comments: comments.map((c) => ({
          id: c.id,
          body: c.body,
          authorAgentId: c.authorAgentId,
          authorUserId: c.authorUserId,
          createdAt: c.createdAt,
        })),
      };
    }

    case "paperclip_comment_on_task": {
      const body = typeof args.body === "string" ? args.body.trim() : "";
      if (!body) throw new Error("body is required");
      const issue = await resolveCompanyIssueOrThrow(
        db,
        grant,
        args.issueId,
        "issue:comment",
      );
      const comment = await issuesSvc.addComment(issue.id, body, {
        agentId: grant.agentId,
        runId: grant.runId,
      });
      runsWithPostedTaskComment.add(runTaskCommentKey(grant.runId, issue.id));
      await logActivity(db, {
        companyId: grant.companyId,
        actorType: "agent",
        actorId: grant.agentId,
        agentId: grant.agentId,
        runId: grant.runId,
        action: "issue.comment_added",
        entityType: "issue",
        entityId: issue.id,
        details: { commentId: comment.id, source: "azure_foundry_mcp" },
      });
      return { commentId: comment.id, issueId: issue.id };
    }

    case "paperclip_create_subtask": {
      const title = typeof args.title === "string" ? args.title.trim() : "";
      if (!title) throw new Error("title is required");
      const parent = await resolveCompanyIssueOrThrow(
        db,
        grant,
        grant.issueId,
        "issue:mutate",
      );
      const assigneeAgentId =
        typeof args.assigneeAgentId === "string" && args.assigneeAgentId.trim()
          ? args.assigneeAgentId.trim()
          : null;
      await assertFoundrySubtaskAssignAllowed(
        db,
        grant,
        parent,
        assigneeAgentId,
      );
      const priority =
        args.priority === "low" ||
        args.priority === "medium" ||
        args.priority === "high" ||
        args.priority === "urgent"
          ? args.priority
          : "medium";
      const created = await issuesSvc.create(grant.companyId, {
        title,
        description:
          typeof args.description === "string" ? args.description : null,
        priority,
        status: "todo",
        parentId: parent.id,
        projectId: parent.projectId ?? null,
        createdByAgentId: grant.agentId,
        actorRunId: grant.runId,
        ...(assigneeAgentId ? { assigneeAgentId } : {}),
      });
      await logActivity(db, {
        companyId: grant.companyId,
        actorType: "agent",
        actorId: grant.agentId,
        agentId: grant.agentId,
        runId: grant.runId,
        action: "issue.created",
        entityType: "issue",
        entityId: created.id,
        details: {
          parentId: parent.id,
          title: created.title,
          source: "azure_foundry_mcp",
        },
      });
      return {
        id: created.id,
        identifier: created.identifier,
        title: created.title,
        status: created.status,
        parentId: created.parentId,
      };
    }

    case "paperclip_update_task_status": {
      const status = args.status;
      if (
        status !== "done" &&
        status !== "in_review" &&
        status !== "blocked" &&
        status !== "in_progress"
      ) {
        throw new Error(
          "status must be done, in_review, blocked, or in_progress",
        );
      }
      const issue = await resolveCompanyIssueOrThrow(
        db,
        grant,
        args.issueId,
        "issue:mutate",
      );
      const trimmedComment =
        typeof args.comment === "string" ? args.comment.trim() : "";
      let deferredOwnNativeStatus = false;
      const executeLockedStatusUpdate = async (tx?: unknown) => {
        const txDb = (tx ?? db) as Db;
        const lockedIssue =
          tx !== undefined && typeof issuesSvc.getByIdForUpdate === "function"
            ? await issuesSvc.getByIdForUpdate(issue.id, tx)
            : await issuesSvc.getById(issue.id);
        if (!lockedIssue || lockedIssue.companyId !== grant.companyId) {
          throw new Error("Task not found in this company");
        }
        await assertFoundryIssueAccess(txDb, grant, lockedIssue, "issue:mutate");
        const checkedLock = await assertStatusChangeKeepsLiveRunBound(
          txDb,
          grant,
          lockedIssue,
          status,
        );
        if (
          lockedIssue.status === "in_review" &&
          status === "done" &&
          lockedIssue.reviewPolicy != null &&
          lockedIssue.reviewPolicy !== "anyone"
        ) {
          await assertIssueReviewVerdictActorAllowed(txDb, {
            issue: lockedIssue,
            actor: { type: "agent", id: grant.agentId },
            reviewPolicy: lockedIssue.reviewPolicy,
          });
        }
        const ownsExecutionLock =
          lockedIssue.executionRunId === grant.runId ||
          lockedIssue.checkoutRunId === grant.runId;
        if (ownsExecutionLock && !isConversationBoundIssue(lockedIssue)) {
          const [ownRun] = await txDb
            .select({
              id: heartbeatRuns.id,
              status: heartbeatRuns.status,
              runtimeMode: heartbeatRuns.runtimeMode,
            })
            .from(heartbeatRuns)
            .where(
              and(
                eq(heartbeatRuns.id, grant.runId),
                eq(heartbeatRuns.companyId, grant.companyId),
              ),
            )
            .limit(1);
          const isActiveNativeRun =
            ownRun?.status === "running" &&
            (ownRun.runtimeMode === "native" || ownRun.runtimeMode == null);
          if (isActiveNativeRun) {
            if (status === "in_progress") {
              await txDb
                .update(heartbeatRuns)
                .set({ resultJson: buildClearedFoundryMcpStatusSql() })
                .where(
                  and(
                    eq(heartbeatRuns.id, grant.runId),
                    eq(heartbeatRuns.companyId, grant.companyId),
                  ),
                );
              if (lockedIssue.status === "in_progress") {
                return {
                  id: lockedIssue.id,
                  identifier: lockedIssue.identifier,
                  status: "in_progress" as const,
                };
              }
            } else {
              // Do NOT mutate issues.status mid-turn: doing so clears executionRunId/checkoutRunId
              // while native.session.execute is still active, causing native_session_lease_lost
              // and responsePublication publication_refused. Record the requested terminal status
              // atomically on heartbeatRuns.resultJson so control-plane acceptance applies it at
              // turn completion.
              deferredOwnNativeStatus = true;
              await txDb
                .update(heartbeatRuns)
                .set({
                  resultJson: buildDeferredFoundryMcpStatusSql(
                    status,
                    trimmedComment,
                  ),
                })
                .where(
                  and(
                    eq(heartbeatRuns.id, grant.runId),
                    eq(heartbeatRuns.companyId, grant.companyId),
                  ),
                );
              return {
                id: lockedIssue.id,
                identifier: lockedIssue.identifier,
                status,
              };
            }
          }
        }
        const patch = {
          status,
          ...(checkedLock ? { expectedExecutionLock: checkedLock } : {}),
          actorAgentId: grant.agentId,
          actorRunId: grant.runId,
          companyGuard: grant.companyId,
        };
        return tx !== undefined
          ? await issuesSvc.update(
              lockedIssue.id,
              patch,
              tx as Parameters<typeof issuesSvc.update>[2],
            )
          : await issuesSvc.update(lockedIssue.id, patch);
      };
      const updated =
        typeof (db as { transaction?: unknown }).transaction === "function"
          ? await db.transaction((tx) => executeLockedStatusUpdate(tx))
          : await executeLockedStatusUpdate(undefined);
      if (trimmedComment) {
        let alreadyCommentedInRun = runsWithPostedTaskComment.has(
          runTaskCommentKey(grant.runId, issue.id),
        );
        if (
          deferredOwnNativeStatus &&
          !alreadyCommentedInRun &&
          typeof issuesSvc.listComments === "function"
        ) {
          const recentComments = await issuesSvc.listComments(issue.id, { limit: 20 });
          alreadyCommentedInRun = recentComments.some(
            (c) =>
              (c as { createdByRunId?: string | null }).createdByRunId ===
              grant.runId,
          );
        }
        if (!deferredOwnNativeStatus || !alreadyCommentedInRun) {
          await issuesSvc.addComment(issue.id, trimmedComment, {
            agentId: grant.agentId,
            runId: grant.runId,
          });
          runsWithPostedTaskComment.add(runTaskCommentKey(grant.runId, issue.id));
        }
      }
      await logActivity(db, {
        companyId: grant.companyId,
        actorType: "agent",
        actorId: grant.agentId,
        agentId: grant.agentId,
        runId: grant.runId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issue.id,
        details: {
          status,
          source: "azure_foundry_mcp",
          ...(deferredOwnNativeStatus
            ? { deferredUntilTurnCompletion: true }
            : {}),
        },
      });
      return {
        id: updated?.id ?? issue.id,
        identifier: updated?.identifier ?? issue.identifier,
        status: updated?.status ?? status,
        ...(deferredOwnNativeStatus
          ? { deferredUntilTurnCompletion: true }
          : {}),
      };
    }

    case "paperclip_list_record_databases": {
      const actor = await buildFoundryRecordActor(db, grant);
      return recordsSvc.listDatabases(
        grant.companyId,
        {
          ...(typeof args.prefix === "string" && args.prefix.trim()
            ? { prefix: args.prefix.trim() }
            : {}),
          ...(typeof args.search === "string" && args.search.trim()
            ? { search: args.search.trim() }
            : {}),
          includeArchived: false,
        },
        actor,
      );
    }

    case "paperclip_query_records": {
      const database =
        typeof args.database === "string" ? args.database.trim() : "";
      if (!database) throw new Error("database is required");
      const actor = await buildFoundryRecordActor(db, grant);
      const limit =
        typeof args.limit === "number" && Number.isInteger(args.limit)
          ? Math.max(1, Math.min(100, args.limit))
          : 50;
      return recordsSvc.queryRecords(
        grant.companyId,
        database,
        {
          ...(typeof args.search === "string" && args.search.trim()
            ? { search: args.search.trim() }
            : {}),
          limit,
          includeArchived: false,
          includeBody: false,
          filters: [],
          sorts: [],
        },
        actor,
      );
    }

    case "paperclip_upsert_record": {
      const database =
        typeof args.database === "string" ? args.database.trim() : "";
      const recordKey =
        typeof args.recordKey === "string" ? args.recordKey.trim() : "";
      const title = typeof args.title === "string" ? args.title.trim() : "";
      if (!database || !recordKey || !title) {
        throw new Error("database, recordKey, and title are required");
      }
      const actor = await buildFoundryRecordActor(db, grant);
      const result = await recordsSvc.upsertRecord(
        grant.companyId,
        database,
        {
          recordKey,
          title,
          properties: asRecord(args.properties),
          ...(typeof args.documentBody === "string"
            ? { body: args.documentBody }
            : {}),
          issueIds: [grant.issueId],
        },
        actor,
      );
      await logActivity(db, {
        companyId: grant.companyId,
        actorType: "agent",
        actorId: grant.agentId,
        agentId: grant.agentId,
        runId: grant.runId,
        action: "record.upserted",
        entityType: "record",
        entityId: result.record.id,
        details: { database, recordKey, source: "azure_foundry_mcp" },
      });
      return result;
    }

    default:
      throw new Error(`Unknown Paperclip Foundry MCP tool: ${name}`);
  }
}

export interface FoundryMcpHttpResponse {
  status: number;
  body?: unknown;
}

export async function executeFoundryMcpJsonRpc(
  db: Db,
  grant: FoundryRunMcpGrant,
  rawBody: unknown,
): Promise<FoundryMcpHttpResponse> {
  const payload = asRecord(rawBody);
  const id = payload.id ?? null;
  const method = typeof payload.method === "string" ? payload.method : "";
  const params = asRecord(payload.params);

  if (method === "initialize") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "paperclip-foundry-mcp", version: "1.0.0" },
        },
      },
    };
  }

  if (method === "notifications/initialized") {
    return { status: 202 };
  }

  if (method === "tools/list") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          tools: filterFoundryMcpToolsForGrant(
            grant,
            FOUNDRY_MCP_TOOL_DEFINITIONS,
          ),
        },
      },
    };
  }

  if (method !== "tools/call") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not found" },
      },
    };
  }

  const toolName = typeof params.name === "string" ? params.name : "";
  if (!FOUNDRY_MCP_TOOL_DEFINITIONS.some((tool) => tool.name === toolName)) {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Tool "${toolName}" is not authorized for this run.`,
            },
          ],
        },
      },
    };
  }

  try {
    assertFoundryMcpToolAllowedForGrant(grant, toolName);
    const output = await callFoundryMcpTool(
      db,
      grant,
      toolName,
      params.arguments,
    );
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(output) }],
          structuredContent: output,
        },
      },
    };
  } catch (error) {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text:
                error instanceof Error
                  ? error.message
                  : "Foundry MCP tool call failed",
            },
          ],
        },
      },
    };
  }
}
