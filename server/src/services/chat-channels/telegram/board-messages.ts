import { dueChatAction } from "../../chat-action-work.js";
import {
  notifyChatPublicationWork,
  notifyChatActionWork,
} from "../../chat-work-notifications.js";
import { withSlackBoardLease } from "../../slack-board-lease.js";
import { slackBoardReplyBindings } from "../../slack-board-messages.js";
import { authorizeTelegramBoardPublication } from "./board-authority.js";
import { assertSlackBoardWorkAllowed } from "../../slack-board-resume.js";
import {
  createDurableChatWakeupRequest,
  type DeferredChatWakeDecline,
} from "../../durable-chat-wakeup.js";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agentWakeupRequests,
  chatActions,
  chatConversations,
  chatEndpoints,
  chatPublications,
  issues,
} from "@paperclipai/db";
import { HttpError, forbidden } from "../../../errors.js";
import { logger } from "../../../middleware/logger.js";
import { logActivity } from "../../activity-log.js";
import { issueService } from "../../issues.js";
import type { EndpointRecord } from "../runtime-types.js";
import { chatConversationColumnsWithoutGuidance } from "../conversation-columns.js";
import type { IssueAssignmentWakeupDeps } from "../../issue-assignment-wakeup.js";

type TelegramBoardMessageOptions = {
  endpointRecord: (endpointId: string) => Promise<EndpointRecord | null>;
  fetchImpl: typeof globalThis.fetch;
  readonly heartbeat: IssueAssignmentWakeupDeps;
};

