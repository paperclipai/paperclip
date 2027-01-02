import { notifyIssueAttentionRetentionWork } from "../retention-work-notifications.js";
import {
  agents,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
  statusDecisions,
  type Db,
} from "@paperclipai/db";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { inUuidArray, textAsUuid } from "../../database-id-filter.js";
import { agentReportingChainJsonbSubquery, type AgentReportingChainRow } from "../../lib/agent-reporting-chain.js";
import { evaluateAgentInvokability, evaluateAgentInvokabilityFromDb } from "../agent-invokability.js";
import { canonicalizeStoredResolverPolicy } from "../issue-thread-interaction-resolution.js";

export type NativeReviewAssignmentContext = {
  nativeReviewInteractionId: string;
  nativeReviewDecisionId: string;
};

type ReviewPayload = {
  version?: number;
  prompt?: string;
  target?: { type?: string; key?: string; revisionId?: string } | null;
  toolAction?: unknown;
  secretProposal?: unknown;
};
type InteractionFacts = Pick<typeof issueThreadInteractions.$inferSelect,
  "id" | "companyId" | "issueId" | "kind" | "status" | "sourceRunId" | "addresseeAgentId" |
  "addresseeUserId" | "effectiveResolverPolicy" | "resolverPolicyProvenance" |
  "resolvedByAgentId" | "resolvedByRunId"> & { payload: ReviewPayload };
type DecisionFacts = Pick<typeof statusDecisions.$inferSelect,
  "id" | "companyId" | "issueId" | "runId" | "decisionJson" | "applicationState">;
type SourceRunFacts = Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "agentId" | "nativeIssueId">;

export type NativeReviewAssignmentFacts = {
  companyId: string;
  issueId: string;
  agentId: string;
  issueStatus: string;
  issueStatusVersion: number;
  issueLastStatusDecisionId: string | null;
  issueAssigneeAgentId: string | null;
  issueExecutionRunId?: string | null;
  interaction: InteractionFacts;
  decision: DecisionFacts;
  sourceRun: SourceRunFacts;
  agentInvokable: boolean;
  actingRun?: {
    id: string;
    companyId: string;
    agentId: string;
    status: string;
    nativeIssueId: string | null;
    contextSnapshot: Record<string, unknown> | null;
  };
  allowResolvedByRunId?: string;
};

export type NativeReviewAssignment = {
  interaction: typeof issueThreadInteractions.$inferSelect;
  sourceDecision: typeof statusDecisions.$inferSelect;
  sourceRun: typeof heartbeatRuns.$inferSelect;
};

export function readNativeReviewAssignmentContext(
  snapshot: unknown,
): NativeReviewAssignmentContext | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const value = snapshot as Record<string, unknown>;
  const interactionId = value.nativeReviewInteractionId;
  const decisionId = value.nativeReviewDecisionId;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (typeof interactionId !== "string" || !uuid.test(interactionId)) return null;
  if (typeof decisionId !== "string" || !uuid.test(decisionId)) return null;
  return { nativeReviewInteractionId: interactionId, nativeReviewDecisionId: decisionId };
}

function isNativeCompletionReview(interaction: InteractionFacts, decisionId: string) {
  const target = interaction.payload?.target;
  return target?.type === "custom"
    && target.key === "native_completion_review"
    && target.revisionId === decisionId;
}

