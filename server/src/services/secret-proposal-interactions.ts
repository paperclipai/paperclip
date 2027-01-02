import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { IssueThreadInteractionPayload } from "@paperclipai/shared";
import {
  agents,
  companySecretProposals,
  issues,
  issueThreadInteractions,
} from "@paperclipai/db";
import { notFound } from "../errors.js";
import { logActivity, logActivityAfterCommit } from "./activity-log.js";
import { notifyChatRunMilestones } from "./chat-run-milestone-notifications.js";

type Proposal = typeof companySecretProposals.$inferSelect;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function insertProposalConfirmationInteraction(
  txDb: Db,
  proposal: Proposal,
  input: {
    title: string;
    summary: string;
    payload: IssueThreadInteractionPayload;
  },
) {
  if (!proposal.originIssueId) return proposal;
  const [interaction] = await txDb
    .insert(issueThreadInteractions)
    .values({
      companyId: proposal.companyId,
      issueId: proposal.originIssueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "wake_assignee",
      requestedResolverPolicy: "human_only",
      effectiveResolverPolicy: "human_only",
      resolverPolicyProvenance: "explicit",
      effectiveResolverPolicySource: "governed_action",
      idempotencyKey: `secret-proposal:${proposal.id}`,
      sourceRunId: proposal.originRunId,
      title: input.title,
      summary: input.summary,
      createdByAgentId: proposal.proposedByAgentId,
      addresseeAgentId: null,
      payload: input.payload,
    })
    .returning();

  const [linked] = await txDb
    .update(companySecretProposals)
    .set({ interactionId: interaction.id, updatedAt: new Date() })
    .where(eq(companySecretProposals.id, proposal.id))
    .returning();
  await txDb
    .update(issues)
    .set({ updatedAt: new Date() })
    .where(eq(issues.id, proposal.originIssueId));
  await logActivity(txDb, {
    companyId: proposal.companyId,
    actorType: "agent",
    actorId: proposal.proposedByAgentId,
    action: "issue.thread_interaction_created",
    entityType: "issue",
    entityId: proposal.originIssueId,
    agentId: proposal.proposedByAgentId,
    runId: proposal.originRunId,
    details: {
      interactionId: interaction.id,
      interactionKind: "request_confirmation",
      interactionStatus: "pending",
      continuationPolicy: "wake_assignee",
      addresseeAgentId: null,
      requestedResolverPolicy: "human_only",
      effectiveResolverPolicy: "human_only",
      serverOwnedPayload: "secretProposal",
    },
  });
  return linked;
}

export async function createBindingInteraction(
  txDb: Db,
  proposal: Proposal,
  sourceSecretLabel: string,
) {
  if (!proposal.originIssueId || !proposal.targetId || !proposal.configPath) return proposal;
  const agentIds = Array.from(new Set([proposal.targetId, proposal.proposedByAgentId]));
  const agentRows = await txDb
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(and(inArray(agents.id, agentIds), eq(agents.companyId, proposal.companyId)));
  const agentNameById = new Map(agentRows.map((row) => [row.id, row.name]));
  const targetName = agentNameById.get(proposal.targetId);
  if (!targetName) throw notFound("Target agent not found");
  const proposerName = agentNameById.get(proposal.proposedByAgentId) ?? null;

  return insertProposalConfirmationInteraction(txDb, proposal, {
    title: "Confirm secret binding",
    summary: `Bind ${sourceSecretLabel} to ${targetName} as ${proposal.configPath}`,
    payload: {
      version: 1,
      prompt: `Bind secret ${sourceSecretLabel} to ${targetName} as ${proposal.configPath}?`,
      acceptLabel: "Create binding",
      rejectLabel: "Reject",
      rejectRequiresReason: true,
      rejectReasonLabel: "Why should this binding not be created?",
      allowDeclineReason: true,
      supersedeOnUserComment: false,
      secretProposal: {
        version: 1,
        proposalId: proposal.id,
        proposalKind: "binding",
        sourceSecretLabel,
        configPath: proposal.configPath,
        targetAgentId: proposal.targetId,
        targetAgentName: targetName,
        proposedByAgentId: proposal.proposedByAgentId,
        proposedByAgentName: proposerName,
        justification: proposal.justification,
        expiresAt: proposal.expiresAt.toISOString(),
      },
    },
  });
}