export function createTelegramBoardMessages(
  db: Db,
  options: TelegramBoardMessageOptions,
) {
  const { endpointRecord, fetchImpl } = options;

  async function processPendingTelegramBoardMessages(limit = 25) {
    const pending = await db
      .select({
        id: chatActions.id,
        companyId: chatActions.companyId,
        endpointId: chatActions.endpointId,
      })
      .from(chatActions)
      .innerJoin(
        chatEndpoints,
        and(
          eq(chatEndpoints.id, chatActions.endpointId),
          eq(chatEndpoints.companyId, chatActions.companyId),
        ),
      )
      .where(dueChatAction("telegram_board_message"))
      .orderBy(asc(chatActions.createdAt))
      .limit(limit);

    for (const candidate of pending) {
      await withSlackBoardLease(
        db,
        { ...candidate, actionId: candidate.id },
        fetchImpl,
        async (lease) => {
          const [action] = await db
            .select()
            .from(chatActions)
            .where(
              and(
                eq(chatActions.id, candidate.id),
                eq(chatActions.status, "received"),
              ),
            );
          if (!action) return;
          const issueId = String(action.payload.issueId);
          const userId = String(action.payload.userId);
          const agentId = String(action.payload.agentId);
          const commentId = String(action.payload.commentId);

          async function cancelWork(message: string) {
            await lease.commit(async (tx) => {
              await notifyChatActionWork(tx, "telegram_board_message");
              await tx
                .update(chatActions)
                .set({
                  status: "cancelled",
                  result: {
                    code: "telegram_board_work_not_authorized",
                    message,
                  },
                  updatedAt: new Date(),
                })
                .where(eq(chatActions.id, action.id));
              await notifyChatPublicationWork(tx);
              await tx
                .update(chatPublications)
                .set({
                  state: "cancelled",
                  redactedError: message,
                  nextAttemptAt: null,
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(chatPublications.companyId, action.companyId),
                    eq(chatPublications.endpointId, action.endpointId),
                    eq(chatPublications.conversationId, action.conversationId!),
                    eq(chatPublications.commentId, commentId),
                    inArray(chatPublications.state, ["pending", "retry"]),
                  ),
                );
            });
          }

          const currentEndpoint = await endpointRecord(action.endpointId);
          if (
            currentEndpoint &&
            ["paused", "attention"].includes(currentEndpoint.endpoint.status)
          ) {
            return;
          }
          const bindings = await slackBoardReplyBindings(db, {
            companyId: action.companyId,
            issueId,
            userId,
            agentId,
            commentIds: [commentId],
          });
          if (
            !bindings.some(
              (binding) =>
                binding.endpointId === action.endpointId &&
                binding.conversationId === action.conversationId,
            )
          ) {
            await cancelWork(
              "The Telegram message author no longer has access to this conversation",
            );
            return;
          }

          try {
            const [[publication], [conversation]] = await Promise.all([
              db
                .select()
                .from(chatPublications)
                .where(
                  and(
                    eq(chatPublications.companyId, action.companyId),
                    eq(chatPublications.endpointId, action.endpointId),
                    eq(chatPublications.commentId, commentId),
                  ),
                )
                .limit(1),
              db
                .select(chatConversationColumnsWithoutGuidance)
                .from(chatConversations)
                .where(
                  and(
                    eq(chatConversations.companyId, action.companyId),
                    eq(chatConversations.id, action.conversationId!),
                  ),
                ),
            ]);
            if (!publication || !conversation || !currentEndpoint) {
              throw forbidden(
                "The Telegram message author no longer has access to this conversation",
              );
            }

            // Persist the resume and its marker together before waking. Lock
            // chat_endpoints -> issues FOR UPDATE -> chat_endpoint_resources ->
            // chat-identity advisory lock -> chat_identity_links ->
            // company_memberships (#23924) so concurrent inbound Telegram wakes
            // cannot deadlock on issues <-> chat_endpoint_resources.
            const issue = await lease.commit(async (tx) => {
              const [lockedEndpoint] = await tx
                .select()
                .from(chatEndpoints)
                .where(
                  and(
                    eq(chatEndpoints.id, currentEndpoint.endpoint.id),
                    eq(chatEndpoints.companyId, currentEndpoint.endpoint.companyId),
                  ),
                )
                .for("share")
                .limit(1);
              if (!lockedEndpoint) {
                throw forbidden(
                  "The Telegram message author no longer has access to this conversation",
                );
              }
              const [current] = await tx
                .select()
                .from(issues)
                .where(
                  and(
                    eq(issues.id, issueId),
                    eq(issues.companyId, action.companyId),
                    eq(issues.assigneeAgentId, agentId),
                  ),
                )
                .for("update");
              if (!current) {
                throw forbidden(
                  "The task is no longer assigned to the Telegram agent",
                );
              }
              if (
                !(await authorizeTelegramBoardPublication(
                  tx,
                  lockedEndpoint,
                  conversation,
                  publication,
                  { endpointAlreadyLocked: true },
                ))
              ) {
                throw forbidden(
                  "The Telegram message author no longer has access to this conversation",
                );
              }
              await assertSlackBoardWorkAllowed(
                tx as unknown as Db,
                current,
                "Telegram",
              );
              if (action.result?.resumeApplied !== true) {
                if (["done", "blocked"].includes(current.status)) {
                  await issueService(tx as unknown as Db).update(
                    current.id,
                    { status: "todo", actorUserId: userId },
                    tx,
                  );
                  await logActivity(tx as unknown as Db, {
                    companyId: current.companyId,
                    actorType: "user",
                    actorId: userId,
                    action: "issue.updated",
                    entityType: "issue",
                    entityId: current.id,
                    details: {
                      status: "todo",
                      source: "telegram_board_message",
                    },
                  });
                }
                await notifyChatActionWork(tx, "telegram_board_message");
                await tx
                  .update(chatActions)
                  .set({
                    result: { resumeApplied: true },
                    updatedAt: new Date(),
                  })
                  .where(eq(chatActions.id, action.id));
              }
              return current;
            });

            await lease.commit(async () => {});
            const durableChatRequest = createDurableChatWakeupRequest({
              id: action.id,
              companyId: action.companyId,
              agentId,
              issueId,
              commentId,
              requestedByActorType: "user",
              requestedByActorId: userId,
              requestedAt: action.createdAt,
              authorize: async (tx) => {
                if (
                  !(await authorizeTelegramBoardPublication(
                    tx,
                    currentEndpoint.endpoint,
                    conversation,
                    publication,
                  ))
                ) {
                  throw forbidden(
                    "The Telegram message author no longer has access to this conversation",
                  );
                }
              },
            });
            await options.heartbeat.wakeup(agentId, {
              source: "automation",
              triggerDetail: "system",
              reason: "issue_commented",
              idempotencyKey: durableChatRequest.idempotencyKey,
              durableChatRequest,
              allowRunCoalescing: false,
              requestedByActorType: "user",
              requestedByActorId: userId,
              payload: {
                issueId,
                commentId,
                resumeIntent: true,
                followUpRequested: true,
              },
              contextSnapshot: {
                issueId,
                taskId: issueId,
                taskKey: issue.identifier ?? issueId,
                wakeCommentId: commentId,
                source: "issue.comment",
                resumeIntent: true,
                followUpRequested: true,
              },
            });
            await lease.commit(async (tx) => {
              await notifyChatPublicationWork(tx);
              await notifyChatActionWork(tx, "telegram_board_message");
              await tx
                .update(chatActions)
                .set({ status: "processed", updatedAt: new Date() })
                .where(eq(chatActions.id, action.id));
            });
          } catch (error) {
            if (
              error instanceof HttpError &&
              [400, 403, 404, 409].includes(error.status)
            ) {
              await cancelWork(error.message);
              return;
            }
            logger.warn(
              {
                actionId: action.id,
                error: error instanceof Error ? error.message : "Wakeup failed",
              },
              "Telegram Board message wakeup will retry",
            );
          }
        },
      );
    }
  }

  async function resumeDeferredTelegramBoardWake(
    scope: {
      companyId: string;
      agentId: string;
      issueId: string;
      requestId: string;
      recoverySweep?: boolean;
    },
    saved: typeof chatActions.$inferSelect,
  ): Promise<DeferredChatWakeDecline | void> {
    const [receipt] = await db
      .select()
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.id, scope.requestId),
          eq(agentWakeupRequests.companyId, scope.companyId),
          eq(agentWakeupRequests.agentId, scope.agentId),
          eq(agentWakeupRequests.status, "deferred_issue_execution"),
        ),
      );
    if (!receipt || receipt.runId) return;
    const sweep = scope.recoverySweep === true;
    if (saved.status === "received") {
      return sweep ? { retry: "source_pending" } : undefined;
    }
    if (
      saved.status !== "processed" ||
      saved.payload.agentId !== scope.agentId ||
      saved.payload.issueId !== scope.issueId
    ) {
      return sweep ? { settle: "source_missing" } : undefined;
    }
    const issueId = String(saved.payload.issueId);
    const userId = String(saved.payload.userId);
    const agentId = String(saved.payload.agentId);
    const commentId = String(saved.payload.commentId);

    const [currentEndpoint, [publication], [conversation], [issue]] =
      await Promise.all([
        endpointRecord(saved.endpointId),
        db
          .select()
          .from(chatPublications)
          .where(
            and(
              eq(chatPublications.companyId, saved.companyId),
              eq(chatPublications.endpointId, saved.endpointId),
              eq(chatPublications.commentId, commentId),
            ),
          )
          .limit(1),
        saved.conversationId
          ? db
              .select(chatConversationColumnsWithoutGuidance)
              .from(chatConversations)
              .where(
                and(
                  eq(chatConversations.companyId, saved.companyId),
                  eq(chatConversations.id, saved.conversationId),
                ),
              )
          : Promise.resolve([]),
        db
          .select({ id: issues.id, identifier: issues.identifier })
          .from(issues)
          .where(and(eq(issues.id, issueId), eq(issues.companyId, saved.companyId))),
      ]);
    if (!currentEndpoint || !publication || !conversation || !issue) {
      return sweep ? { settle: "source_missing" } : undefined;
    }

    const durableChatRequest = createDurableChatWakeupRequest({
      id: saved.id,
      companyId: saved.companyId,
      agentId,
      issueId,
      commentId,
      requestedByActorType: "user",
      requestedByActorId: userId,
      requestedAt: saved.createdAt,
      resumeDeferred: true,
      authorize: async (tx) => {
        const [lockedEndpoint] = await tx
          .select()
          .from(chatEndpoints)
          .where(
            and(
              eq(chatEndpoints.id, currentEndpoint.endpoint.id),
              eq(chatEndpoints.companyId, currentEndpoint.endpoint.companyId),
            ),
          )
          .for("share")
          .limit(1);
        if (!lockedEndpoint) {
          throw forbidden(
            "The Telegram message author no longer has access to this conversation",
          );
        }
        const [current] = await tx
          .select()
          .from(issues)
          .where(
            and(
              eq(issues.id, issueId),
              eq(issues.companyId, saved.companyId),
              eq(issues.assigneeAgentId, agentId),
            ),
          )
          .for("update");
        if (!current) {
          throw forbidden(
            "The task is no longer assigned to the Telegram agent",
          );
        }
        if (
          !(await authorizeTelegramBoardPublication(
            tx,
            lockedEndpoint,
            conversation,
            publication,
            { endpointAlreadyLocked: true },
          ))
        ) {
          throw forbidden(
            "The Telegram message author no longer has access to this conversation",
          );
        }
        await assertSlackBoardWorkAllowed(tx as unknown as Db, current, "Telegram");
      },
    });

    try {
      await options.heartbeat.wakeup(agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_commented",
        idempotencyKey: durableChatRequest.idempotencyKey,
        durableChatRequest,
        allowRunCoalescing: false,
        requestedByActorType: "user",
        requestedByActorId: userId,
        payload: {
          issueId,
          commentId,
          resumeIntent: true,
          followUpRequested: true,
        },
        contextSnapshot: {
          issueId,
          taskId: issueId,
          taskKey: issue.identifier ?? issueId,
          wakeCommentId: commentId,
          source: "issue.comment",
          resumeIntent: true,
          followUpRequested: true,
        },
      });
    } catch (error) {
      if (
        error instanceof HttpError &&
        [400, 403, 404, 409].includes(error.status)
      ) {
        return sweep ? { settle: "source_unauthorized" } : undefined;
      }
      throw error;
    }
  }

  return { processPendingTelegramBoardMessages, resumeDeferredTelegramBoardWake };
}
