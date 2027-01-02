import { and, eq, lte, sql } from "drizzle-orm";
import { MUSE_TASK_ACCESS_CLIENT_VERSION } from "@paperclipai/shared";
import { afterTransactionCommit, museMailboxItems as mailbox, museRunnerAssignments as assignments, museRunnerOperations as operations } from "@paperclipai/db";
import { conflict } from "../../errors.js";
import { publishLiveEvent } from "../../services/live-events.js";
import { externalOperationDigest } from "../../vendor/paperclip-runner/index.js";
import type { ExternalAdmissionTransaction } from "./admission.js";

type Offer = {
  companyId: string;
  id: string;
  runId: string;
  bindingId: string;
  bindingGeneration: number;
  revision: number;
  acceptBy: Date | string;
};

type PresentationVersion = "10" | typeof MUSE_TASK_ACCESS_CLIENT_VERSION;

export type MuseOfferAction =
  | { kind: "present"; version: PresentationVersion }
  | { kind: "oversized" }
  | { kind: "recover"; revision: number }
  | { kind: "hold"; requestId: string };

export function tracksMusePresentation(version: string | null | undefined): version is PresentationVersion {
  return version === "10" || version === MUSE_TASK_ACCESS_CLIENT_VERSION;
}

export function permitsMuseOfferAction(version: string | null | undefined, action: MuseOfferAction) {
  if (!tracksMusePresentation(version)) return false;
  if (action.kind === "hold") return version === MUSE_TASK_ACCESS_CLIENT_VERSION;
  return action.kind !== "present" || action.version === version || action.version === "10";
}

export function publishMuseOfferChange(offer: { companyId: string; runId: string; agentId: string }, issueId: string | undefined) {
  if (!issueId) return;
  afterTransactionCommit(() => publishLiveEvent({ companyId: offer.companyId, type: "heartbeat.run.progress",
    payload: { issueId, runId: offer.runId, agentId: offer.agentId, executionProjectionChanged: true } }));
}

function museOfferHeldSql() {
  return sql<boolean>`${assignments.status} = 'offered' and exists (
    select 1 from ${operations}
    where ${operations.companyId} = ${assignments.companyId}
      and ${operations.assignmentId} = ${assignments.id}
      and ${operations.status} = 'settled' and ${operations.command}->>'action' = 'offer.hold'
  )`;
}

function museOfferPresentedSql() {
  return sql<boolean>`${assignments.status} = 'offered' and exists (
    select 1 from ${mailbox}
    where ${mailbox.companyId} = ${assignments.companyId}
      and ${mailbox.bindingId} = ${assignments.bindingId}
      and ${mailbox.bindingGeneration} = ${assignments.bindingGeneration}
      and ${mailbox.assignmentId} = ${assignments.id}
      and ${mailbox.kind} = 'assignment'
      and ${mailbox.references} @> jsonb_build_object(
        'assignmentId', ${assignments.id}, 'runId', ${assignments.runId},
        'revision', ${assignments.revision}, 'offerPresented', true)
  )`;
}

export const museOfferGuidance = {
  held: {
    cause: "muse_offer_held", label: "Muse paused for review",
    nextAction: "Check the notice in Muse’s main chat and use Stop in Paperclip.",
  },
  expiring: {
    cause: "muse_offer_expiring", label: "Waiting for Runner to confirm Muse offer expiry",
    nextAction: "Muse can no longer accept this offer. Wait for Runner to record the expiry or use Stop.",
  },
  claimed: {
    cause: "muse_claimed", label: "Acceptance unconfirmed",
    nextAction: "Muse claimed the task. Runner has not confirmed acceptance. Use Stop if you’re unsure.",
  },
  presented: {
    cause: "muse_offer_presented", label: "Awaiting Muse acceptance",
    nextAction: "Automatic pickup is paused. Paperclip can’t confirm delivery. Don’t repeat pickup. " +
      "Check Muse’s main chat for the request or a review notice. If needed, ask Muse to inspect the original offer without accepting it. " +
      "If the saved offer is missing or you’re unsure, use Stop.",
  },
} as const;

export type MuseOfferState = keyof typeof museOfferGuidance | "waiting";

export function museOfferStateSql(now: Date) {
  return sql<MuseOfferState>`case
    when ${museOfferHeldSql()} then 'held'
    when ${assignments.status} = 'claimed' or ${assignments.claimedAt} is not null then 'claimed'
    when ${lte(assignments.acceptBy, now)} or ${lte(assignments.expiresAt, now)} then 'expiring'
    when ${museOfferPresentedSql()} then 'presented'
    else 'waiting'
  end`;
}

