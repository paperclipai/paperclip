import { and, asc, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatMessageLinks,
  chatPublications,
  heartbeatRuns,
  issueComments,
  type Db,
} from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { logger } from "../../../middleware/logger.js";
import { dueChatAction, PROVIDER_EFFECT_STALE_MS } from "../../chat-action-work.js";
import { chatCredentialMutationLease } from "../../chat-credential-mutation-lease.js";
import { classifyChatPublicationError } from "../../chat-publication-errors.js";
import { notifyChatActionWork } from "../../chat-work-notifications.js";
import type { ChatEndpointRuntime } from "../../voice/voice-runtime.js";
import type {
  DbOrTransaction,
  DbTransaction,
  EndpointRecord,
  EndpointRow,
  LifecycleRuntimeFence,
} from "../runtime-types.js";
import { PaperclipSlackAdapter } from "./adapter.js";
import { slackThreadChannelId, slackThreadRootMessageId } from "./messages.js";
import {
  isSlackPublicProgress,
  SLACK_PUBLIC_PROGRESS_KEY_MARKER,
  slackRunWorkingKeyPrefix,
} from "./public-progress.js";

const MAX_CLEANUP_ATTEMPTS = 3;
const SLACK_TS_PATTERN = /^\d+\.\d+$/;
const PAYLOAD_FIELDS = [
  "version",
  "finalPublicationId",
  "targetPublicationId",
  "targetMessageId",
  "runId",
  "runtimeGeneration",
  "credentialFingerprint",
] as const;
const ALLOWED_PAYLOAD_KEYS = new Set<string>(PAYLOAD_FIELDS);

export type SlackProgressCleanupPayload = {
  version: 1;
  finalPublicationId: string;
  targetPublicationId: string;
  targetMessageId: string;
  runId: string;
  runtimeGeneration: number;
  credentialFingerprint: string;
};

export type SlackProgressCleanupOutcome =
  | "deleted"
  | "already_absent"
  | "retained"
  | "unconfirmed";

export type SlackProgressCleanupTarget = {
  channelId: string;
  isTopLevelTarget: boolean;
};

type SlackProgressCleanupOptions = {
  endpointRecord: (endpointId: string) => Promise<EndpointRecord | null>;
  withCredentialMutationLease: ReturnType<typeof chatCredentialMutationLease>;
  runtimeCallbackEndpoint: (
    tx: DbTransaction,
    endpointId: string,
    context: LifecycleRuntimeFence,
    statuses: EndpointRow["status"][],
  ) => Promise<EndpointRow | null>;
  runtimeFor: (endpoint: EndpointRow) => Promise<ChatEndpointRuntime>;
  nonDirectDestinationAllowed: (
    endpoint: EndpointRow,
    resource: typeof chatEndpointResources.$inferSelect | null | undefined,
  ) => boolean;
  authorizeRetainedChatSourcePublication: (
    tx: DbOrTransaction,
    publication: typeof chatPublications.$inferSelect,
  ) => Promise<boolean>;
  redactError: (error: unknown) => string;
};

export function slackProgressCleanupActionId(
  finalPublicationId: string,
  targetPublicationId: string,
): string {
  return `slack-progress-cleanup:${finalPublicationId}:${targetPublicationId}`;
}

function isStrictUuid(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && isUuidLike(value);
}

export function parseSlackProgressCleanupPayload(
  value: Record<string, unknown>,
): SlackProgressCleanupPayload | null {
  const keys = Object.keys(value);
  if (
    keys.length !== PAYLOAD_FIELDS.length ||
    keys.some((key) => !ALLOWED_PAYLOAD_KEYS.has(key))
  ) {
    return null;
  }
  if (
    value.version !== 1 ||
    !isStrictUuid(value.finalPublicationId) ||
    !isStrictUuid(value.targetPublicationId) ||
    value.finalPublicationId === value.targetPublicationId ||
    !isStrictUuid(value.runId) ||
    typeof value.targetMessageId !== "string" ||
    !SLACK_TS_PATTERN.test(value.targetMessageId) ||
    typeof value.runtimeGeneration !== "number" ||
    !Number.isSafeInteger(value.runtimeGeneration) ||
    value.runtimeGeneration < 0 ||
    typeof value.credentialFingerprint !== "string" ||
    !value.credentialFingerprint
  ) {
    return null;
  }
  return value as SlackProgressCleanupPayload;
}

