import { and, asc, desc, eq, gt, inArray, ne, or, sql } from "drizzle-orm";
import {
  chatActions, chatConversations, chatDeliveries, chatEndpoints,
  chatEndpointResources, chatGitHubConfigurations, chatMessageLinks, heartbeatRuns, issues,
  fastResponseRequests, chatPublications,
  type Db,
} from "@paperclipai/db";
import { registerGitHubTerminalResponseWork } from "./chat-channels/github/terminal-response-work.js";
import { awaitsAutomaticContinuation, githubResponseExecution, githubResponseRunColumns as responseRunColumns, latestResponseNotice, type GitHubResponseNoticeCode } from "./chat-channels/github/response-execution.js";
import { FINISHED_RUN_STATUSES, finishedRunStatusSql, runBoundToIssue, runObjectiveCommentId, runWokeForComment } from "./chat-channels/github/response-run-state.js";
import { notifyChatResponseAvailability } from "./chat-response-availability.js";
import { registerGitHubAcknowledgementWork } from "./chat-channels/github/acknowledgement-work.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { conflict, forbidden, HttpError } from "../errors.js";
import { githubChatPrincipalAccess } from "./chat-github-access.js";
import { githubAutomaticAdmission } from "./chat-github-events.js";
import { githubBotRepositoryClient } from "./chat-github-client.js";
import { withGitHubPublicationLease } from "./chat-github-publication-lease.js";
import { projectSafeChatPublicationText } from "./chat-publication-projection.js";
import type { GitHubAutomaticPolicyContext } from "./chat-github-review-policy.js";
import { githubResponseAuthorityFields } from "./chat-channels/github/response-authority-read.js";
import { githubRunReplyState } from "./chat-run-publications.js";
import { stageGitHubDeliveryReceiptRemoval } from "./chat-receipt-reactions.js";
import { logActivity } from "./activity-log.js";
import { boundRunIssueId } from "./run-task-binding.js";
import { chatRunSourceMessageId } from "./chat-channels/run-origin.js";
import { isMainPullResponse, legacyPullResponseMarkers, pullResponseMarker, requestResponseMarker,
  retireLegacyResponsePlaceholder, stagePullResponse, type GitHubResponseSource } from "./chat-channels/github/response-target.js";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Api = { request<T>(path: string, options?: { method?: string; body?: unknown }): Promise<T> };
type Lease = { commit<T>(write: (tx: Transaction) => Promise<T>): Promise<T> };
type Source = GitHubResponseSource;
type Comment = { id: number; body?: string; html_url: string; user?: { login?: string } };
const generation = (endpoint: Source["endpoint"]) => (endpoint.setup as { runtimeGeneration?: number }).runtimeGeneration ?? 0;
const stoppedAcknowledgement = Symbol("stopped GitHub acknowledgement");
const actionKey = (deliveryId: string) => `github_response:${deliveryId}`;
const statusMarker = "<!-- paperclip-response-kind:status -->";
// The complete status notices posted before the kind marker existed.
const legacyStatusBodies = new Set(["Work is paused. Your request is saved. See the Paperclip task for details.",
  "This turn ended without publishing a final response. See the Paperclip task for details.",
  "This turn stopped before completing. See the Paperclip task for details.",
  "This request has been handled. See the response in this conversation."]);
/** A reply or review the agent published, as opposed to a placeholder or a Paperclip status notice. */
export const holdsPublishedResponse = (body: string | undefined) => !!body?.includes("<!-- paperclip-response-state:final -->") &&
  !body.includes(statusMarker) && !legacyStatusBodies.has(body.split("\n\n<!-- paperclip-")[0]!.trim());
/** A 404 when reading the request's own posted comment: it was deleted on GitHub. */
const responseCommentDeleted = (error: unknown) => {
  const details = error instanceof HttpError ? error.details as { code?: string; providerStatus?: number } | undefined : undefined;
  return details?.code === "github_response_deleted";
};
const stoppedNoticeBody = "This turn stopped before completing. See the Paperclip task for details.";
const stoppedNoticeCodes = new Set<string>(["run_stopped", "run_cancelled"] satisfies GitHubResponseNoticeCode[]);
const isOlderStoppedNotice = (result: Record<string, unknown> | null | undefined, at: Date) =>
  result?.final === true && !!result.id &&
  (result.code === undefined || result.code === null || stoppedNoticeCodes.has(String(result.code))) &&
  Date.parse(String(result.versionAt)) < at.getTime();
const isStoppedNoticeBody = (body: string | undefined) =>
  body?.split("\n\n<!-- paperclip-")[0]?.trim() === stoppedNoticeBody;
const responseMarker = (source: Source) => isMainPullResponse(source) ? pullResponseMarker(source) : requestResponseMarker(source);

async function findResponseComment(source: Source, api: Api, legacyMarkers: string[] = []): Promise<Comment | null> {
  const list = source.replyId ? `/pulls/${source.number}/comments` : `/issues/${source.number}/comments`;
  let legacy: Comment | null = null;
  for (let page = 1; page <= 100; page++) {
    const rows = await api.request<Comment[]>(`${list}?per_page=100&page=${page}`);
    const found = rows.find(row => row.body?.includes(responseMarker(source)) && row.user?.login === source.endpoint.botUsername);
    if (found) return found;
    legacy ??= rows.find(row => legacyMarkers.some(marker => row.body?.includes(marker)) && row.user?.login === source.endpoint.botUsername) ?? null;
    if (rows.length < 100) return legacy;
  }
  throw conflict("GitHub history is too large to safely recover the response");
}

