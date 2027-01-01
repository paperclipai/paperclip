import { isDeepStrictEqual } from "node:util";
import type { Request } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import { issueComments, issueThreadInteractions, type Db } from "@paperclipai/db";
import { requestConfirmationPayloadSchema } from "@paperclipai/shared";
import { conflict, forbidden } from "../errors.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import { projectToolContext } from "./project-tool-context.js";

type DeletionTarget = { companyId: string; kind: string; id: string; name: string | null; details?: string };

export async function requireDeletionApproval(
  db: Db, actor: Request["actor"], deletion: DeletionTarget | (() => Promise<DeletionTarget | null>),
): Promise<string | null> {
  if (actor.type !== "agent") return null;
  const found = typeof deletion === "function" ? await deletion() : deletion;
  if (!found) return null;
  const target = { ...found, name: found.name?.trim() || found.id };
  if (actor.source !== "agent_jwt" || !actor.runId) {
    throw forbidden("Nothing was deleted. An agent deletes something permanently only while it works on a task, where a person can accept a card for it.");
  }
  const { issue, run } = await projectToolContext(db, actor, false, "Permanent delete");
  const key = `permanent-delete:${target.kind.replaceAll(" ", "-")}:${target.id}`;
  const title = `Delete the ${target.kind} "${target.name}"`.slice(0, 240);
  const payload = requestConfirmationPayloadSchema.parse({
    version: 1,
    prompt: `Delete the ${target.kind} "${target.name}" permanently?`.slice(0, 1000),
    detailsMarkdown: `Nothing has been deleted yet. ${target.details ?? "You cannot undo a delete."}`,
    acceptLabel: "Delete",
    rejectLabel: "Keep it",
    target: { type: "custom", key, label: target.name.slice(0, 120) },
    supersedeOnUserComment: false,
  });
  const cards = await db.select().from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, target.companyId),
    eq(issueThreadInteractions.createdByAgentId, actor.agentId!),
    eq(issueThreadInteractions.kind, "request_confirmation"),
    sql`${issueThreadInteractions.payload}->'target'->>'key' = ${key}`,
  )).orderBy(desc(issueThreadInteractions.createdAt), desc(issueThreadInteractions.id));
  const latest = cards.find(card => card.title === title && card.summary === null
    && card.effectiveResolverPolicy === "human_only" && isDeepStrictEqual(card.payload, payload));
  if (latest?.status === "accepted" && await answeredByPerson(db, latest)) return latest.id;
  const refuse = (state: "awaiting_confirmation" | "declined", next: string, confirmationId: string) =>
    conflict(`Nothing was deleted. ${next}`, { code: "delete_confirmation_required", status: state, confirmationId });
  if (latest?.status === "rejected" && latest.sourceRunId === run.id) {
    throw refuse("declined", `The person chose to keep the ${target.kind} "${target.name}". Do not delete it.`, latest.id);
  }
  const card = latest?.status === "pending" ? latest : await issueThreadInteractionService(db).create(issue, {
    kind: "request_confirmation",
    idempotencyKey: `${key}:${cards.length + 1}`,
    title,
    resolverPolicy: "human_only",
    continuationPolicy: "wake_assignee",
    sourceRunId: run.id,
    payload,
  }, { authorizationActor: actor, identityContextId: actor.identityContextId, agentId: actor.agentId },
  { supersedePendingSiblingInteractions: false });
  throw refuse("awaiting_confirmation",
    `A permanent delete needs a person's yes, and a card for the ${target.kind} "${target.name}" now asks for it. Do not say that it is deleted and do not post another card. End your turn. You wake when they answer; if they accept, send the same request again.`,
    card.id);
}

async function answeredByPerson(db: Db, card: typeof issueThreadInteractions.$inferSelect): Promise<boolean> {
  if (card.resolvedByUserId) return true;
  const commentId = (card.result as { commentId?: unknown } | null)?.commentId;
  if (typeof commentId !== "string") return false;
  const [reply] = await db.select({ authorUserId: issueComments.authorUserId }).from(issueComments).where(and(
    eq(issueComments.id, commentId), eq(issueComments.companyId, card.companyId), eq(issueComments.issueId, card.issueId),
    eq(issueComments.authorType, "user"),
  ));
  return Boolean(reply?.authorUserId);
}