export async function createSecretInteraction(
  txDb: Db,
  proposal: Proposal,
) {
  if (!proposal.originIssueId || !proposal.proposedName) return proposal;
  const proposer = await txDb
    .select({ name: agents.name })
    .from(agents)
    .where(and(eq(agents.id, proposal.proposedByAgentId), eq(agents.companyId, proposal.companyId)))
    .then((rows) => rows[0] ?? null);
  const proposerName = proposer?.name ?? "the proposing agent";
  const selfEnvVarName = proposal.selfEnvVarName ?? null;

  return insertProposalConfirmationInteraction(txDb, proposal, {
    title: "Approve suggested secret",
    summary: selfEnvVarName
      ? `Save company secret ${proposal.proposedName} and grant ${proposerName} access as ${selfEnvVarName}`
      : `Save company secret ${proposal.proposedName}`,
    payload: {
      version: 1,
      prompt: selfEnvVarName
        ? `Save company secret ${proposal.proposedName} and grant ${proposerName} access as environment variable ${selfEnvVarName}?`
        : `Save company secret ${proposal.proposedName}?`,
      acceptLabel: selfEnvVarName ? "Approve & grant" : "Approve secret",
      rejectLabel: "Reject",
      rejectRequiresReason: true,
      rejectReasonLabel: "Why should this secret not be saved?",
      allowDeclineReason: true,
      supersedeOnUserComment: false,
      secretProposal: {
        version: 1,
        proposalId: proposal.id,
        proposalKind: "secret",
        sourceSecretLabel: proposal.proposedName,
        proposedKey: proposal.proposedKey,
        proposedDescription: proposal.proposedDescription,
        ...(selfEnvVarName ? { selfEnvVarName } : {}),
        proposedByAgentId: proposal.proposedByAgentId,
        proposedByAgentName: proposer?.name ?? null,
        justification: proposal.justification,
        expiresAt: proposal.expiresAt.toISOString(),
      },
    },
  });
}

export async function reflectProposalLifecycleOnInteraction(
  txDb: Db,
  proposal: Proposal,
  outcome: "approved" | "rejected" | "withdrawn" | "expired",
  input: { resolvedByUserId?: string | null; reason?: string | null } = {},
) {
  if (!proposal.interactionId) return;
  const current = await txDb
    .select()
    .from(issueThreadInteractions)
    .where(and(
      eq(issueThreadInteractions.id, proposal.interactionId),
      eq(issueThreadInteractions.companyId, proposal.companyId),
    ))
    .for("update")
    .then((rows) => rows[0] ?? null);
  if (!current || (current.status !== "pending" && !(outcome === "approved" && current.status === "accepted"))) return;
  const payload = asRecord(current.payload);
  const linked = asRecord(payload.secretProposal);
  if (linked.proposalId !== proposal.id) return;

  const now = new Date();
  const currentResult = asRecord(current.result);
  const status = outcome === "approved"
    ? "accepted"
    : outcome === "rejected"
      ? "rejected"
      : outcome === "withdrawn"
        ? "cancelled"
        : "expired";
  const resultOutcome = outcome === "approved"
    ? "accepted"
    : outcome === "rejected"
      ? "rejected"
      : "withdrawn";
  if (current.status !== status) await notifyChatRunMilestones(txDb, current);
  await txDb
    .update(issueThreadInteractions)
    .set({
      status,
      result: {
        ...currentResult,
        version: 1,
        outcome: resultOutcome,
        ...(input.reason ? { reason: input.reason } : {}),
        secretProposal: {
          version: 1,
          status: outcome === "approved" ? "executed" : outcome,
          updatedAt: now.toISOString(),
        },
      },
      resolvedByUserId: input.resolvedByUserId ?? current.resolvedByUserId ?? null,
      resolvedAt: current.resolvedAt ?? now,
      updatedAt: now,
    })
    .where(and(
      eq(issueThreadInteractions.id, current.id),
      inArray(issueThreadInteractions.status, outcome === "approved" ? ["pending", "accepted"] : ["pending"]),
    ));
}