/** One durable, App-owned comment per accepted request. Callers hold the same
 * repository publication lease used by agent replies and review summaries.
 * Reconnect epochs fence publication attempts, not the durable comment identity.
 * Legacy receipts are also checked against the App-owned provider comment. */
async function stageResponse(db: Db, source: Source) {
  const lookup = () => db.select().from(chatActions).where(and(
    eq(chatActions.companyId, source.endpoint.companyId), eq(chatActions.endpointId, source.endpoint.id),
    eq(chatActions.providerActionId, actionKey(source.delivery.id)),
  )).then(rows => rows[0]);
  const existing = await lookup();
  const response = existing ?? await db.transaction(async tx => {
    await notifyChatResponseAvailability(tx, { companyId: source.endpoint.companyId, deliveryId: source.delivery.id });
    const [inserted] = await tx.insert(chatActions).values({
      companyId: source.endpoint.companyId, endpointId: source.endpoint.id,
      conversationId: source.conversation.id, deliveryId: source.delivery.id,
      principalId: source.delivery.principalId, kind: "github_response_comment",
      providerActionId: actionKey(source.delivery.id),
      payload: { botExternalId: source.endpoint.botExternalId, agentId: source.endpoint.assignedAgentId },
      status: "received",
    }).onConflictDoNothing().returning();
    return inserted;
  }) ?? await lookup();
  if (!response || response.conversationId !== source.conversation.id ||
      (response.payload.botExternalId !== undefined && response.payload.botExternalId !== source.endpoint.botExternalId) ||
      response.payload.agentId !== source.endpoint.assignedAgentId)
    throw forbidden("GitHub response binding changed");
  return response;
}

