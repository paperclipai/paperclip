import { agents, approvals, companyMemberships, heartbeatRuns, issueComments, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, eq, isNull, sql } from "drizzle-orm";
import { inTextArray, inUuidArray } from "../../database-id-filter.js";
import { filterReadableAgentsForPrivacy } from "../../services/agent-privacy.js";
import { approvalReadSqlCondition, authorizationService, type AuthorizationActor } from "../../services/authorization.js";
import { buildRunnerChannelActor, resolveAccessibleTaskChannelPaths } from "../../services/native-runtime/native-task-channels.js";
import { nativeRunKeyScope } from "../../services/native-runtime/native-skill-test-scope.js";
import {
  continuationReviewIssueIds, readableNativeTaskContextIssueIds, reviewOutcomeIssueIds,
} from "../../services/native-runtime/native-task-context-access.js";
import { McpOAuthError } from "../../services/public-mcp/oauth.js";
import { duetRunFields } from "./duet-authority.js";
import { assignmentStopRequested } from "./dot-assignment-fencing.js";

type Row = Record<string, unknown>;
const record = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const denied = () => new McpOAuthError("access_denied", "This saved result is no longer available. Request a fresh read.", 403);
function ids(values: unknown, key = "id") {
  if (!Array.isArray(values)) throw denied();
  return validatedIds(values.map(value => record(value)[key]));
}
function validatedIds(values: unknown) {
  if (!Array.isArray(values)) throw denied();
  const result = new Set<string>();
  for (const id of values) {
    if (typeof id !== "string" || !isUuidLike(id)) throw denied();
    result.add(id);
  }
  return [...result];
}

async function checkComments(db: Db, companyId: string, issueId: string, commentIds: string[]) {
  if (!commentIds.length) return;
  const rows = await db.select({ id: issueComments.id }).from(issueComments).where(and(
    eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
    isNull(issueComments.deletedAt), inUuidArray(issueComments.id, commentIds),
  ));
  if (rows.length !== commentIds.length) throw denied();
}

const scopedReads = new Set(["search_tasks", "get_task_context", "get_approval_context",
  "get_approval", "list_approvals", "get_agent", "list_agents", "list_people",
  "get_task_history", "read_current_wake_comments"]);

function isReadError(result: Row) {
  if (Object.keys(result).every(key => ["error", "message", "code", "outcome"].includes(key))) return true;
  // #recoverRead encodes a known read failure as a single text item. Never
  // allow this envelope to bypass checks on additional result data.
  if (result.success !== false || Object.keys(result).length !== 2 ||
    !Array.isArray(result.contentItems) || result.contentItems.length !== 1) return false;
  const item = record(result.contentItems[0]);
  return Object.keys(item).length === 2 && item.type === "inputText" && typeof item.text === "string";
}

/** Runner receipts are immutable, but the right to see other records in them can change.
 * Authorize the entire result for both the first delivery and every replay. Never run the tool again. */