export async function recordMuseOfferDelivery(tx: ExternalAdmissionTransaction, offer: Offer, action: MuseOfferAction) {
  const [item] = await tx.select({ id: mailbox.id, references: mailbox.references }).from(mailbox)
    .where(and(eq(mailbox.companyId, offer.companyId), eq(mailbox.bindingId, offer.bindingId),
      eq(mailbox.bindingGeneration, offer.bindingGeneration), eq(mailbox.assignmentId, offer.id),
      sql`${mailbox.kind} = 'assignment'`)).orderBy(mailbox.id).limit(1).for("update");
  if (!item || item.references.assignmentId !== offer.id || item.references.revision !== offer.revision ||
      item.references.runId !== offer.runId) throw conflict("Muse offer delivery changed.");

  if (action.kind !== "hold") {
    if (action.kind === "recover" && (offer.revision !== action.revision || item.references.offerPresented !== true ||
        item.references.offerHeld === true)) throw conflict("This Muse offer cannot be recovered.");
    if (item.references.offerHeld === true) return "held" as const;
    if (!(new Date(offer.acceptBy).getTime() > Date.now())) throw conflict("Muse offer expired.");
    if (action.kind === "recover" || item.references.offerPresented === true) return "already_presented" as const;
    if (action.kind === "oversized") return "offer_too_large" as const;
    await tx.update(mailbox).set({ references: { ...item.references, offerPresented: true, offerPresentedVersion: action.version } })
      .where(and(eq(mailbox.companyId, offer.companyId), eq(mailbox.id, item.id)));
    return "presented" as const;
  }
  const holdRequestId = action.requestId;
  if (item.references.offerPresented !== true ||
      (item.references.offerPresentedVersion !== undefined && item.references.offerPresentedVersion !== MUSE_TASK_ACCESS_CLIENT_VERSION)) {
    throw conflict("Only an offer presented to Muse v11 can be placed on hold. If unsure, use Stop in Paperclip.");
  }
  const input = { command: "offer.hold", assignmentId: offer.id };
  const digest = externalOperationDigest("tool", input);
  const scope = and(eq(operations.companyId, offer.companyId), eq(operations.assignmentId, offer.id));
  const [prior] = await tx.select({ digest: operations.digest, outcome: operations.outcome }).from(operations)
    .where(and(scope, eq(operations.requestId, holdRequestId)));
  if (prior) {
    if (prior.digest !== digest || !prior.outcome) throw conflict("requestId was reused with different arguments.");
    return { outcome: prior.outcome, inserted: false };
  }
  if (item.references.offerHeld === true) throw conflict("This Muse offer is already on hold.");
  if (!(new Date(offer.acceptBy).getTime() > Date.now())) throw conflict("Muse offer expired.");
  const outcome = { status: "held", requestId: holdRequestId, assignmentId: offer.id };
  await tx.insert(operations).values({
    companyId: offer.companyId, assignmentId: offer.id, requestId: holdRequestId, status: "settled",
    digest, command: { action: input.command, input }, outcome,
  });
  await tx.update(mailbox).set({ references: { ...item.references, offerHeld: true } })
    .where(and(eq(mailbox.companyId, offer.companyId), eq(mailbox.id, item.id)));
  return { outcome, inserted: true };
}

export const previousMuseOffer = {
  status: "already_presented",
  instructions: "Inspection only. Paperclip cannot confirm delivery or a private review. " +
    "Do not accept, acknowledge or act on this earlier offer because of this response or a repeated wake. " +
    "Check Stop, the original continuation and any review notice. If uncertain, leave it unclaimed and ask the operator to use Stop in Paperclip.",
} as const;

export function repeatedMuseRead(offer: Pick<Offer, "id" | "revision">) {
  return {
    status: "already_presented",
    assignmentId: offer.id,
    revision: offer.revision,
    instructions: "Check Stop, the original continuation and any review notice first. A later pickup can replace the saved offer. " +
      "On an automatic wake, do not read, accept or acknowledge this earlier offer again. Preserve other pending items. " +
      "Only if the operator asks to inspect a lost response, query assignment.read with this assignmentId and this revision as recoverRevision. " +
      "Inspection cannot restore the mailbox or authorize work. If uncertain, leave it unclaimed and ask the operator to use Stop in Paperclip.",
  } as const;
}

export const heldMuseOffer = {
  status: "held",
  instructions: "Leave this offer unclaimed. Ask the operator to review the notice in Muse and use Stop in Paperclip.",
} as const;

export function fitsMuseOfferResponse(response: Record<string, unknown>) {
  return Buffer.byteLength(JSON.stringify(response), "utf8") <= 2_000_000;
}

export const oversizedMuseOffer = {
  status: "offer_too_large",
  instructions: "The complete assignment exceeds the Muse client’s size limit. Leave it unclaimed. Ask the operator to use Stop in Paperclip and reduce the task context before trying again.",
} as const;