/** Isolate optional cleanup staging in a nested savepoint so a staging failure
 * can never roll back an already-delivered final reply into delivery_unknown. */
async function withOptionalCleanupSavepoint<T>(
  db: DbOrTransaction,
  scope: Record<string, string>,
  work: (tx: DbOrTransaction) => Promise<T>,
): Promise<T | null> {
  let operationFailed = false;
  let operationError: unknown;
  try {
    return await db.transaction(async (savepoint) => {
      try {
        return await work(savepoint);
      } catch (error) {
        operationFailed = true;
        operationError = error;
        throw error;
      }
    });
  } catch (error) {
    if (!operationFailed || error !== operationError) throw error;
    logger.warn(scope, "Slack progress cleanup staging rolled back");
    return null;
  }
}

export async function stageSlackProgressCleanup(
  db: DbOrTransaction,
  input: {
    endpoint: EndpointRow;
    publication: typeof chatPublications.$inferSelect;
    runtimeContext: LifecycleRuntimeFence;
  },
): Promise<void> {
  const { endpoint, publication, runtimeContext } = input;
  if (
    endpoint.provider !== "slack" ||
    publication.state !== "published" ||
    !publication.publishedAt ||
    !publication.commentId ||
    !publication.providerMessageId ||
    publication.payload.progressState !== undefined
  ) {
    return;
  }

  const selection = await withOptionalCleanupSavepoint(
    db,
    { finalPublicationId: publication.id },
    async (tx) => {
      const [owner] = await tx
        .select({ runId: issueComments.createdByRunId })
        .from(issueComments)
        .innerJoin(
          heartbeatRuns,
          and(
            eq(heartbeatRuns.id, issueComments.createdByRunId),
            eq(heartbeatRuns.companyId, publication.companyId),
            eq(heartbeatRuns.agentId, issueComments.authorAgentId),
            sql`(${heartbeatRuns.issueId} = ${publication.issueId}
              OR ${heartbeatRuns.nativeIssueId} = ${publication.issueId}
              OR ${heartbeatRuns.contextSnapshot}->>'issueId' = ${publication.issueId}::text)`,
          ),
        )
        .innerJoin(
          chatMessageLinks,
          and(
            eq(chatMessageLinks.companyId, publication.companyId),
            eq(chatMessageLinks.endpointId, publication.endpointId),
            eq(chatMessageLinks.conversationId, publication.conversationId),
            eq(chatMessageLinks.publicationId, publication.id),
            eq(chatMessageLinks.direction, "outbound"),
            eq(chatMessageLinks.providerMessageId, publication.providerMessageId!),
          ),
        )
        .where(
          and(
            eq(issueComments.id, publication.commentId!),
            eq(issueComments.companyId, publication.companyId),
            eq(issueComments.issueId, publication.issueId),
            eq(issueComments.authorType, "agent"),
          ),
        )
        .limit(1);

      const runId = owner?.runId;
      if (!runId) return null;

      const workingPrefix = slackRunWorkingKeyPrefix(runId, endpoint.id);
      const targets = await tx
        .select({
          id: chatPublications.id,
          idempotencyKey: chatPublications.idempotencyKey,
          providerMessageId: chatPublications.providerMessageId,
        })
        .from(chatPublications)
        .innerJoin(
          chatMessageLinks,
          and(
            eq(chatMessageLinks.companyId, publication.companyId),
            eq(chatMessageLinks.endpointId, publication.endpointId),
            eq(chatMessageLinks.conversationId, publication.conversationId),
            eq(chatMessageLinks.publicationId, chatPublications.id),
            eq(chatMessageLinks.direction, "outbound"),
            eq(
              chatMessageLinks.providerMessageId,
              chatPublications.providerMessageId,
            ),
          ),
        )
        .where(
          and(
            eq(chatPublications.companyId, publication.companyId),
            eq(chatPublications.endpointId, publication.endpointId),
            eq(chatPublications.conversationId, publication.conversationId),
            eq(chatPublications.issueId, publication.issueId),
            eq(chatPublications.state, "published"),
            isNotNull(chatPublications.publishedAt),
            isNull(chatPublications.commentId),
            sql`${chatPublications.payload}->>'progressState' in ('queued', 'working')`,
            sql`(${chatPublications.idempotencyKey} = ${workingPrefix}
              OR starts_with(${chatPublications.idempotencyKey}, ${`${workingPrefix}:native:`}))`,
          ),
        );

      return {
        runId,
        targets: targets.filter((target) => !isSlackPublicProgress(target)),
      };
    },
  );
  if (!selection) return;

  for (const target of selection.targets) {
    if (!target.providerMessageId) continue;
    const payload = parseSlackProgressCleanupPayload({
      version: 1,
      finalPublicationId: publication.id,
      targetPublicationId: target.id,
      targetMessageId: target.providerMessageId,
      runId: selection.runId,
      runtimeGeneration: runtimeContext.generation,
      credentialFingerprint: runtimeContext.credentialFingerprint,
    });
    if (!payload) continue;

    await withOptionalCleanupSavepoint(
      db,
      { finalPublicationId: publication.id, targetPublicationId: target.id },
      async (tx) => {
        const providerActionId = slackProgressCleanupActionId(
          publication.id,
          target.id,
        );
        await notifyChatActionWork(tx, "slack_progress_cleanup");
        const [inserted] = await tx
          .insert(chatActions)
          .values({
            companyId: endpoint.companyId,
            endpointId: endpoint.id,
            conversationId: publication.conversationId,
            deliveryId: null,
            principalId: null,
            kind: "slack_progress_cleanup",
            providerActionId,
            payload,
            status: "received",
          })
          .onConflictDoNothing()
          .returning({ id: chatActions.id });

        if (!inserted) {
          const [existing] = await tx
            .select({
              kind: chatActions.kind,
              payload: chatActions.payload,
            })
            .from(chatActions)
            .where(
              and(
                eq(chatActions.companyId, endpoint.companyId),
                eq(chatActions.endpointId, endpoint.id),
                eq(chatActions.providerActionId, providerActionId),
              ),
            )
            .limit(1);
          const existingPayload = existing
            ? parseSlackProgressCleanupPayload(existing.payload)
            : null;
          if (
            !existing ||
            existing.kind !== "slack_progress_cleanup" ||
            !existingPayload ||
            PAYLOAD_FIELDS.some((key) => existingPayload[key] !== payload[key])
          ) {
            throw new Error(
              "Slack progress cleanup identity conflicts with retained work",
            );
          }
        }
      },
    );
  }
}