export async function observeDuetReceipt(
  db: Db, binding: { companyId: string; agentId: string; operatorId?: string },
  runId: string, command: Row, outcome: Row,
): Promise<Row> {
  const tool = record(command.input).name;
  if (command.action !== "tool" || typeof tool !== "string" || !scopedReads.has(tool)) return outcome;
  if (outcome.status === "rejected" && outcome.result == null) return outcome;
  const result = record(outcome.result);
  if (outcome.isError === true && outcome.result === result && isReadError(result)) return outcome;
  const { companyId, agentId, operatorId } = binding;
  if (!operatorId) throw denied();
  const [run] = await db.select({ ...duetRunFields,
    contextSnapshot: sql<Row>`jsonb_build_object(
      'paperclipAgentJwtScope', ${heartbeatRuns.contextSnapshot}->'paperclipAgentJwtScope',
      'paperclipSkillTest', ${heartbeatRuns.contextSnapshot}->'paperclipSkillTest',
      'paperclipIssue', jsonb_build_object('workMode', ${heartbeatRuns.contextSnapshot}#>>'{paperclipIssue,workMode}')
    )`,
    agentName: agents.name, agentRole: agents.role }).from(heartbeatRuns)
    .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, companyId)))
    .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.id, runId)));
  const issueId = run?.nativeIssueId ?? run?.issueId;
  if (!run || !issueId || assignmentStopRequested(run.resultJson)) throw denied();
  const actor: AuthorizationActor = { type: "agent", source: "agent_jwt", companyId, agentId, runId,
    onBehalfOfUserId: run.responsibleUserId, authorizingUserId: operatorId,
    keyScope: nativeRunKeyScope({ issueId, contextSnapshot: run.contextSnapshot }) };

  if (tool === "list_people") {
    if (!Array.isArray(outcome.result)) throw denied();
    const userIds = outcome.result.map(person => {
      const id = record(person).id;
      if (typeof id !== "string" || !id) throw denied();
      return id;
    });
    const rows = await db.select({ id: companyMemberships.principalId }).from(companyMemberships).where(and(
      eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.status, "active"), inTextArray(companyMemberships.principalId, userIds),
    ));
    if (rows.length !== userIds.length) throw denied();
    return outcome;
  }
  if (tool === "get_task_history" || tool === "read_current_wake_comments") {
    if (!Array.isArray(result.comments)) throw denied();
    const comments = tool === "get_task_history" ? result.comments
      : result.comments.filter(comment => !["deleted", "missing"].includes(String(record(comment).state)));
    await checkComments(db, companyId, issueId, ids(comments));
    return outcome;
  }
  if (tool === "get_agent" || tool === "list_agents") {
    const agentIds = ids(tool === "get_agent" ? [result.actor] : result.actors);
    const rows = await db.select({
      id: agents.id, companyId: agents.companyId, visibility: agents.visibility,
      privacyOwnerUserId: agents.privacyOwnerUserId, ownerTeamId: agents.ownerTeamId,
    }).from(agents).where(and(eq(agents.companyId, companyId), inUuidArray(agents.id, agentIds)));
    if ((await filterReadableAgentsForPrivacy(db, companyId, actor, rows)).length !== agentIds.length) throw denied();
    return outcome;
  }
  if (tool === "get_approval" || tool === "get_approval_context" || tool === "list_approvals") {
    const approvalIds = ids(tool === "list_approvals" ? result.approvals : [result.approval]);
    const rows = await db.select({ id: approvals.id }).from(approvals).where(and(eq(approvals.companyId, companyId),
      inUuidArray(approvals.id, approvalIds), await approvalReadSqlCondition(db, actor)));
    if (rows.length !== approvalIds.length) throw denied();
    if (tool !== "get_approval_context") return outcome;
  }

  const taskIds = new Set([issueId]);
  let channelIds: string[];
  let projectId: unknown;
  let response = outcome;
  if (tool !== "get_task_context") {
    for (const id of ids(result.tasks)) taskIds.add(id);
    channelIds = savedChannelIds(result.tasks);
  } else if ("jsonText" in result) {
    const { duetReceiptScope, ...page } = result;
    const scope = record(duetReceiptScope);
    const members = validatedIds(scope.issueIds);
    if (!members.includes(issueId)) throw denied();
    for (const id of members) taskIds.add(id);
    channelIds = validatedIds(scope.channelIds);
    await checkComments(db, companyId, issueId, validatedIds(scope.commentIds));
    projectId = scope.projectId;
    response = { ...outcome, result: page };
  } else {
    for (const id of ids(result.childTasks ?? [])) taskIds.add(id);
    channelIds = savedChannelIds([result.activeTask, ...(Array.isArray(result.childTasks) ? result.childTasks : [])]);
    for (const id of reviewOutcomeIssueIds(result.childReviewOutcomes)) taskIds.add(id);
    for (const id of continuationReviewIssueIds(result.executionContinuation)) taskIds.add(id);
    const source = record(result.sourcePlanApproval).sourceIssueId;
    if (typeof source === "string") taskIds.add(source);
    // Standalone project files have no issue ID. They still require project access.
    if (Array.isArray(result.projectContext) && result.projectContext.length) {
      projectId = record(result.activeTask).projectId;
      if (!projectId) throw denied();
      for (const id of validatedIds(result.projectContext.map(item => record(item).issueId).filter(id => id != null))) {
        taskIds.add(id);
      }
    }
  }
  if (projectId != null) {
    if (typeof projectId !== "string" || !isUuidLike(projectId) || !(await authorizationService(db).decide({
      actor, action: "project:read", resource: { type: "project", companyId, projectId },
    })).allowed) throw denied();
  }
  const channelActor = buildRunnerChannelActor({ companyId, agentId, agentName: run.agentName, agentRole: run.agentRole,
    responsibleUserId: run.responsibleUserId, useAuthorizingUser: true, externalAuthorizingUserId: operatorId });
  if (channelIds.length) {
    const { accessiblePaths } = await resolveAccessibleTaskChannelPaths(db, companyId, channelActor, channelIds);
    if (accessiblePaths.size !== channelIds.length) throw denied();
  }
  const readable = await readableNativeTaskContextIssueIds(db, {
    companyId, actor, channelActor, requireReadDecision: true,
  }, [...taskIds]);
  if (readable.size !== taskIds.size) throw denied();
  return response;
}

function savedChannelIds(tasks: unknown) {
  if (!Array.isArray(tasks)) throw denied();
  return validatedIds(tasks.map(task => record(task).channelId).filter(id => id != null));
}
