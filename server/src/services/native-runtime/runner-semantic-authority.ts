import { fastResponseHistoryBody } from "@paperclipai/shared";
import { readTaskQuestionContext, taskHistoryQuestionContext } from "../issue-question-context.js";
import { isConversation } from "../agent-conversations.js";
import { authorizationService } from "../authorization.js";
import { loadAuthorizedTaskProjectContext } from "../project-context.js";
import { and, desc, eq, getTableColumns, isNull, sql } from "drizzle-orm";
import { commentsArrivedDuringRun, recordTaskHistoryRead, taskHistoryHandlingGuidance } from "../queued-comment-delivery.js";
import { logger } from "../../middleware/logger.js";
import { fitNativeTaskContext, pageNativeTaskContextSnapshot, prepareNativeTaskContextSnapshot,
  NATIVE_TASK_CONTEXT_SNAPSHOT_MAX_BYTES, type NativeTaskContextSnapshot } from "./native-task-context.js";
import { authorizedRunExecutionContinuation, continuationReviewIssueIds, readableNativeTaskContextIssueIds } from "./native-task-context-access.js";
import { buildRunnerChannelActor } from "./native-task-channels.js";
import { nativeRunKeyScope } from "./native-skill-test-scope.js";

import type { Db } from "@paperclipai/db";
import {
  agents,
  documentRevisions,
  documents,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issues,
} from "@paperclipai/db";
import {
  PaperclipSemanticDispatcher,
  type PaperclipJsonValue,
  type PaperclipSemanticActionBinding,
  type PaperclipSemanticActionId,
  type PaperclipSemanticAuthorizationRecord,
  type PaperclipSemanticRunContext,
  type PaperclipSemanticToolCall,
  type PaperclipSemanticToolDefinition,
  type PaperclipSemanticToolResult,
} from "../../vendor/paperclip-runner/index.js";

export interface PaperclipRunnerSemanticBinding {
  readonly companyId: string;
  readonly issueId: string;
  readonly runId: string;
  readonly agentId: string;
}

const READ_OPERATION_IDS = [
  "get_task_context",
  "get_task_history",
  "list_documents",
  "read_document",
  "list_document_revisions",
] as const satisfies readonly PaperclipSemanticActionId[];

type BoundContext = {
  readonly run: typeof heartbeatRuns.$inferSelect;
  readonly issue: typeof issues.$inferSelect;
  readonly agent: typeof agents.$inferSelect;
};

function boundedLimit(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value)
    ? Math.max(1, Math.min(value, 200))
    : 50;
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 240) {
    throw new Error("paperclip_runner_semantic_input_invalid");
  }
  return value;
}

function jsonValue(value: unknown): PaperclipJsonValue {
  return JSON.parse(JSON.stringify(value)) as PaperclipJsonValue;
}

function activeAgentStatus(status: string): "active" | "inactive" {
  return ["paused", "terminated", "pending_approval", "error"].includes(status)
    ? "inactive"
    : "active";
}

/**
 * Run-scoped semantic authority for the hidden native coordinator.
 * This first server slice binds only same-task read operations. A catalog
 * entry remains undiscoverable until a later PR adds its guarded binding.
 */
export class PaperclipRunnerSemanticAuthority {
  readonly #db: Db;
  readonly #binding: PaperclipRunnerSemanticBinding;
  readonly #dispatcher: PaperclipSemanticDispatcher;
  #fullContextSnapshot: { snapshot: NativeTaskContextSnapshot; scopeIssueIds: string[]; scopeProjectId: string | null } | null = null;