export async function executeSlackProgressCleanup(input: {
  adapter: unknown;
  target: SlackProgressCleanupTarget;
  targetMessageId: string;
  assertCurrent: () => Promise<boolean>;
  onBeforeDelete?: () => void;
}): Promise<SlackProgressCleanupOutcome> {
  const { adapter, target, targetMessageId, assertCurrent, onBeforeDelete } =
    input;
  if (!(adapter instanceof PaperclipSlackAdapter)) return "retained";

  if (target.isTopLevelTarget) {
    // Only top-level DM placeholders can be safely probed for replies here;
    // channel-root placeholders are always retained.
    if (!/^D[A-Z0-9]+$/.test(target.channelId)) return "retained";
    const proof = await adapter.progressRootProof(
      target.channelId,
      targetMessageId,
    );
    if (proof === "already_absent") return "already_absent";
    if (proof !== "no_replies") return "retained";
  }

  if (!(await assertCurrent())) return "retained";
  onBeforeDelete?.();
  return adapter.deleteProgressMessage(target.channelId, targetMessageId);
}

async function hasLocalReplyAnchor(
  tx: DbOrTransaction,
  scope: Pick<typeof chatActions.$inferSelect, "companyId" | "endpointId">,
  channelId: string,
  targetMessageId: string,
): Promise<boolean> {
  const rootThreadId = `slack:${channelId}:${targetMessageId}`;
  const [anchoredConversation] = await tx
    .select({ id: chatConversations.id })
    .from(chatConversations)
    .where(
      and(
        eq(chatConversations.companyId, scope.companyId),
        eq(chatConversations.endpointId, scope.endpointId),
        eq(chatConversations.externalThreadId, rootThreadId),
      ),
    )
    .limit(1);
  if (anchoredConversation) return true;

  const [anchoredDelivery] = await tx
    .select({ id: chatDeliveries.id })
    .from(chatDeliveries)
    .where(
      and(
        eq(chatDeliveries.companyId, scope.companyId),
        eq(chatDeliveries.endpointId, scope.endpointId),
        inArray(chatDeliveries.eventKind, [
          "message",
          "mention",
          "direct_message",
          "message_updated",
          "message_deleted",
          "message_restored",
        ]),
        sql`(${chatDeliveries.normalizedEvent}->'conversation'->>'externalThreadId' = ${rootThreadId}
          OR (${chatDeliveries.normalizedEvent}->'conversation'->>'externalConversationId' in (${channelId}, ${`slack:${channelId}`})
            AND ${chatDeliveries.normalizedEvent}->'message'->>'providerMessageId' = ${targetMessageId}))`,
      ),
    )
    .limit(1);
  return Boolean(anchoredDelivery);
}