export function validateNativeReviewAssignmentFacts(input: NativeReviewAssignmentFacts): boolean {
  const { interaction, decision, sourceRun } = input;
  if (!input.agentInvokable) return false;
  if (input.issueAssigneeAgentId !== sourceRun?.agentId) return false;
  if (sourceRun?.agentId === input.agentId) return false;
  if (!interaction || interaction.companyId !== input.companyId || interaction.issueId !== input.issueId) return false;
  if (!decision || decision.companyId !== input.companyId || decision.issueId !== input.issueId) return false;
  if (decision.applicationState !== "applied") return false;
  if (!sourceRun || sourceRun.companyId !== input.companyId || sourceRun.nativeIssueId !== input.issueId) return false;
  if (interaction.kind !== "request_confirmation") return false;
  if (interaction.sourceRunId !== decision.runId || interaction.sourceRunId !== sourceRun.id) return false;
  if (interaction.addresseeAgentId !== input.agentId) return false;
  if (interaction.addresseeUserId) return false;
  if (interaction.payload?.toolAction || interaction.payload?.secretProposal) return false;
  if (!isNativeCompletionReview(interaction, decision.id)) return false;

  if (input.actingRun) {
    const actingContext = readNativeReviewAssignmentContext(
      input.actingRun.contextSnapshot,
    );
    if (
      input.actingRun.id.length === 0 ||
      input.actingRun.companyId !== input.companyId ||
      input.actingRun.agentId !== input.agentId ||
      input.actingRun.status !== "running" ||
      input.actingRun.nativeIssueId !== input.issueId ||
      (input.issueExecutionRunId !== undefined &&
        input.issueExecutionRunId !== input.actingRun.id) ||
      !actingContext ||
      actingContext.nativeReviewInteractionId !== interaction.id ||
      actingContext.nativeReviewDecisionId !== decision.id
    ) return false;
    const context = input.actingRun.contextSnapshot ?? {};
    if (context.issueId !== undefined && context.issueId !== input.issueId)
      return false;
    if (context.sourceRunId !== undefined && context.sourceRunId !== sourceRun.id)
      return false;
    if (context.revisionId !== undefined && context.revisionId !== decision.id)
      return false;
  }

  const policy = canonicalizeStoredResolverPolicy(
    interaction.effectiveResolverPolicy,
    interaction.resolverPolicyProvenance,
  );
  if (policy === "human_only") return false;
  if (interaction.status === "pending") {
    if (input.issueStatus !== "in_review") return false;
    if (input.issueLastStatusDecisionId !== decision.id) return false;
    const projected = Number(decision.decisionJson?.projectedStatusVersion);
    return Number.isFinite(projected) && input.issueStatusVersion === projected;
  }
  return (interaction.status === "accepted" || interaction.status === "rejected")
    && typeof input.allowResolvedByRunId === "string"
    && interaction.resolvedByRunId === input.allowResolvedByRunId
    && interaction.resolvedByAgentId === input.agentId;
}

export async function activeNativeReviewRunIds(db: Pick<Db, "select">, companyId: string, runIds: string[]): Promise<Set<string>> {
  const source = alias(heartbeatRuns, "review_source");
  const rows = await db.select({
    actingRun: {
      id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status, nativeIssueId: heartbeatRuns.nativeIssueId, contextSnapshot: heartbeatRuns.contextSnapshot,
    },
    issueId: issues.id, issueStatus: issues.status, issueStatusVersion: issues.statusVersion,
    issueAssigneeAgentId: issues.assigneeAgentId, issueLastStatusDecisionId: issues.lastStatusDecisionId,
    executionRunId: issues.executionRunId,
    reviewer: { id: agents.id, companyId: agents.companyId, name: agents.name, status: agents.status, reportsTo: agents.reportsTo },
    chain: agentReportingChainJsonbSubquery(sql`${agents.companyId}`, sql`${agents.reportsTo}`),
    sourceRun: { id: source.id, companyId: source.companyId, agentId: source.agentId, nativeIssueId: source.nativeIssueId },
    decision: { id: statusDecisions.id, companyId: statusDecisions.companyId, issueId: statusDecisions.issueId,
      runId: statusDecisions.runId, applicationState: statusDecisions.applicationState, decisionJson: statusDecisions.decisionJson },
    interaction: {
      id: issueThreadInteractions.id, companyId: issueThreadInteractions.companyId, issueId: issueThreadInteractions.issueId,
      kind: issueThreadInteractions.kind, status: issueThreadInteractions.status, sourceRunId: issueThreadInteractions.sourceRunId,
      addresseeAgentId: issueThreadInteractions.addresseeAgentId, addresseeUserId: issueThreadInteractions.addresseeUserId,
      effectiveResolverPolicy: issueThreadInteractions.effectiveResolverPolicy,
      resolverPolicyProvenance: issueThreadInteractions.resolverPolicyProvenance,
      resolvedByAgentId: issueThreadInteractions.resolvedByAgentId, resolvedByRunId: issueThreadInteractions.resolvedByRunId,
      payload: issueThreadInteractions.payload,
    },
  }).from(heartbeatRuns)
    .innerJoin(issues, and(eq(issues.companyId, heartbeatRuns.companyId), eq(issues.id, heartbeatRuns.nativeIssueId)))
    .innerJoin(agents, and(eq(agents.companyId, heartbeatRuns.companyId), eq(agents.id, heartbeatRuns.agentId)))
    .innerJoin(issueThreadInteractions, and(
      eq(issueThreadInteractions.companyId, issues.companyId), eq(issueThreadInteractions.issueId, issues.id),
      eq(issueThreadInteractions.id, textAsUuid(sql`${heartbeatRuns.contextSnapshot} ->> 'nativeReviewInteractionId'`)),
    ))
    .innerJoin(statusDecisions, and(
      eq(statusDecisions.companyId, issues.companyId), eq(statusDecisions.issueId, issues.id),
      eq(statusDecisions.id, textAsUuid(sql`${heartbeatRuns.contextSnapshot} ->> 'nativeReviewDecisionId'`)),
    ))
    .innerJoin(source, and(eq(source.companyId, issues.companyId), eq(source.id, statusDecisions.runId), eq(source.nativeIssueId, issues.id)))
    .where(and(eq(heartbeatRuns.companyId, companyId), inUuidArray(heartbeatRuns.id, runIds)));
  const valid = new Set<string>();
  for (const { reviewer, chain, executionRunId, interaction, ...facts } of rows) {
    const managers = typeof chain === "string" ? JSON.parse(chain) as AgentReportingChainRow[] : chain;
    if (validateNativeReviewAssignmentFacts({
      ...facts, companyId, agentId: reviewer.id, agentInvokable: evaluateAgentInvokability(reviewer, managers).invokable,
      issueStatusVersion: Number(facts.issueStatusVersion), interaction: interaction as InteractionFacts,
      issueExecutionRunId: interaction.status === "pending" ? executionRunId : undefined,
      allowResolvedByRunId: facts.actingRun.id,
    })) valid.add(facts.actingRun.id);
  }
  return valid;
}