  constructor(db: Db, binding: PaperclipRunnerSemanticBinding) {
    this.#db = db;
    this.#binding = structuredClone(binding);
    this.#dispatcher = new PaperclipSemanticDispatcher({
      contextProvider: (runId) => this.#context(runId),
      bindings: READ_OPERATION_IDS.map((operationId) =>
        this.#readBinding(operationId),
      ),
    });
  }

  listAlwaysAvailableTools(): Promise<
    readonly PaperclipSemanticToolDefinition[]
  > {
    return this.#dispatcher.listAlwaysAvailableTools(this.#binding.runId);
  }

  dispatch(
    call: Omit<PaperclipSemanticToolCall, "runId">,
  ): Promise<PaperclipSemanticToolResult> {
    return this.#dispatcher.dispatch({ ...call, runId: this.#binding.runId });
  }

  authorizationRecords(): readonly PaperclipSemanticAuthorizationRecord[] {
    return this.#dispatcher.authorizationRecords();
  }

  #readBinding(
    operationId: (typeof READ_OPERATION_IDS)[number],
  ): PaperclipSemanticActionBinding {
    return {
      operationId,
      execute: async (invocation) => {
        const input = invocation.input;
        const cached = operationId === "get_task_context" && input.view === "full" && Number(input.offset) > 0 &&
          input.contextDigest === this.#fullContextSnapshot?.snapshot.contextDigest ? this.#fullContextSnapshot : null;
        const context = await this.#loadBoundContext(Boolean(cached));
        this.#assertActiveContext(context, true);
        switch (operationId) {
          case "get_task_context": {
            if (cached) {
              const cachedAccess = this.#contextAccess(context);
              const [permitted, projectDecisions] = await Promise.all([
                readableNativeTaskContextIssueIds(this.#db, cachedAccess, cached.scopeIssueIds),
                cached.scopeProjectId
                  ? authorizationService(this.#db).decideReads(cachedAccess.actor, [
                      { type: "project", companyId: this.#binding.companyId, projectId: cached.scopeProjectId },
                    ])
                  : Promise.resolve(null),
              ]);
              if (
                cached.scopeIssueIds.some((id) => !permitted.has(id)) ||
                (projectDecisions && !projectDecisions[0]?.allowed)
              ) {
                this.#fullContextSnapshot = null;
                return { value: { outcome: "failed", code: "paperclip_runner_context_access_revoked", retryable: false,
                  message: "Task context snapshot is no longer accessible. Start a new full context read." }, references: [] };
              }
              return { value: jsonValue(pageNativeTaskContextSnapshot(cached.snapshot, input)),
                references: [{ kind: "task", id: context.issue.id }] };
            }
            const contextAccess = this.#contextAccess(context);
            const projectContext = await loadAuthorizedTaskProjectContext(this.#db, {
              companyId: this.#binding.companyId,
              projectId: context.issue.projectId,
              actor: contextAccess.actor,
            });
            const taskContext = {
                ...((input as Record<string, unknown>).view === "full"
                  ? await authorizedRunExecutionContinuation(this.#db, contextAccess,
                    context.run.contextSnapshot, this.#binding.issueId) : {}),
                company: { id: this.#binding.companyId },
                actor: {
                  id: context.agent.id, name: context.agent.name, role: context.agent.role,
                  title: context.agent.title, capabilities: context.agent.capabilities,
                },
                taskQuestionContext: await readTaskQuestionContext(this.#db, {
                  ...this.#binding, conversationMode: isConversation(context.issue),
                }),
                activeTask: {
                  id: context.issue.id, identifier: context.issue.identifier, title: context.issue.title,
                  description: context.issue.description, status: context.issue.status,
                  statusVersion: context.issue.statusVersion, priority: context.issue.priority,
                  workMode: context.issue.workMode, parentId: context.issue.parentId,
                  projectId: context.issue.projectId, goalId: context.issue.goalId,
                  executionRunId: context.issue.executionRunId,
                },
                ...(projectContext.length > 0 ? { projectContext } : {}),
                run: { id: context.run.id, status: context.run.status, invocationSource: context.run.invocationSource },
            };
            const snapshot = input.view === "full" ? prepareNativeTaskContextSnapshot(taskContext) : null;
            const projectContextIssueIds = projectContext
              .map((item) => item.issueId)
              .filter((id): id is string => typeof id === "string" && id.length > 0);
            this.#fullContextSnapshot = snapshot && snapshot.byteSize <= NATIVE_TASK_CONTEXT_SNAPSHOT_MAX_BYTES
              ? {
                  snapshot,
                  scopeProjectId: projectContext.length > 0 ? context.issue.projectId : null,
                  scopeIssueIds: [...new Set([this.#binding.issueId,
                    ...projectContextIssueIds,
                    ...continuationReviewIssueIds(taskContext.executionContinuation)])],
                }
              : null;
            return {
              value: jsonValue(snapshot ? pageNativeTaskContextSnapshot(snapshot, input) : fitNativeTaskContext(taskContext)),
              references: [{ kind: "task", id: context.issue.id }],
            };
          }
          case "get_task_history": {
            const rowsRead = this.#db
              .select({
                id: issueComments.id,
                body: issueComments.body,
                origin: issueComments.origin,
                authorAgentId: issueComments.authorAgentId,
                authorUserId: issueComments.authorUserId,
                createdAt: issueComments.createdAt,
                updatedAt: issueComments.updatedAt,
              })
              .from(issueComments)
              .where(
                and(
                  eq(issueComments.companyId, this.#binding.companyId),
                  eq(issueComments.issueId, this.#binding.issueId),
                  isNull(issueComments.deletedAt),
                ),
              )
              .orderBy(desc(issueComments.createdAt))
              .limit(boundedLimit(input.limit));
            const [rows, questionContext] = await Promise.all([
              rowsRead,
              taskHistoryQuestionContext(this.#db, { ...this.#binding, conversationMode: isConversation(context.issue) }),
            ]);
            await recordTaskHistoryRead(this.#db, { companyId: this.#binding.companyId, agentId: this.#binding.agentId,
              runId: this.#binding.runId, comments: rows }).catch(error =>
              logger.warn({ err: error, runId: this.#binding.runId }, "could not record the task history a run read"));
            const comments = rows.reverse().map(({ updatedAt: _updatedAt, ...row }) => ({
              ...row,
              body: fastResponseHistoryBody(row),
            }));
            const arrived = await commentsArrivedDuringRun(this.#db, { companyId: this.#binding.companyId,
              runId: this.#binding.runId, agentId: this.#binding.agentId, comments: rows }).catch(() => [] as string[]);
            return {
              value: jsonValue({ comments, ...questionContext, ...taskHistoryHandlingGuidance(arrived) }),
              references: [{ kind: "task", id: context.issue.id }],
            };
          }
          case "list_documents": {
            const rows = await this.#db
              .select({
                key: issueDocuments.key,
                id: documents.id,
                title: documents.title,
                format: documents.format,
                latestRevisionId: documents.latestRevisionId,
                latestRevisionNumber: documents.latestRevisionNumber,
                lockedAt: documents.lockedAt,
                updatedAt: documents.updatedAt,
              })
              .from(issueDocuments)
              .innerJoin(documents, eq(documents.id, issueDocuments.documentId))
              .where(
                and(
                  eq(issueDocuments.companyId, this.#binding.companyId),
                  eq(issueDocuments.issueId, this.#binding.issueId),
                  eq(documents.companyId, this.#binding.companyId),
                ),
              );
            return {
              value: jsonValue({ documents: rows }),
              references: rows.map((row) => ({
                kind: "document_revision" as const,
                id: row.latestRevisionId ?? row.id,
              })),
            };
          }
          case "read_document": {
            const key = requiredString(input.key);
            const [row] = await this.#db
              .select({
                key: issueDocuments.key,
                id: documents.id,
                title: documents.title,
                format: documents.format,
                body: documents.latestBody,
                latestRevisionId: documents.latestRevisionId,
                latestRevisionNumber: documents.latestRevisionNumber,
                lockedAt: documents.lockedAt,
                updatedAt: documents.updatedAt,
              })
              .from(issueDocuments)
              .innerJoin(documents, eq(documents.id, issueDocuments.documentId))
              .where(
                and(
                  eq(issueDocuments.companyId, this.#binding.companyId),
                  eq(issueDocuments.issueId, this.#binding.issueId),
                  eq(issueDocuments.key, key),
                  eq(documents.companyId, this.#binding.companyId),
                ),
              )
              .limit(1);
            if (!row) throw new Error("paperclip_runner_document_not_found");
            return {
              value: jsonValue({ document: row }),
              references: [
                {
                  kind: "document_revision",
                  id: row.latestRevisionId ?? row.id,
                },
              ],
            };
          }
          case "list_document_revisions": {
            const key = requiredString(input.key);
            const rows = await this.#db
              .select({
                id: documentRevisions.id,
                revisionNumber: documentRevisions.revisionNumber,
                title: documentRevisions.title,
                format: documentRevisions.format,
                body: documentRevisions.body,
                changeSummary: documentRevisions.changeSummary,
                createdByAgentId: documentRevisions.createdByAgentId,
                createdByUserId: documentRevisions.createdByUserId,
                createdAt: documentRevisions.createdAt,
              })
              .from(issueDocuments)
              .innerJoin(
                documentRevisions,
                eq(documentRevisions.documentId, issueDocuments.documentId),
              )
              .where(
                and(
                  eq(issueDocuments.companyId, this.#binding.companyId),
                  eq(issueDocuments.issueId, this.#binding.issueId),
                  eq(issueDocuments.key, key),
                  eq(documentRevisions.companyId, this.#binding.companyId),
                ),
              )
              .orderBy(desc(documentRevisions.revisionNumber))
              .limit(boundedLimit(input.limit));
            return {
              value: jsonValue({ revisions: rows }),
              references: rows.map((row) => ({
                kind: "document_revision" as const,
                id: row.id,
              })),
            };
          }
        }
      },
    };
  }

  async #context(requestedRunId: string): Promise<PaperclipSemanticRunContext> {
    if (requestedRunId !== this.#binding.runId) {
      throw new Error("paperclip_runner_semantic_run_mismatch");
    }
    const context = await this.#loadBoundContext(true);
    this.#assertActiveContext(context, false);
    return {
      runId: context.run.id,
      companyId: context.run.companyId,
      actor: {
        id: context.agent.id,
        companyId: context.agent.companyId,
        status: activeAgentStatus(context.agent.status),
        role: context.agent.role,
        claims: [],
      },
      activeTask: {
        id: context.issue.id,
        companyId: context.issue.companyId,
        assigneeActorId: context.issue.assigneeAgentId,
        executionRunId: context.issue.executionRunId,
        status: context.issue.status,
        workMode: context.issue
          .workMode as PaperclipSemanticRunContext["activeTask"]["workMode"],
      },
      delegatedClaims: [],
    };
  }

  #contextAccess(context: BoundContext) {
    return { companyId: this.#binding.companyId,
      actor: { type: "agent" as const, agentId: this.#binding.agentId, companyId: this.#binding.companyId,
        runId: this.#binding.runId, source: "agent_jwt" as const, onBehalfOfUserId: context.run.responsibleUserId,
        keyScope: nativeRunKeyScope({ ...this.#binding, workMode: context.issue.workMode, contextSnapshot: context.run.contextSnapshot }) },
      channelActor: buildRunnerChannelActor({ ...this.#binding, agentName: context.agent.name,
        agentRole: context.agent.role, responsibleUserId: context.run.responsibleUserId }) };
  }

  async #loadBoundContext(omitTaskText = false): Promise<BoundContext> {
    const [row] = await this.#db
      .select({ run: { ...getTableColumns(heartbeatRuns),
        contextSnapshot: omitTaskText ? sql<Record<string, unknown> | null>`jsonb_build_object(
          'paperclipAgentJwtScope', ${heartbeatRuns.contextSnapshot}->'paperclipAgentJwtScope',
          'paperclipSkillTest', ${heartbeatRuns.contextSnapshot}->'paperclipSkillTest',
          'paperclipIssue', jsonb_build_object('workMode', ${heartbeatRuns.contextSnapshot}->'paperclipIssue'->'workMode'))`
          : heartbeatRuns.contextSnapshot,
      }, issue: { ...getTableColumns(issues),
        description: omitTaskText ? sql<string | null>`null` : issues.description,
      }, agent: agents })
      .from(heartbeatRuns)
      .innerJoin(
        issues,
        and(
          eq(issues.id, heartbeatRuns.nativeIssueId),
          eq(issues.companyId, heartbeatRuns.companyId),
        ),
      )
      .innerJoin(
        agents,
        and(
          eq(agents.id, heartbeatRuns.agentId),
          eq(agents.companyId, heartbeatRuns.companyId),
        ),
      )
      .where(
        and(
          eq(heartbeatRuns.id, this.#binding.runId),
          eq(heartbeatRuns.companyId, this.#binding.companyId),
          eq(heartbeatRuns.agentId, this.#binding.agentId),
          eq(heartbeatRuns.nativeIssueId, this.#binding.issueId),
          eq(heartbeatRuns.runtimeMode, "native"),
        ),
      )
      .limit(1);
    if (!row) throw new Error("paperclip_runner_semantic_binding_not_found");
    return row;
  }

  #assertActiveContext(context: BoundContext, requireOwnership: boolean): void {
    if (
      !["queued", "running"].includes(context.run.status) ||
      activeAgentStatus(context.agent.status) !== "active" ||
      (requireOwnership &&
        (context.issue.assigneeAgentId !== this.#binding.agentId ||
          context.issue.executionRunId !== this.#binding.runId))
    ) {
      throw new Error("paperclip_runner_semantic_binding_inactive");
    }
  }
}