export function createSlackProgressCleanup(
  db: Db,
  options: SlackProgressCleanupOptions,
) {
  const {
    endpointRecord,
    withCredentialMutationLease,
    runtimeCallbackEndpoint,
    runtimeFor,
    nonDirectDestinationAllowed,
    authorizeRetainedChatSourcePublication,
    redactError,
  } = options;

  async function findDeletableCleanupTarget(
    tx: DbTransaction,
    action: typeof chatActions.$inferSelect,
    endpoint: EndpointRow,
    payload: SlackProgressCleanupPayload,
  ): Promise<SlackProgressCleanupTarget | null> {
    if (
      endpoint.provider !== "slack" ||
      !action.conversationId ||
      action.deliveryId !== null ||
      action.principalId !== null ||
      action.providerActionId !==
        slackProgressCleanupActionId(
          payload.finalPublicationId,
          payload.targetPublicationId,
        )
    ) {
      return null;
    }

    // Completed conversations stay eligible so async cleanup can still remove
    // the stale placeholder after a final reply closes the conversation.
    const [conversation] = await tx
      .select()
      .from(chatConversations)
      .where(
        and(
          eq(chatConversations.companyId, endpoint.companyId),
          eq(chatConversations.endpointId, endpoint.id),
          eq(chatConversations.id, action.conversationId),
          inArray(chatConversations.state, ["active", "waiting", "completed"]),
        ),
      )
      .for("update");
    if (!conversation) return null;

    const channelId = slackThreadChannelId(conversation.externalThreadId);
    if (!channelId) return null;

    const [resource] = await tx
      .select()
      .from(chatEndpointResources)
      .where(
        and(
          eq(chatEndpointResources.companyId, endpoint.companyId),
          eq(chatEndpointResources.endpointId, endpoint.id),
          conversation.resourceId
            ? eq(chatEndpointResources.id, conversation.resourceId)
            : eq(chatEndpointResources.providerResourceId, channelId),
        ),
      )
      .for("update");

    const isDirectMessage =
      conversation.isDirectMessage === true ||
      resource?.type === "direct_message" ||
      /^D[A-Z0-9]+$/i.test(channelId);
    const destinationAllowed = isDirectMessage
      ? endpoint.allowDirectMessages
      : nonDirectDestinationAllowed(endpoint, resource);
    if (!destinationAllowed) return null;

    const finalPublication = alias(chatPublications, "final_publication");
    const targetPublication = alias(chatPublications, "target_publication");
    const finalLink = alias(chatMessageLinks, "final_message_link");
    const targetLink = alias(chatMessageLinks, "target_message_link");
    const workingPrefix = slackRunWorkingKeyPrefix(payload.runId, endpoint.id);

    const [matched] = await tx
      .select({ finalPublication })
      .from(finalPublication)
      .innerJoin(
        issueComments,
        and(
          eq(issueComments.id, finalPublication.commentId),
          eq(issueComments.companyId, finalPublication.companyId),
          eq(issueComments.issueId, finalPublication.issueId),
          eq(issueComments.authorType, "agent"),
          eq(issueComments.createdByRunId, payload.runId),
        ),
      )
      .innerJoin(
        heartbeatRuns,
        and(
          eq(heartbeatRuns.id, payload.runId),
          eq(heartbeatRuns.companyId, finalPublication.companyId),
          eq(heartbeatRuns.agentId, issueComments.authorAgentId),
          sql`(${heartbeatRuns.issueId} = ${finalPublication.issueId}
            OR ${heartbeatRuns.nativeIssueId} = ${finalPublication.issueId}
            OR ${heartbeatRuns.contextSnapshot}->>'issueId' = ${finalPublication.issueId}::text)`,
        ),
      )
      .innerJoin(
        targetPublication,
        and(
          eq(targetPublication.id, payload.targetPublicationId),
          eq(targetPublication.companyId, finalPublication.companyId),
          eq(targetPublication.endpointId, finalPublication.endpointId),
          eq(targetPublication.conversationId, finalPublication.conversationId),
          eq(targetPublication.issueId, finalPublication.issueId),
          eq(targetPublication.state, "published"),
          isNotNull(targetPublication.publishedAt),
          isNull(targetPublication.commentId),
          eq(targetPublication.providerMessageId, payload.targetMessageId),
          sql`${targetPublication.payload}->>'progressState' in ('queued', 'working')`,
          sql`position(${SLACK_PUBLIC_PROGRESS_KEY_MARKER} in ${targetPublication.idempotencyKey}) = 0`,
          sql`(${targetPublication.idempotencyKey} = ${workingPrefix}
            OR starts_with(${targetPublication.idempotencyKey}, ${`${workingPrefix}:native:`}))`,
        ),
      )
      .innerJoin(
        finalLink,
        and(
          eq(finalLink.companyId, finalPublication.companyId),
          eq(finalLink.endpointId, finalPublication.endpointId),
          eq(finalLink.conversationId, finalPublication.conversationId),
          eq(finalLink.publicationId, finalPublication.id),
          eq(finalLink.direction, "outbound"),
          eq(finalLink.providerMessageId, finalPublication.providerMessageId),
        ),
      )
      .innerJoin(
        targetLink,
        and(
          eq(targetLink.companyId, targetPublication.companyId),
          eq(targetLink.endpointId, targetPublication.endpointId),
          eq(targetLink.conversationId, targetPublication.conversationId),
          eq(targetLink.publicationId, targetPublication.id),
          eq(targetLink.direction, "outbound"),
          eq(targetLink.providerMessageId, targetPublication.providerMessageId),
        ),
      )
      .where(
        and(
          eq(finalPublication.id, payload.finalPublicationId),
          eq(finalPublication.companyId, endpoint.companyId),
          eq(finalPublication.endpointId, endpoint.id),
          eq(finalPublication.conversationId, conversation.id),
          eq(finalPublication.issueId, conversation.issueId),
          eq(finalPublication.state, "published"),
          isNotNull(finalPublication.publishedAt),
          isNotNull(finalPublication.providerMessageId),
          isNotNull(finalPublication.commentId),
          sql`${finalPublication.payload}->>'progressState' is null`,
        ),
      )
      .limit(1);

    if (!matched) return null;
    if (
      !(await authorizeRetainedChatSourcePublication(
        tx,
        matched.finalPublication,
      ))
    ) {
      return null;
    }
    if (await hasLocalReplyAnchor(tx, action, channelId, payload.targetMessageId)) {
      return null;
    }

    const rootMessageId = slackThreadRootMessageId(
      conversation.externalThreadId,
    );
    return {
      channelId,
      isTopLevelTarget:
        !rootMessageId || rootMessageId === payload.targetMessageId,
    };
  }

  async function settleStaleCleanup(
    action: typeof chatActions.$inferSelect,
    staleBefore: Date,
  ): Promise<void> {
    const attempts =
      typeof action.result?.attempts === "number" ? action.result.attempts : 0;
    await db.transaction(async (tx) => {
      await notifyChatActionWork(tx, "slack_progress_cleanup");
      await tx
        .update(chatActions)
        .set({
          status: "processed",
          result: {
            code: "slack_progress_cleanup",
            outcome: "unconfirmed",
            attempts,
          },
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(chatActions.id, action.id),
            eq(chatActions.kind, "slack_progress_cleanup"),
            eq(chatActions.status, "processing"),
            lte(chatActions.updatedAt, staleBefore),
            sql`coalesce((${chatActions.result}->>'attempts')::int, 0) = ${attempts}`,
          ),
        );
    });
  }

  async function settleProcessingCleanup(
    tx: DbOrTransaction,
    actionId: string,
    attempt: number,
    outcome: SlackProgressCleanupOutcome,
  ): Promise<void> {
    await notifyChatActionWork(tx, "slack_progress_cleanup");
    const completed = await tx
      .update(chatActions)
      .set({
        status: "processed",
        result: {
          code: "slack_progress_cleanup",
          outcome,
          attempts: attempt,
        },
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(chatActions.id, actionId),
          eq(chatActions.kind, "slack_progress_cleanup"),
          eq(chatActions.status, "processing"),
          sql`(${chatActions.result}->>'attempts')::int = ${attempt}`,
        ),
      )
      .returning({ id: chatActions.id });
    if (!completed.length) {
      throw new Error(
        "Slack progress cleanup attempt ownership changed before settlement",
      );
    }
  }

  async function processSlackProgressCleanup(
    actionId: string,
  ): Promise<"processed" | "pending" | "failed"> {
    const [action] = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.id, actionId),
          eq(chatActions.kind, "slack_progress_cleanup"),
        ),
      )
      .limit(1);
    if (!action) return "failed";

    const payload = parseSlackProgressCleanupPayload(action.payload);
    if (!payload) {
      await db.transaction(async (tx) => {
        await notifyChatActionWork(tx, "slack_progress_cleanup");
        await tx
          .update(chatActions)
          .set({
            status: "failed",
            result: {
              code: "slack_progress_cleanup_payload_invalid",
              retryable: false,
            },
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(chatActions.id, action.id),
              eq(chatActions.kind, "slack_progress_cleanup"),
              eq(chatActions.status, action.status),
            ),
          );
      });
      return "failed";
    }

    if (action.status === "processed") return "processed";
    if (action.status === "processing") {
      const staleBefore = new Date(Date.now() - PROVIDER_EFFECT_STALE_MS);
      if (action.updatedAt > staleBefore) {
        return "pending";
      }
      await settleStaleCleanup(action, staleBefore);
      return "processed";
    }
    if (action.status === "failed") {
      if (action.result?.retryable !== true) return "failed";
      const retryAt =
        typeof action.result.retryAt === "string"
          ? new Date(action.result.retryAt)
          : null;
      if (retryAt && retryAt > new Date()) return "pending";
    } else if (action.status !== "received") {
      return "failed";
    }

    const attempt =
      (typeof action.result?.attempts === "number" ? action.result.attempts : 0) +
      1;
    const record = await endpointRecord(action.endpointId);
    if (!record || record.endpoint.provider !== "slack") {
      await db.transaction(async (tx) => {
        await notifyChatActionWork(tx, "slack_progress_cleanup");
        await tx
          .update(chatActions)
          .set({
            status: "processed",
            result: {
              code: "slack_progress_cleanup",
              outcome: "retained",
              attempts: attempt,
            },
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(chatActions.id, action.id),
              eq(chatActions.kind, "slack_progress_cleanup"),
              eq(chatActions.status, action.status),
            ),
          );
      });
      return "processed";
    }

    let ownsClaim = false;
    let deleteAttempted = false;
    try {
      return await withCredentialMutationLease(
        record.endpoint,
        async (credentialLease) => {
          const claim = await db.transaction(async (tx) => {
            await credentialLease.assertOwned(tx);
            const [currentAction] = await tx
              .select()
              .from(chatActions)
              .where(
                and(
                  eq(chatActions.id, action.id),
                  eq(chatActions.kind, "slack_progress_cleanup"),
                  eq(chatActions.status, action.status),
                ),
              )
              .for("update");
            if (!currentAction) return null;

            const currentEndpoint = await runtimeCallbackEndpoint(
              tx,
              currentAction.endpointId,
              {
                generation: payload.runtimeGeneration,
                credentialFingerprint: payload.credentialFingerprint,
              },
              ["verifying", "active"],
            );
            const target = currentEndpoint
              ? await findDeletableCleanupTarget(
                  tx,
                  currentAction,
                  currentEndpoint,
                  payload,
                )
              : null;

            await notifyChatActionWork(tx, "slack_progress_cleanup");
            if (!currentEndpoint || !target) {
              await tx
                .update(chatActions)
                .set({
                  status: "processed",
                  result: {
                    code: "slack_progress_cleanup",
                    outcome: "retained",
                    attempts: attempt,
                  },
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(chatActions.id, currentAction.id),
                    eq(chatActions.kind, "slack_progress_cleanup"),
                    eq(chatActions.status, currentAction.status),
                  ),
                );
              await credentialLease.assertOwned(tx);
              return { outcome: "retained" as const };
            }

            const [claimed] = await tx
              .update(chatActions)
              .set({
                status: "processing",
                result: { attempts: attempt },
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(chatActions.id, currentAction.id),
                  eq(chatActions.kind, "slack_progress_cleanup"),
                  eq(chatActions.status, currentAction.status),
                ),
              )
              .returning();
            if (!claimed) return null;
            await credentialLease.assertOwned(tx);
            return {
              outcome: "claimed" as const,
              action: claimed,
              endpoint: currentEndpoint,
              target,
            };
          });

          if (!claim) return "pending";
          if (claim.outcome === "retained") return "processed";
          ownsClaim = true;

          const assertCurrent = () =>
            db.transaction(async (tx) => {
              await credentialLease.assertOwned(tx);
              const currentEndpoint = await runtimeCallbackEndpoint(
                tx,
                claim.endpoint.id,
                {
                  generation: payload.runtimeGeneration,
                  credentialFingerprint: payload.credentialFingerprint,
                },
                ["verifying", "active"],
              );
              const [owned] = await tx
                .select()
                .from(chatActions)
                .where(
                  and(
                    eq(chatActions.id, claim.action.id),
                    eq(chatActions.kind, "slack_progress_cleanup"),
                    eq(chatActions.status, "processing"),
                    sql`(${chatActions.result}->>'attempts')::int = ${attempt}`,
                  ),
                )
                .for("update");
              if (!currentEndpoint || !owned) return false;
              const currentTarget = await findDeletableCleanupTarget(
                tx,
                owned,
                currentEndpoint,
                payload,
              );
              return Boolean(
                currentTarget &&
                  currentTarget.channelId === claim.target.channelId &&
                  currentTarget.isTopLevelTarget ===
                    claim.target.isTopLevelTarget,
              );
            });

          const adapter = (
            await runtimeFor(claim.endpoint)
          ).getProviderAdapter();
          const outcome = await executeSlackProgressCleanup({
            adapter,
            target: claim.target,
            targetMessageId: payload.targetMessageId,
            assertCurrent,
            onBeforeDelete: () => {
              deleteAttempted = true;
            },
          });

          await db.transaction((tx) =>
            settleProcessingCleanup(tx, claim.action.id, attempt, outcome),
          );
          return "processed";
        },
      );
    } catch (error) {
      if (!ownsClaim) throw error;
      const disposition = classifyChatPublicationError(error, attempt);
      await db.transaction(async (tx) => {
        if (
          deleteAttempted &&
          disposition.kind === "retry" &&
          disposition.providerRateLimit &&
          attempt < MAX_CLEANUP_ATTEMPTS
        ) {
          await notifyChatActionWork(tx, "slack_progress_cleanup");
          await tx
            .update(chatActions)
            .set({
              status: "failed",
              result: {
                code: "slack_progress_cleanup_retry",
                attempts: attempt,
                retryable: true,
                retryAt: new Date(
                  Date.now() + disposition.retryAfterMs,
                ).toISOString(),
              },
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(chatActions.id, action.id),
                eq(chatActions.kind, "slack_progress_cleanup"),
                eq(chatActions.status, "processing"),
                sql`(${chatActions.result}->>'attempts')::int = ${attempt}`,
              ),
            );
          return;
        }
        const outcome: SlackProgressCleanupOutcome =
          !deleteAttempted ||
          (disposition.kind === "retry" && disposition.providerRateLimit)
            ? "retained"
            : "unconfirmed";
        await settleProcessingCleanup(tx, action.id, attempt, outcome);
      });
      return "processed";
    }
  }

  async function processPendingSlackProgressCleanups(
    limit = 25,
  ): Promise<number> {
    const now = new Date();
    const staleBefore = new Date(now.getTime() - PROVIDER_EFFECT_STALE_MS);
    const actions = await db
      .select()
      .from(chatActions)
      .where(dueChatAction("slack_progress_cleanup", now.getTime()))
      .orderBy(asc(chatActions.createdAt))
      .limit(limit);

    for (const action of actions) {
      if (action.status === "processing" && action.updatedAt <= staleBefore) {
        await settleStaleCleanup(action, staleBefore);
        continue;
      }
      try {
        await processSlackProgressCleanup(action.id);
      } catch (error) {
        logger.warn(
          {
            endpointId: action.endpointId,
            actionId: action.id,
            error: redactError(error),
          },
          "Slack progress cleanup reconciliation failed",
        );
      }
    }
    return actions.length;
  }

  return {
    processSlackProgressCleanup,
    processPendingSlackProgressCleanups,
  };
}