type GitHubResponseCommentWrite = {
  body: string; final: boolean; versionAt?: Date; acknowledgement?: boolean; preserveFinal?: boolean; pausedVersion?: string;
  status?: boolean;
  code?: GitHubResponseNoticeCode;
  closeStoppedNotice?: boolean;
};
export async function writeGitHubResponseComment(
  db: Db, source: Source, api: Api, lease: Lease,
  input: GitHubResponseCommentWrite & { closeStoppedNotice: true },
  assertCurrent: () => Promise<void>,
): Promise<{ id: string; url: string } | undefined>;
export async function writeGitHubResponseComment(
  db: Db, source: Source, api: Api, lease: Lease,
  input: GitHubResponseCommentWrite,
  assertCurrent: () => Promise<void>,
): Promise<{ id: string; url: string }>;
export async function writeGitHubResponseComment(
  db: Db, source: Source, api: Api, lease: Lease,
  input: GitHubResponseCommentWrite,
  assertCurrent: () => Promise<void>,
) {
  await assertCurrent();
  const response = await stageResponse(db, source);
  const shared = isMainPullResponse(source);
  const target = shared ? await stagePullResponse(db, source) : response;
  const versionAt = input.versionAt ?? source.delivery.createdAt;
  if (input.closeStoppedNotice && !isOlderStoppedNotice(target.result, versionAt)) return undefined;
  // The main PR comment is shared by every request. A status notice for one
  // request never replaces a newer response or a published review: it settles
  // that request against the comment as it stands, so nothing retries it later.
  const settleStatus = async (current: { id: string; url: string }, code: string) => {
    if (shared) await retireLegacyResponsePlaceholder(source, response.result, current, api, assertCurrent);
    await lease.commit(async tx => {
      await tx.update(chatActions).set({ status: "processed", result: {
        ...current, final: true, code, versionAt: versionAt.toISOString(),
      }, updatedAt: new Date() }).where(and(eq(chatActions.id, response.id),
        sql`coalesce(${chatActions.result}->>'final', 'false') <> 'true'`));
      await stageGitHubDeliveryReceiptRemoval(tx as unknown as Db, {
        companyId: source.endpoint.companyId, endpointId: source.endpoint.id,
        conversationId: source.conversation.id, deliveryId: source.delivery.id,
      });
    });
    return current;
  };
  if (target.result?.id && Date.parse(String(target.result.versionAt)) > versionAt.getTime()) {
    if (shared && input.status)
      return settleStatus({ id: String(target.result.id), url: String(target.result.url) }, "status_superseded");
    if (!input.acknowledgement) throw conflict("A newer GitHub response has already been published");
    if (shared) await retireLegacyResponsePlaceholder(source, response.result,
      { id: String(target.result.id), url: String(target.result.url) }, api, assertCurrent);
    await lease.commit(async tx => { await tx.update(chatActions).set({ status: "processed", result: {
      ...response.result, id: target.result!.id, url: target.result!.url,
      final: response.result?.final === true, code: "acknowledgement_superseded", versionAt: versionAt.toISOString(),
    }, updatedAt: new Date() }).where(eq(chatActions.id, response.id)); });
    return { id: String(target.result.id), url: String(target.result.url) };
  }
  // A delayed acknowledgement or progress retry must never replace a result.
  if (response.result?.id && (!shared || response.result.id === target.result?.id) && (input.acknowledgement || (response.result.final === true && !input.final) ||
      (input.versionAt && Date.parse(String(response.result.versionAt)) > input.versionAt.getTime()))) {
    if (!input.acknowledgement && response.result.final === true && !input.final)
      throw conflict("This GitHub response is already final");
    if (["received", "failed"].includes(response.status) || (response.status === "processed" &&
        input.pausedVersion && response.result.pausedVersion !== input.pausedVersion)) await lease.commit(async tx => {
      await tx.update(chatActions).set({ status: "processed",
        result: { ...response.result, ...(input.pausedVersion ? { pausedVersion: input.pausedVersion } : {}) }, updatedAt: new Date() })
        .where(and(eq(chatActions.id, response.id), eq(chatActions.status, response.status)));
    });
    return { id: String(response.result.id), url: String(response.result.url) };
  }
  const marker = responseMarker(source);
  const list = source.replyId ? `/pulls/${source.number}/comments` : `/issues/${source.number}/comments`;
  const item = source.replyId ? "/pulls/comments" : "/issues/comments";
  await assertCurrent();
  let previous: Comment | null = null;
  if (target.result?.id) {
    // Never recreate a deleted comment or edit an arbitrary caller-selected ID.
    if (!/^[1-9][0-9]*$/.test(String(target.result.id))) throw forbidden("Invalid GitHub response receipt");
    try {
      previous = await api.request<Comment>(`${item}/${target.result.id}`);
    } catch (error) {
      const details = error instanceof HttpError ? error.details as { providerStatus?: number } | undefined : undefined;
      // Only a 404 for this exact comment proves it was deleted; a token or
      // repository-access failure is not.
      if (details?.providerStatus === 404) {
        if (input.closeStoppedNotice) {
          await lease.commit(async tx => {
            await notifyChatResponseAvailability(tx, { companyId: source.endpoint.companyId, deliveryId: source.delivery.id });
            await tx.update(chatActions).set({
              result: { ...target.result, final: true, code: "response_deleted" }, updatedAt: new Date(),
            }).where(and(eq(chatActions.id, target.id), eq(chatActions.companyId, source.endpoint.companyId),
              eq(chatActions.endpointId, source.endpoint.id)));
            await tx.update(chatActions).set({
              status: "cancelled", result: { ...response.result, final: true, code: "response_deleted" }, updatedAt: new Date(),
            }).where(and(eq(chatActions.id, response.id), eq(chatActions.companyId, source.endpoint.companyId),
              eq(chatActions.endpointId, source.endpoint.id)));
            await stageGitHubDeliveryReceiptRemoval(tx as unknown as Db, {
              companyId: source.endpoint.companyId, endpointId: source.endpoint.id,
              conversationId: source.conversation.id, deliveryId: source.delivery.id,
            });
          });
          return undefined;
        }
        throw conflict("GitHub response comment was deleted", { code: "github_response_deleted" });
      }
      throw error;
    }
    if (!previous.body?.includes(marker) || previous.user?.login !== source.endpoint.botUsername)
      throw forbidden("GitHub response is no longer owned by this App");
  } else {
    previous = await findResponseComment(source, api, shared ? await legacyPullResponseMarkers(db, source) : []);
  }
  await assertCurrent();
  const providerVersion = previous?.body?.match(/<!-- paperclip-response-version:([^ ]+) -->/)?.[1];
  const keepsResponse = holdsPublishedResponse(previous?.body);
  if (input.closeStoppedNotice && (!isStoppedNoticeBody(previous?.body) ||
      (providerVersion && Date.parse(providerVersion) >= versionAt.getTime()))) return undefined;
  if (shared && input.status && previous && (keepsResponse || (providerVersion && Date.parse(providerVersion) > versionAt.getTime())))
    return settleStatus({ id: String(previous.id), url: previous.html_url }, keepsResponse ? "published_response_kept" : "status_superseded");
  if (providerVersion && Date.parse(providerVersion) > versionAt.getTime()) throw conflict("A newer GitHub response has already been published");
  const sameRequest = !shared || previous?.body?.includes(requestResponseMarker(source)) === true;
  const alreadyFinal = sameRequest && previous?.body?.includes("<!-- paperclip-response-state:final -->") === true;
  const body = `${projectSafeChatPublicationText(input.body)}\n\n${marker}${shared ? `\n${requestResponseMarker(source)}` : ""}\n<!-- paperclip-response-version:${versionAt.toISOString()} -->${input.status ? `\n${statusMarker}` : ""}${input.final ? "\n<!-- paperclip-response-state:final -->" : ""}`;
  const preserved = previous && (previous.body === body || (input.acknowledgement && (sameRequest || (shared && previous.body?.includes("<!-- paperclip-response-state:final -->")))) || (alreadyFinal && !input.final) ||
    (input.preserveFinal && previous.body?.includes("<!-- paperclip-response-state:final -->"))) ? previous : null;
  const posted = preserved && (!shared || preserved.body?.includes(marker)) ? preserved : await api.request<Comment>(
    previous ? `${item}/${previous.id}` : source.replyId
      ? `/pulls/${source.number}/comments/${source.replyId}/replies` : list,
    { method: previous ? "PATCH" : "POST", body: { body: preserved ? `${preserved.body}\n${marker}` : body } },
  );
  if (!posted || !Number.isSafeInteger(posted.id) || posted.id <= 0 || !posted.html_url)
    throw conflict("GitHub response delivery was not confirmed");
  if (shared) await retireLegacyResponsePlaceholder(source, response.result,
    { id: String(posted.id), url: posted.html_url }, api, assertCurrent);
  await assertCurrent();
  const receipt = { id: String(posted.id), url: posted.html_url };
  await lease.commit(async tx => {
    if (shared) await tx.update(chatActions).set({ result: {
      ...receipt, final: input.final || alreadyFinal || Boolean(preserved?.body?.includes("<!-- paperclip-response-state:final -->")),
      versionAt: versionAt.toISOString(), deliveryId: source.delivery.id, ...(input.code ? { code: input.code } : {}),
    }, updatedAt: new Date() }).where(eq(chatActions.id, target.id));
    await tx.update(chatActions).set({ status: "processed", result: {
      ...receipt, final: input.final || alreadyFinal, versionAt: versionAt.toISOString(),
      ...(input.pausedVersion ? { pausedVersion: input.pausedVersion } : {}),
      ...(input.code ? { code: input.code } : {}),
    }, updatedAt: new Date() }).where(eq(chatActions.id, response.id));
    if (input.final || alreadyFinal) {
      await stageGitHubDeliveryReceiptRemoval(tx as unknown as Db, {
        companyId: source.endpoint.companyId, endpointId: source.endpoint.id,
        conversationId: source.conversation.id, deliveryId: source.delivery.id,
      });
    }
    await logActivity(tx as unknown as Db, { companyId: source.endpoint.companyId,
      actorType: "system", actorId: "github-response", action: "chat_github.response_updated",
      entityType: "chat_endpoint", entityId: source.endpoint.id,
      details: { deliveryId: source.delivery.id, final: input.final, ...receipt } });
  });
  return receipt;
}