type NativeReviewAssignmentInput = {
  companyId: string;
  issueId: string;
  agentId: string;
  contextSnapshot: unknown;
  actingRunId?: string;
  issueExecutionRunId?: string | null;
  allowResolvedByRunId?: string;
  requireAgentInvokable?: boolean;
};

async function loadNativeReviewAssignmentRows(db: Db, input: NativeReviewAssignmentInput) {
  const context = readNativeReviewAssignmentContext(input.contextSnapshot);
  if (!context) return null;
  const issue = await db.select().from(issues).where(and(
    eq(issues.companyId, input.companyId), eq(issues.id, input.issueId),
  )).limit(1).then((rows) => rows[0] ?? null);
  const agent = await db.select().from(agents).where(and(
    eq(agents.companyId, input.companyId), eq(agents.id, input.agentId),
  )).limit(1).then((rows) => rows[0] ?? null);
  if (!issue || !agent) return null;
  const interaction = await db.select().from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.id, context.nativeReviewInteractionId),
    eq(issueThreadInteractions.companyId, input.companyId),
    eq(issueThreadInteractions.issueId, input.issueId),
  )).limit(1).then((rows) => rows[0] ?? null);
  const decision = await db.select().from(statusDecisions).where(and(
    eq(statusDecisions.id, context.nativeReviewDecisionId),
    eq(statusDecisions.companyId, input.companyId),
    eq(statusDecisions.issueId, input.issueId),
  )).limit(1).then((rows) => rows[0] ?? null);
  if (!interaction || !decision) return null;
  const sourceRun = await db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.id, decision.runId),
    eq(heartbeatRuns.companyId, input.companyId),
    eq(heartbeatRuns.agentId, issue.assigneeAgentId ?? "00000000-0000-0000-0000-000000000000"),
    eq(heartbeatRuns.nativeIssueId, input.issueId),
  )).limit(1).then((rows) => rows[0] ?? null);
  if (!sourceRun) return null;
  const actingRun = input.actingRunId
    ? await db.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.id, input.actingRunId),
        eq(heartbeatRuns.companyId, input.companyId),
        eq(heartbeatRuns.agentId, input.agentId),
      )).limit(1).then((rows) => rows[0] ?? null)
    : undefined;
  if (input.actingRunId && !actingRun) return null;
  return { issue, agent, interaction, decision, sourceRun, actingRun };
}