export async function cascadeRejectDependentProposals(
  txDb: Db,
  proposal: Pick<Proposal, "id" | "companyId" | "kind">,
  parentOutcome: "rejected" | "expired" | "withdrawn",
  input: {
    actorType: "user" | "agent" | "system";
    actorId: string;
    resolvedByUserId?: string | null;
    now: Date;
  },
) {
  if (proposal.kind !== "secret") return [];
  const dependents = await txDb
    .update(companySecretProposals)
    .set({
      status: "rejected",
      resolvedByUserId: input.resolvedByUserId ?? null,
      resolvedAt: input.now,
      resolutionReason: `Dependent secret proposal ${proposal.id} was ${parentOutcome}`,
      valueCiphertext: null,
      ciphertextScrubbedAt: input.now,
      updatedAt: input.now,
    })
    .where(and(
      eq(companySecretProposals.companyId, proposal.companyId),
      eq(companySecretProposals.status, "pending"),
      eq(companySecretProposals.secretProposalId, proposal.id),
    ))
    .returning();

  if (dependents.length === 0) return dependents;

  // Batch-load all linked pending interactions in one query instead of per-row lookups.
  const interactionIds = Array.from(
    new Set(
      dependents
        .map((dep) => dep.interactionId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  );
  const linkedInteractions = interactionIds.length > 0
    ? await txDb
        .select()
        .from(issueThreadInteractions)
        .where(and(
          inArray(issueThreadInteractions.id, interactionIds),
          eq(issueThreadInteractions.companyId, proposal.companyId),
          eq(issueThreadInteractions.status, "pending"),
        ))
        .for("update")
    : [];
  const interactionById = new Map(linkedInteractions.map((row) => [row.id, row]));

  for (const dependent of dependents) {
    await logActivityAfterCommit(txDb, {
      companyId: proposal.companyId,
      actorType: input.actorType,
      actorId: input.actorId,
      action: "secret.proposal.rejected",
      entityType: "company_secret_proposal",
      entityId: dependent.id,
      agentId: dependent.proposedByAgentId,
      runId: dependent.originRunId,
      details: {
        ciphertextScrubbed: true,
        issueId: dependent.originIssueId,
        reason: dependent.resolutionReason,
        cascadeFromProposalId: proposal.id,
      },
    });
    const current = dependent.interactionId ? interactionById.get(dependent.interactionId) : undefined;
    if (!current) continue;
    const payload = asRecord(current.payload);
    const linked = asRecord(payload.secretProposal);
    if (linked.proposalId !== dependent.id) continue;
    const currentResult = asRecord(current.result);
    await notifyChatRunMilestones(txDb, current);
    await txDb
      .update(issueThreadInteractions)
      .set({
        status: "rejected",
        result: {
          ...currentResult,
          version: 1,
          outcome: "rejected",
          ...(dependent.resolutionReason ? { reason: dependent.resolutionReason } : {}),
          secretProposal: {
            version: 1,
            status: "rejected",
            updatedAt: input.now.toISOString(),
          },
        },
        resolvedByUserId: input.resolvedByUserId ?? current.resolvedByUserId ?? null,
        resolvedAt: current.resolvedAt ?? input.now,
        updatedAt: input.now,
      })
      .where(and(
        eq(issueThreadInteractions.id, current.id),
        eq(issueThreadInteractions.status, "pending"),
      ));
  }
  return dependents;
}