export function githubResponseCommentService(db: Db, fetchImpl = fetch) {
  async function context(deliveryId: string) {
    const [row] = await db.select({ ...githubResponseAuthorityFields,
      assignee: issues.assigneeAgentId, issueStatus: issues.status, sourceMessageId: chatMessageLinks.commentId }).from(chatMessageLinks)
      .innerJoin(chatDeliveries, and(eq(chatDeliveries.id, chatMessageLinks.deliveryId), eq(chatDeliveries.companyId, chatMessageLinks.companyId)))
      .innerJoin(chatConversations, and(eq(chatConversations.id, chatMessageLinks.conversationId), eq(chatConversations.companyId, chatMessageLinks.companyId)))
      .innerJoin(chatEndpoints, and(eq(chatEndpoints.id, chatConversations.endpointId), eq(chatEndpoints.companyId, chatConversations.companyId)))
      .innerJoin(chatEndpointResources, eq(chatEndpointResources.id, chatConversations.resourceId))
      .innerJoin(chatGitHubConfigurations, eq(chatGitHubConfigurations.endpointId, chatEndpoints.id))
      .innerJoin(issues, and(eq(issues.id, chatConversations.issueId), eq(issues.companyId, chatEndpoints.companyId)))
      .where(and(eq(chatMessageLinks.deliveryId, deliveryId), eq(chatMessageLinks.direction, "inbound"), eq(chatEndpoints.provider, "github")));
    if (!row || !row.delivery.principalId || !["processing", "processed"].includes(row.delivery.state) ||
        !["active", "verifying"].includes(row.endpoint.status) || !row.toolsEnabled ||
        !row.resource.enabled || row.resource.availability !== "available" || row.assignee !== row.endpoint.assignedAgentId)
      throw forbidden("GitHub request is no longer authorized");
    const access = await githubChatPrincipalAccess(db, row.endpoint, row.delivery.principalId);
    if (!access?.allowed) throw forbidden("The initiating GitHub person is no longer authorized");
    const automatic = (row.delivery.normalizedEvent.githubAutomatic ?? row.delivery.normalizedEvent.githubIssue) as
      { context: GitHubAutomaticPolicyContext } | undefined;
    if (automatic && !(await githubAutomaticAdmission(db, row.endpoint, automatic.context))?.allowed)
      throw forbidden("Automatic GitHub task authority changed");
    const match = /^github:([^:]+):(?:issue:)?([1-9][0-9]*)(?::rc:([1-9][0-9]*))?$/.exec(row.conversation.externalThreadId);
    const repositoryId = String(row.resource.metadata.providerRepositoryId ?? "");
    if (!match || match[1]!.toLowerCase() !== row.resource.providerResourceId.toLowerCase() || !/^[1-9][0-9]*$/.test(repositoryId))
      throw forbidden("Invalid GitHub request repository");
    return { ...row, repositoryId, repository: match[1]!, number: Number(match[2]), replyId: match[3] ?? null };
  }
  async function acknowledge(deliveryId: string, finalBody?: string, assertRun?: () => Promise<void>, canContinue = () => true) {
    if (!canContinue()) return;
    const source = await context(deliveryId);
    // Persist before competing for the publication lane. A busy lane leaves
    // durable acknowledgement work for maintenance instead of losing it.
    await stageResponse(db, source);
    if (!canContinue()) return;
    return withGitHubPublicationLease(db, { companyId: source.endpoint.companyId, endpointId: source.endpoint.id,
      repositoryId: source.repositoryId, number: source.number }, (input, init) => {
      if (!canContinue()) throw stoppedAcknowledgement;
      return fetchImpl(input, init);
    }, async lease => {
      const assertCurrent = async () => {
        await assertRun?.();
        const current = await context(deliveryId);
        if (generation(current.endpoint) !== generation(source.endpoint) || current.endpoint.assignedAgentId !== source.endpoint.assignedAgentId)
          throw forbidden("GitHub response binding changed");
      };
      await assertCurrent();
      let onlyExisting = false;
      let finalVersionAt: Date | undefined;
      let noticeCode: GitHubResponseNoticeCode | undefined;
      let requestPaused = false;
      let preserveFinal = false;
      let pausedVersion: string | undefined;
      if (finalBody === undefined) {
        const existing = await stageResponse(db, source);
        const execution = await githubResponseExecution(db, {
          companyId: source.endpoint.companyId, endpointId: source.endpoint.id,
          agentId: source.endpoint.assignedAgentId!, issueId: source.conversation.issueId!, deliveryId,
          sourceMessageId: source.sourceMessageId, issueStatus: source.issueStatus,
          deliveryCreatedAt: source.delivery.createdAt, threadId: source.conversation.externalThreadId,
        });
        if (execution.reply === "unsettled") {
          // An acknowledged request waits for its reply to settle without
          // spending delivery retries; the terminal sweep reads it again.
          if (existing.status === "processed" && (existing.result?.id || existing.result?.code === "deferred_until_result"))
            return existing.result?.id ? { id: String(existing.result.id), url: String(existing.result.url) } : undefined;
          throw conflict("GitHub reply is still being resolved");
        }
        if (execution.presentationPending) return;
        if (isMainPullResponse(source) && execution.passiveResponseWait) {
          // Preserve the shared assessment when this exact run intentionally waits
          // without publishing. Retire only its request acknowledgement.
          await lease.commit(async tx => {
            await notifyChatResponseAvailability(tx, { companyId: source.endpoint.companyId, deliveryId });
            await tx.update(chatActions).set({ status: "cancelled",
              result: { ...existing.result, final: true, code: "passive_response_wait" }, updatedAt: new Date(),
            }).where(and(eq(chatActions.id, existing.id), eq(chatActions.companyId, source.endpoint.companyId),
              sql`coalesce(${chatActions.result}->>'final', 'false') <> 'true'`));
            await stageGitHubDeliveryReceiptRemoval(tx as unknown as Db, {
              companyId: source.endpoint.companyId, endpointId: source.endpoint.id,
              conversationId: source.conversation.id, deliveryId: source.delivery.id,
            });
          });
          return;
        }
        if (existing.result?.final === true) return existing.result.id ? { id: String(existing.result.id), url: String(existing.result.url) } : undefined;
        if (execution.paused && existing.status === "processed" && existing.result?.id && existing.result?.pausedVersion === execution.version)
          return existing.result.id ? { id: String(existing.result.id), url: String(existing.result.url) } : undefined;
        pausedVersion = execution.paused ? execution.version : undefined;
        requestPaused = execution.paused;
        preserveFinal = execution.reply === "confirmed";
        onlyExisting = preserveFinal && !existing.result?.id;
        finalBody = execution.body;
        finalVersionAt = execution.versionAt;
        noticeCode = execution.noticeCode;
        if (finalBody === undefined && existing.result?.id && (!isMainPullResponse(source) ||
            (await stagePullResponse(db, source)).result?.id === existing.result.id)) {
          await lease.commit(async tx => { await tx.update(chatActions).set({
            status: ["received", "failed"].includes(existing.status) ? "processed" : existing.status,
            updatedAt: new Date(),
          }).where(and(eq(chatActions.id, existing.id), eq(chatActions.status, existing.status))); });
          return { id: String(existing.result.id), url: String(existing.result.url) };
        }
        if (finalBody === undefined) {
          const [fast] = await db.select({ request: fastResponseRequests, publicationState: chatPublications.state })
            .from(fastResponseRequests).leftJoin(chatPublications, and(
              eq(chatPublications.companyId, fastResponseRequests.companyId),
              eq(chatPublications.commentId, fastResponseRequests.commentId),
              eq(chatPublications.endpointId, fastResponseRequests.endpointId),
              eq(chatPublications.conversationId, fastResponseRequests.conversationId),
            )).where(and(eq(fastResponseRequests.companyId, source.endpoint.companyId),
              eq(fastResponseRequests.endpointId, source.endpoint.id),
              eq(fastResponseRequests.deliveryId, deliveryId))).limit(1);
          if (fast && ["published", "delivery_unknown"].includes(fast.publicationState ?? "")) {
            await lease.commit(async tx => { await tx.update(chatActions).set({
              status: "processed", result: { code: "fast_response_superseded" }, updatedAt: new Date(),
            }).where(eq(chatActions.id, existing.id)); });
            return;
          }
          // Keep durable fallback work pending while the contextual receipt can
          // still arrive. Never race an in-flight or ambiguous external send.
          if (fast && (fast.publicationState === "streaming" ||
              (fast.request.expiresAt.getTime() > Date.now() &&
                (["pending", "running"].includes(fast.request.status) ||
                  ["pending", "retry"].includes(fast.publicationState ?? ""))))) return;
          // Do not post a placeholder "Working on this…" / "Review queued…"
          // comment on GitHub. Automatic PR reviews report live status through
          // the GitHub Check Run, and explicit @mentions use the eyes receipt
          // reaction; the first comment is posted only when results (or a
          // terminal status notice) are ready so subscribers get notified once.
          await lease.commit(async tx => {
            await tx.update(chatActions).set({
              status: "processed",
              result: {
                ...existing.result,
                final: false,
                code: "deferred_until_result",
                versionAt: source.delivery.createdAt.toISOString(),
              },
              updatedAt: new Date(),
            }).where(and(eq(chatActions.id, existing.id), sql`coalesce(${chatActions.result}->>'final', 'false') <> 'true'`));
          });
          return existing.result?.id ? { id: String(existing.result.id), url: String(existing.result.url) } : undefined;
        }
      }
      if (isMainPullResponse(source)) {
        const versionAt = finalVersionAt ?? new Date();
        const [newer] = await db.select({ id: chatActions.id }).from(chatActions)
          .innerJoin(chatDeliveries, and(eq(chatDeliveries.id, chatActions.deliveryId), eq(chatDeliveries.companyId, chatActions.companyId)))
          .where(and(
            eq(chatActions.companyId, source.endpoint.companyId),
            eq(chatActions.endpointId, source.endpoint.id),
            eq(chatActions.conversationId, source.conversation.id),
            eq(chatActions.kind, "github_response_comment"),
            ne(chatActions.deliveryId, deliveryId),
            gt(chatDeliveries.createdAt, source.delivery.createdAt),
          )).limit(1);
        if (newer) {
          const existing = await stageResponse(db, source);
          await lease.commit(async tx => {
            await tx.update(chatActions).set({
              status: "processed",
              result: { ...existing.result, final: true, code: "status_superseded", versionAt: versionAt.toISOString() },
              updatedAt: new Date(),
            }).where(and(eq(chatActions.id, existing.id), sql`coalesce(${chatActions.result}->>'final', 'false') <> 'true'`));
            await stageGitHubDeliveryReceiptRemoval(tx as unknown as Db, {
              companyId: source.endpoint.companyId, endpointId: source.endpoint.id,
              conversationId: source.conversation.id, deliveryId: source.delivery.id,
            });
          });
          return existing.result?.id ? { id: String(existing.result.id), url: String(existing.result.url) } : undefined;
        }
      }
      const github = await githubBotRepositoryClient(db, source.endpoint.companyId, source.endpoint.id, source.repositoryId, lease.fetch);
      const prefix = `/repos/${source.repository.split("/").map(encodeURIComponent).join("/")}`;
      const api: Api = { request: (path, options) => github(`${prefix}${path}`, options) };
      if (onlyExisting && !(await findResponseComment(source, api))) {
        const existing = await stageResponse(db, source);
        await lease.commit(async tx => {
          await tx.update(chatActions).set({ status: "cancelled", result: { final: true, code: "run_already_answered" }, updatedAt: new Date() }).where(eq(chatActions.id, existing.id));
          await stageGitHubDeliveryReceiptRemoval(tx as unknown as Db, {
            companyId: source.endpoint.companyId, endpointId: source.endpoint.id,
            conversationId: source.conversation.id, deliveryId: source.delivery.id,
          });
        });
        return;
      }
      return writeGitHubResponseComment(db, source, api, lease,
        { body: finalBody, final: !requestPaused,
          acknowledgement: false, status: true, preserveFinal, pausedVersion, code: noticeCode,
          versionAt: finalVersionAt ?? new Date() }, assertCurrent);
    });
  }
  async function requestsForRun(input: { companyId: string; endpointId: string; issueId: string; runId: string }) {
    const [run] = await db.select(responseRunColumns).from(heartbeatRuns).where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)));
    if (!run || boundRunIssueId(run) !== input.issueId) throw forbidden("GitHub run has no request binding");
    const originMessageId = await chatRunSourceMessageId(db, run, { allowLegacyWakeComment: true, provider: "github" });
    const wokeIds = [originMessageId, run.contextSnapshot?.wakeCommentId, ...(Array.isArray(run.contextSnapshot?.wakeCommentIds) ? run.contextSnapshot.wakeCommentIds : [])]
      .filter((id): id is string => typeof id === "string");
    const objectiveId = runObjectiveCommentId(run.contextSnapshot);
    const ids = [...new Set([...wokeIds, ...(objectiveId ? [objectiveId] : [])])];
    if (!ids.length) throw forbidden("GitHub run has no request binding");
    const rows = await db.select({ deliveryId: chatMessageLinks.deliveryId, commentId: chatMessageLinks.commentId }).from(chatMessageLinks)
      .innerJoin(chatConversations, and(eq(chatConversations.id, chatMessageLinks.conversationId), eq(chatConversations.companyId, input.companyId),
        eq(chatConversations.endpointId, input.endpointId), eq(chatConversations.issueId, input.issueId)))
      .where(and(eq(chatMessageLinks.companyId, input.companyId), eq(chatMessageLinks.endpointId, input.endpointId),
        inArray(chatMessageLinks.commentId, ids), eq(chatMessageLinks.direction, "inbound")))
      .orderBy(asc(chatMessageLinks.createdAt));
    // A request reached only as the run's objective can be on another thread
    // of the task, such as a reply to an inline finding.
    const links = rows.map(row => ({ deliveryId: row.deliveryId,
      objectiveOnly: objectiveId !== null && row.commentId === objectiveId && !wokeIds.includes(objectiveId) }));
    return { run, links };
  }
  async function finishRun(input: { companyId: string; endpointId: string; issueId: string; runId: string; closePrimary?: boolean; reviewedAt?: Date },
    primary: Source, receipt: { id: string; url: string }, api: Api, lease: Lease, assertCurrent: () => Promise<void>) {
    const { run, links } = await requestsForRun(input);
    if (run.agentId !== primary.endpoint.assignedAgentId) throw forbidden("GitHub response authority changed");
    const reviewedAt = input.reviewedAt ?? new Date();
    for (const link of links) {
      if (!link.deliveryId || (link.deliveryId === primary.delivery.id && !input.closePrimary)) continue;
      const sibling = await context(link.deliveryId);
      if (sibling.endpoint.id !== primary.endpoint.id || sibling.number !== primary.number || sibling.replyId !== primary.replyId || sibling.conversation.id !== primary.conversation.id) {
        // This response does not answer another thread's objective request.
        // Leave it to settle in its own thread instead of stopping publication.
        if (link.objectiveOnly) continue;
        throw forbidden("Coalesced GitHub response belongs to another conversation");
      }
      const [response] = await db.select().from(chatActions).where(and(eq(chatActions.deliveryId, link.deliveryId), eq(chatActions.kind, "github_response_comment")));
      const replacesStoppedNotice = input.closePrimary === true && link.deliveryId === primary.delivery.id &&
        isOlderStoppedNotice(response?.result, reviewedAt);
      if (!response || (response.result?.final === true && !replacesStoppedNotice)) continue;
      if (isMainPullResponse(primary) && !input.closePrimary) {
        // Every coalesced request shares the published main comment. Settle
        // receipts without replacing the assessment with a link to itself.
        await retireLegacyResponsePlaceholder(sibling, response.result, receipt, api,
          async () => { await assertCurrent(); await context(link.deliveryId!); });
        await lease.commit(async tx => { await tx.update(chatActions).set({ status: "processed",
          result: { ...response.result, ...receipt, final: true }, updatedAt: new Date(),
        }).where(eq(chatActions.id, response.id)); });
        continue;
      }
      // Never create a sibling placeholder just to close it. Mark a failed
      // acknowledgement settled so its maintenance retry cannot post later.
      if (!response.result?.id && !(await findResponseComment(sibling, api))) {
        await lease.commit(async tx => { await tx.update(chatActions).set({ status: "cancelled", result: { final: true, code: "run_already_answered" }, updatedAt: new Date() }).where(eq(chatActions.id, response.id)); });
        continue;
      }
      try {
        await writeGitHubResponseComment(db, sibling, api, lease, {
          body: link.deliveryId === primary.delivery.id
            ? `Review complete. See the [review finding](${receipt.url}).`
            : `Handled with the [response to this request](${receipt.url}).`, final: true,
          versionAt: replacesStoppedNotice ? reviewedAt : new Date(),
          closeStoppedNotice: replacesStoppedNotice,
        }, async () => { await assertCurrent(); await context(link.deliveryId!); });
      } catch (error) {
        const details = error instanceof HttpError ? error.details as { code?: string; providerStatus?: number } | undefined : undefined;
        const deleted = responseCommentDeleted(error) || (details?.code === "github_bot_operation_failed" && details.providerStatus === 404);
        if (!response.result?.id || !deleted) throw error;
        // A human can delete an earlier working comment while the coalesced
        // review runs. Settle that exact receipt without recreating the comment
        // or blocking the current response and check publication.
        await assertCurrent();
        await context(link.deliveryId);
        await lease.commit(async tx => { await tx.update(chatActions).set({ status: "cancelled",
          result: { ...response.result, final: true, code: "response_deleted" }, updatedAt: new Date(),
        }).where(and(eq(chatActions.id, response.id), eq(chatActions.companyId, input.companyId),
          eq(chatActions.endpointId, input.endpointId))); });
      }
    }
  }
  async function failRun(input: { companyId: string; endpointId: string; issueId: string; runId: string; body: string }) {
    const { run, links } = await requestsForRun(input);
    let receipt: { id: string; url: string } | undefined;
    for (const link of links) {
      if (!link.deliveryId) continue;
      const responseForRequest = async () => (await db.select({ result: chatActions.result }).from(chatActions).where(and(
        eq(chatActions.companyId, input.companyId), eq(chatActions.endpointId, input.endpointId),
        eq(chatActions.deliveryId, link.deliveryId!), eq(chatActions.kind, "github_response_comment"),
      )).limit(1))[0];
      if ((await responseForRequest())?.result?.final === true) continue;
      const assertRun = async () => {
        const source = await context(link.deliveryId!);
        const [current] = await db.select(responseRunColumns).from(heartbeatRuns).where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, input.companyId)));
        if (!current || current.agentId !== source.endpoint.assignedAgentId ||
            !(FINISHED_RUN_STATUSES as readonly string[]).includes(current.status) ||
            source.endpoint.id !== input.endpointId || source.conversation.issueId !== input.issueId ||
            boundRunIssueId(current) !== input.issueId)
          throw forbidden("GitHub failure authority changed");
        const [latest] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, source.endpoint.assignedAgentId),
          sql`coalesce(${heartbeatRuns.nativeIssueId}::text, ${heartbeatRuns.contextSnapshot}->>'issueId') = ${input.issueId}`,
        )).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
        if (latest?.id !== run.id) throw forbidden("A newer GitHub run owns the response");
        if ((await responseForRequest())?.result?.final === true) throw forbidden("GitHub request already has a final response");
        if (current.nativePresentationPending) throw conflict("GitHub native response presentation is still being resolved");
        if (awaitsAutomaticContinuation(current, true)) throw conflict("GitHub run continues automatically");
        if (isMainPullResponse(source) && current.passiveResponseWait) throw forbidden("GitHub run intentionally yielded without a new response");
        if (current.governedResponseWait) throw forbidden("GitHub run is waiting on a governed response");
        if (await githubRunReplyState(db, input) !== "none") throw conflict("GitHub reply is still being resolved");
      };
      const source = await context(link.deliveryId);
      const notice = await latestResponseNotice(db, { companyId: input.companyId,
        endpointId: input.endpointId, issueId: input.issueId, since: source.delivery.createdAt, threadId: source.conversation.externalThreadId });
      receipt = await acknowledge(link.deliveryId, notice ?? input.body, assertRun);
    }
    if (!receipt) throw forbidden("GitHub failure has no request binding");
    return receipt;
  }
  async function hasWorkingResponseForRun(input: { companyId: string; endpointId: string; issueId: string; runId: string }) {
    const { links } = await requestsForRun(input);
    const ids = links.map(link => link.deliveryId).filter((id): id is string => !!id);
    if (!ids.length) return false;
    const responses = await db.select({ result: chatActions.result }).from(chatActions).where(and(
      eq(chatActions.companyId, input.companyId), eq(chatActions.endpointId, input.endpointId),
      inArray(chatActions.deliveryId, ids), eq(chatActions.kind, "github_response_comment")));
    return responses.some(response => response.result?.final !== true);
  }
  async function processPending(limit = 10) {
    const rows = await db.select().from(chatActions).where(and(eq(chatActions.kind, "github_response_comment"),
      or(eq(chatActions.status, "received"), and(eq(chatActions.status, "failed"), sql`${chatActions.result}->>'retryable' = 'true'`,
        sql`(${chatActions.result}->>'retryAt')::timestamptz <= now()`)))).orderBy(asc(chatActions.createdAt)).limit(limit);
    for (const row of rows) if (row.deliveryId) await tryAcknowledge(row.deliveryId);
    return rows.length + await processTerminalResponses(limit);
  }
  async function processTerminalResponses(limit = 10) {
    // Recovery can stop execution before a milestone publication is staged.
    // Revisit acknowledged requests with terminal execution, even after a
    // restart; successful acknowledgement is not successful task completion.
    const stopped = await db.select({ deliveryId: chatActions.deliveryId }).from(chatActions)
      .innerJoin(chatConversations, and(eq(chatConversations.id, chatActions.conversationId), eq(chatConversations.companyId, chatActions.companyId)))
      .innerJoin(chatEndpoints, and(eq(chatEndpoints.id, chatActions.endpointId), eq(chatEndpoints.companyId, chatActions.companyId)))
      .innerJoin(issues, and(eq(issues.id, chatConversations.issueId), eq(issues.companyId, chatActions.companyId)))
      .where(and(eq(chatActions.kind, "github_response_comment"), eq(chatActions.status, "processed"),
        sql`coalesce(${chatActions.result}->>'final', 'false') <> 'true'`,
        sql`exists (select 1 from ${heartbeatRuns} r where r.company_id = ${chatActions.companyId}
          and r.agent_id = ${chatEndpoints.assignedAgentId}
          and coalesce(r.native_issue_id::text, r.context_snapshot->>'issueId') = ${chatConversations.issueId}::text
          and ${finishedRunStatusSql(sql`r.status`)}
          and not exists (select 1 from ${heartbeatRuns} newer where newer.company_id = r.company_id
            and newer.agent_id = r.agent_id
            and coalesce(newer.native_issue_id::text, newer.context_snapshot->>'issueId') = ${chatConversations.issueId}::text
            and (newer.created_at, newer.id) > (r.created_at, r.id))
          and (${issues.status} = 'blocked' or r.active_identity_context_id is not null or exists (select 1 from ${chatMessageLinks} l
            join ${heartbeatRuns} q on q.company_id = r.company_id and q.agent_id = r.agent_id
              and ${runBoundToIssue(sql`q`, sql`${chatConversations.issueId}`)}
              and ${finishedRunStatusSql(sql`q.status`)}
            where l.company_id = ${chatActions.companyId} and l.endpoint_id = ${chatActions.endpointId}
              and l.delivery_id = ${chatActions.deliveryId} and l.direction = 'inbound'
              -- The run that woke for this request; a newer run may follow it.
              and ${runWokeForComment(sql`q`, sql`l.comment_id`)})))`,
      )).orderBy(asc(chatActions.updatedAt)).limit(limit);
    for (const row of stopped) if (row.deliveryId) await tryAcknowledge(row.deliveryId);
    return stopped.length;
  }
  async function tryAcknowledge(deliveryId: string, canContinue = () => true) {
    try { return await acknowledge(deliveryId, undefined, undefined, canContinue); }
    catch (error) {
      if (error === stoppedAcknowledgement || !canContinue()) return;
      const [row] = await db.select().from(chatActions).where(and(eq(chatActions.kind, "github_response_comment"), eq(chatActions.deliveryId, deliveryId)));
      if (!row || row.result?.final === true) return;
      const attempts = Number(row.result?.attempts ?? 0) + 1;
      const denied = error instanceof Error && "status" in error && error.status === 403;
      const details = error instanceof HttpError ? error.details as { code?: string; retryable?: boolean } | undefined : undefined;
      if (row.result?.id && responseCommentDeleted(error)) {
        // Someone deleted the posted comment. Settle the request without
        // recreating it, as finishRun does for coalesced requests.
        await db.transaction(async tx => {
          await notifyChatResponseAvailability(tx, { companyId: row.companyId, deliveryId });
          await tx.update(chatActions).set({ status: "cancelled", result: { ...row.result, final: true, code: "response_deleted" },
            updatedAt: new Date() }).where(and(eq(chatActions.id, row.id), sql`coalesce(${chatActions.result}->>'final', 'false') <> 'true'`));
        });
        return;
      }
      await db.transaction(async tx => {
        await notifyChatResponseAvailability(tx, { companyId: row.companyId, deliveryId });
        await tx.update(chatActions).set({ status: denied ? "cancelled" : "failed", result: {
          // Temporary failures (network, rate limit, 5xx) keep retrying with
          // backoff up to 5 minutes, then hourly. An error GitHub calls
          // permanent stops after 8 attempts, since retrying cannot fix it.
          ...row.result, attempts, retryable: !denied && (details?.retryable !== false || attempts < 8),
          retryAt: new Date(Date.now() + (attempts < 8 ? Math.min(300000, 1000 * 2 ** attempts) : 3_600_000)).toISOString(),
          code: denied ? "authorization_changed" : "acknowledgement_unconfirmed",
        }, updatedAt: new Date() }).where(and(eq(chatActions.id, row.id), sql`coalesce(${chatActions.result}->>'final', 'false') <> 'true'`));
      });
    }
  }
  return { tryAcknowledge, processPending, processTerminalResponses, failRun, finishRun, hasWorkingResponseForRun,
    registerTerminalResponseWork: (coordinator: ReturnType<typeof createDeliveryWorkCoordinator>, canRun: () => boolean) =>
      registerGitHubTerminalResponseWork(db, coordinator, tryAcknowledge, canRun),
    registerAcknowledgementWork: (coordinator: ReturnType<typeof createDeliveryWorkCoordinator>, canRun: () => boolean) =>
      registerGitHubAcknowledgementWork(db, coordinator, tryAcknowledge, canRun),
  };
}