function nativeReviewAssignmentFacts(
  input: NativeReviewAssignmentInput,
  loaded: NonNullable<Awaited<ReturnType<typeof loadNativeReviewAssignmentRows>>>,
  agentInvokable: boolean,
): NativeReviewAssignmentFacts {
  return {
    companyId: input.companyId,
    issueId: input.issueId,
    agentId: input.agentId,
    issueStatus: loaded.issue.status,
    issueStatusVersion: Number(loaded.issue.statusVersion),
    issueLastStatusDecisionId: loaded.issue.lastStatusDecisionId,
    issueAssigneeAgentId: loaded.issue.assigneeAgentId,
    interaction: loaded.interaction as InteractionFacts,
    decision: loaded.decision,
    sourceRun: loaded.sourceRun,
    agentInvokable,
    actingRun: loaded.actingRun
      ? {
          id: loaded.actingRun.id,
          companyId: loaded.actingRun.companyId,
          agentId: loaded.actingRun.agentId,
          status: loaded.actingRun.status,
          nativeIssueId: loaded.actingRun.nativeIssueId,
          contextSnapshot: loaded.actingRun.contextSnapshot,
        }
      : undefined,
    issueExecutionRunId: input.issueExecutionRunId,
    allowResolvedByRunId: input.allowResolvedByRunId,
  };
}

export type NativeReviewAssignmentStatus =
  | { kind: "assigned"; assignment: NativeReviewAssignment }
  | { kind: "agent_uninvokable" }
  | { kind: "gone" };

export async function getNativeReviewAssignmentStatus(
  db: Db,
  input: NativeReviewAssignmentInput,
): Promise<NativeReviewAssignmentStatus> {
  const loaded = await loadNativeReviewAssignmentRows(db, input);
  if (!loaded) return { kind: "gone" };
  if (!validateNativeReviewAssignmentFacts(nativeReviewAssignmentFacts(input, loaded, true)))
    return { kind: "gone" };
  const invokability = input.requireAgentInvokable === false
    ? { invokable: true }
    : await evaluateAgentInvokabilityFromDb(db, loaded.agent);
  if (!invokability.invokable) return { kind: "agent_uninvokable" };
  return {
    kind: "assigned",
    assignment: {
      interaction: loaded.interaction,
      sourceDecision: loaded.decision,
      sourceRun: loaded.sourceRun,
    },
  };
}

export async function getNativeReviewAssignment(
  db: Db,
  input: NativeReviewAssignmentInput,
): Promise<NativeReviewAssignment | null> {
  const status = await getNativeReviewAssignmentStatus(db, input);
  return status.kind === "assigned" ? status.assignment : null;
}


/** Claim the normal issue execution lock without changing the worker assignee. */
export async function claimNativeReviewExecutionLock(db: Db, input: {
  companyId: string;
  issueId: string;
  agentId: string;
  runId: string;
  contextSnapshot: unknown;
  agentNameKey: string | null;
  claimedAt: Date;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    const issue = await tx.select({ id: issues.id }).from(issues).where(and(
      eq(issues.id, input.issueId), eq(issues.companyId, input.companyId),
    )).for("update").limit(1).then((rows) => rows[0]);
    if (!issue || !await getNativeReviewAssignment(tx as unknown as Db, input)) return false;
    const run = await tx.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, input.agentId),
    )).limit(1).then((rows) => rows[0]);
    const admitted = readNativeReviewAssignmentContext(run?.contextSnapshot);
    const expected = readNativeReviewAssignmentContext(input.contextSnapshot);
    if (!run || !["queued", "running"].includes(run.status) || !admitted || !expected
      || admitted.nativeReviewInteractionId !== expected.nativeReviewInteractionId
      || admitted.nativeReviewDecisionId !== expected.nativeReviewDecisionId) return false;
    await notifyIssueAttentionRetentionWork(tx, { companyId: input.companyId, issueId: input.issueId, runId: input.runId });
    const claimed = await tx.update(issues).set({
      executionRunId: input.runId,
      executionAgentNameKey: input.agentNameKey,
      executionLockedAt: input.claimedAt,
      updatedAt: input.claimedAt,
    }).where(and(
      eq(issues.id, input.issueId), eq(issues.companyId, input.companyId),
      or(isNull(issues.executionRunId), eq(issues.executionRunId, input.runId)),
    )).returning({ id: issues.id });
    return claimed.length === 1;
  });
}
