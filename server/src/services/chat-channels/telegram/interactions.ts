import { and, desc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { ActionEvent, Author } from "chat";
import type { Db } from "@paperclipai/db";
import {
  chatActions,
  chatConversations,
  chatEndpointResources,
  chatExternalPrincipals,
  chatMessageLinks,
  chatPublications,
  issues,
  issueThreadInteractions,
} from "@paperclipai/db";
import type {
  IssueThreadInteraction,
  SafeChatPublicationPayload,
} from "@paperclipai/shared";
import type { ChatSdkCallbackEvent, ChatSdkMessageCallbackEvent } from "../../chat-sdk-runtime.js";
import type { ChatSdkStatePersistence } from "../../chat-sdk-state.js";
import { projectSafeChatPublication } from "../../chat-publication-projection.js";
import { notifyChatPublicationWork } from "../../chat-work-notifications.js";
import { issueThreadInteractionService } from "../../issue-thread-interactions.js";
import { questionResponseDeliveryService } from "../../question-response-delivery.js";
import { logActivity } from "../../activity-log.js";
import type { ChatEndpointRuntime } from "../../voice/voice-runtime.js";
import type { createProviderEffects, ProviderEffectTarget } from "../provider-effects.js";
import type { DbTransaction, EndpointRecord, EndpointRow, LifecycleRuntimeFence, RuntimeContext } from "../runtime-types.js";
import { isIgnorableAuthor } from "../inbound/surfaces.js";
import {
  createTelegramCallbackDedupe,
  telegramCallbackQueryId,
} from "./callback-dedupe.js";
import {
  createTelegramCardState,
  type TelegramCardCallbackUpdate,
} from "./card-state.js";
import { telegramIgnoresInboundMessage } from "./messages.js";
import { handleTelegramCustomAnswerPrompt } from "./reply-prompt.js";
import {
  defaultSelectionTokens,
  TELEGRAM_INLINE_PAGE_SIZE,
  TELEGRAM_UNPAGINATED_MAX_OPTIONS,
  telegramCardStateKey,
  telegramPublicationCard,
  telegramReplyToMessageId,
  validateTelegramQuestionTextAnswer,
  type TelegramCardState,
} from "./interaction-cards.js";

export {
  buildTelegramInteractionActionRows,
  defaultSelectionTokens,
  nativeTelegramTextQuestion,
  TELEGRAM_INLINE_PAGE_SIZE,
  TELEGRAM_UNPAGINATED_MAX_OPTIONS,
  telegramCardStateKey,
  telegramPublicationCard,
  telegramReplyToMessageId,
  telegramTextQuestionInstructions,
  validateTelegramQuestionTextAnswer,
  type TelegramCardState,
} from "./interaction-cards.js";

type TelegramInteractionsOptions = {
  persistence: ChatSdkStatePersistence;
  runtimeFor: (endpoint: EndpointRow) => Promise<ChatEndpointRuntime>;
  ensurePrincipal: (
    endpoint: EndpointRow,
    author: Author,
    raw?: unknown,
  ) => Promise<{
    principal: typeof chatExternalPrincipals.$inferSelect;
    userId: string | null;
    linkedDenied: boolean;
  }>;
  nonDirectDestinationAllowed: (
    endpoint: EndpointRow,
    resource: typeof chatEndpointResources.$inferSelect | null | undefined,
  ) => boolean;
  requireCurrentExternalActionAuthorization: (
    tx: DbTransaction,
    input: {
      conversationId: string;
      endpointId: string;
      expectedUserId: string;
      principalId: string;
      runtimeContext: LifecycleRuntimeFence;
    },
  ) => Promise<void>;
  isExternalActionAuthorizationChange: (error: unknown) => boolean;
  stageProviderEffect: ReturnType<typeof createProviderEffects>["stageProviderEffect"];
  scheduleProviderEffect: (actionId: string, liveTarget?: ProviderEffectTarget) => void;
  questionResponses: Pick<ReturnType<typeof questionResponseDeliveryService>, "deliver">;
  scheduleMessageProcessing: (task: () => Promise<void>) => void;
  processPendingPublications: () => Promise<unknown>;
};

export function createTelegramInteractions(
  db: Db,
  options: TelegramInteractionsOptions,
) {
  const {
    persistence,
    runtimeFor,
    ensurePrincipal,
    nonDirectDestinationAllowed,
    requireCurrentExternalActionAuthorization,
    isExternalActionAuthorizationChange,
    stageProviderEffect,
    scheduleProviderEffect,
    questionResponses,
    scheduleMessageProcessing,
    processPendingPublications,
  } = options;

  const { claimCallback } = createTelegramCallbackDedupe(persistence);
  const {
    loadCardState,
    applyCardCallbackCas,
    rollbackCardCallback,
    syncCardMessage,
  } = createTelegramCardState(persistence);

  async function resolveTelegramSelectionValues(input: {
    companyId: string;
    endpointId: string;
    publication: typeof chatPublications.$inferSelect;
    principalId: string;
  }): Promise<string[]> {
    const payload = input.publication.payload as SafeChatPublicationPayload;
    const selection = payload.card?.selection;
    if (!selection) return [];
    const { state: saved } = await loadCardState(
      input.companyId,
      input.endpointId,
      input.publication.id,
    );
    return saved?.selectedActionIds ?? defaultSelectionTokens(selection);
  }

  async function sendTelegramCallbackAlert(
    endpoint: EndpointRow,
    event: ChatSdkCallbackEvent<ActionEvent>,
    text: string,
  ): Promise<void> {
    // Only called after the requester and destination have already been
    // authorized. Post a concise notice directly to the thread because
    // sendTelegramCallbackNotice is reserved exclusively for unauthorized
    // denials with fixed copy.
    const thread =
      event.event.thread ??
      (await runtimeFor(endpoint)).thread(event.event.threadId);
    await thread.post(text).catch(() => undefined);
  }

  async function handleTelegramCardControl(input: {
    record: EndpointRecord;
    event: ChatSdkCallbackEvent<ActionEvent>;
    runtimeContext: RuntimeContext;
    actionBinding: typeof chatActions.$inferSelect;
    conversation: typeof chatConversations.$inferSelect;
    principal: {
      principal: typeof chatExternalPrincipals.$inferSelect;
      userId: string;
    };
    publication: typeof chatPublications.$inferSelect;
    interaction: IssueThreadInteraction;
    deny: (known?: { conversationId?: string | null; principalId?: string | null }) => Promise<void>;
    safelyKnown: { conversationId: string; principalId: string };
  }): Promise<void> {
    const {
      record,
      event,
      runtimeContext,
      actionBinding,
      conversation,
      principal,
      publication,
      interaction,
      deny,
      safelyKnown,
    } = input;

    if (actionBinding.status !== "issued" || interaction.status !== "pending") {
      return deny(safelyKnown);
    }
    const tokenPayload = actionBinding.payload;
    const expiresAt =
      typeof tokenPayload.expiresAt === "string"
        ? Date.parse(tokenPayload.expiresAt)
        : Number.NaN;
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      return deny(safelyKnown);
    }

    const control = tokenPayload.control;
    const payload = publication.payload as SafeChatPublicationPayload;
    const selection = payload.card?.selection;

    // Claim a short in-flight lease on callback_query.id so webhook/polling
    // retries never double-toggle or double-post, while releasing the lease if
    // processing fails before durable state commits so Telegram retries succeed.
    const callbackClaim = await claimCallback({
      companyId: record.endpoint.companyId,
      endpointId: record.endpoint.id,
      callbackId: telegramCallbackQueryId(event),
      control,
      publicationId: publication.id,
    });
    if (!callbackClaim.claimed) return;

    try {
      if (
        control === "toggle" ||
        control === "page_prev" ||
        control === "page_next"
      ) {
        if (!selection) {
          await callbackClaim.complete();
          return deny(safelyKnown);
        }
        const pageSize =
          selection.options.length > TELEGRAM_UNPAGINATED_MAX_OPTIONS
            ? TELEGRAM_INLINE_PAGE_SIZE
            : selection.options.length;
        const pageCount = Math.max(
          1,
          Math.ceil(selection.options.length / pageSize),
        );

        const optionToken =
          typeof tokenPayload.optionToken === "string"
            ? tokenPayload.optionToken
            : event.event.actionId;
        const toggleOption = (state: TelegramCardState): TelegramCardState => {
          const selected = new Set(
            state.selectedActionIds ?? defaultSelectionTokens(selection),
          );
          if (selected.has(optionToken)) selected.delete(optionToken);
          else selected.add(optionToken);
          return { ...state, selectedActionIds: [...selected] };
        };

        let casResult: TelegramCardCallbackUpdate;
        try {
          // The callback marker is saved with the change, so a redelivered
          // callback whose dedupe lease expired during a slow Telegram edit
          // never toggles the same option a second time.
          casResult = await applyCardCallbackCas({
            companyId: record.endpoint.companyId,
            endpointId: record.endpoint.id,
            publicationId: publication.id,
            callbackId: telegramCallbackQueryId(event),
            initialState: () => ({
              page: 0,
              selectedActionIds: selection.multiple
                ? defaultSelectionTokens(selection)
                : undefined,
            }),
            apply: (current) => {
              const nextState: TelegramCardState = {
                ...current,
                ...(current.selectedActionIds
                  ? { selectedActionIds: [...current.selectedActionIds] }
                  : {}),
              };
              if (control === "page_prev") {
                nextState.page = Math.max(0, current.page - 1);
              } else if (control === "page_next") {
                nextState.page = Math.min(pageCount - 1, current.page + 1);
              } else if (control === "toggle") {
                return toggleOption(nextState);
              }
              return nextState;
            },
            // A toggle is its own inverse; page moves are not reverted.
            revert: control === "toggle" ? toggleOption : undefined,
          });
        } catch {
          await callbackClaim.release();
          await sendTelegramCallbackAlert(
            record.endpoint,
            event,
            "Too many simultaneous updates. Please tap the option again.",
          );
          return;
        }

        const updatedCard = telegramPublicationCard(payload, casResult.nextState);
        if (updatedCard) {
          const endpointRuntime = await runtimeFor(record.endpoint);
          const runtimeThread = endpointRuntime.thread(
            conversation.externalThreadId,
          );
          try {
            await syncCardMessage({
              companyId: record.endpoint.companyId,
              endpointId: record.endpoint.id,
              publicationId: publication.id,
              payload,
              runtimeThread,
              messageId: event.event.messageId,
              initialState: casResult.nextState,
              initialVersion: casResult.writtenVersion,
            });
            await callbackClaim.complete();
          } catch {
            // A fresh change, or a redelivered one that no render has shown,
            // is rolled back so Submit never applies a choice the user did
            // not see. A redelivered change that an earlier render already
            // showed is kept so Submit still applies the visible choice.
            const rolledBack = await rollbackCardCallback({
              companyId: record.endpoint.companyId,
              endpointId: record.endpoint.id,
              publicationId: publication.id,
              update: casResult,
            });
            if (rolledBack) {
              await callbackClaim.release();
            } else {
              // The change stays saved: either another tap already built on
              // top of our CAS write, or an earlier render showed it. Keep this
              // callback completed to avoid toggling twice.
              await callbackClaim.complete();
            }
            await sendTelegramCallbackAlert(
              record.endpoint,
              event,
              "Could not update the card in Telegram. Please try again.",
            );
          }
        } else {
          await callbackClaim.complete();
        }
        return;
      }

      if (control === "custom_answer") {
        const result = await handleTelegramCustomAnswerPrompt(
          db,
          {
            runtimeFor,
            requireCurrentExternalActionAuthorization,
            isExternalActionAuthorizationChange,
            sendCallbackAlert: sendTelegramCallbackAlert,
          },
          {
            record,
            event,
            runtimeContext,
            conversation,
            principal,
            publication,
            interaction,
            tokenPayload,
            deny,
            safelyKnown,
          },
        );
        if (result.committed) {
          await callbackClaim.complete();
        } else {
          await callbackClaim.release();
        }
        return;
      }

      await callbackClaim.complete();
      return deny(safelyKnown);
    } catch (error) {
      await callbackClaim.release();
      throw error;
    }
  }

  /**
   * Intercepts a Telegram reply-to-message directed at an active Q01/Q05/Q06
   * question card or its "Other…" prompt. Returns true when handled (either
   * answered or rejected with a validation error so the user can retry), and
   * false when the message is an ordinary conversation message.
   */
  async function tryHandleTelegramReplyInteraction(input: {
    endpoint: EndpointRow;
    event: ChatSdkMessageCallbackEvent;
    runtimeContext: RuntimeContext;
  }): Promise<boolean> {
    const { endpoint, event, runtimeContext } = input;
    if (endpoint.provider !== "telegram") return false;
    if (telegramIgnoresInboundMessage(event.message)) return false;
    if (isIgnorableAuthor(event.message.author)) {
      return false;
    }
    const replyToId = telegramReplyToMessageId(event.message.raw);
    if (!replyToId) return false;

    // Recognize Telegram webhook/polling retries of a reply message that
    // already resolved a question via an O(1) unique-index point lookup so
    // retries never fall through to ordinary message intake.
    const processedDedupe = await db
      .select({ id: chatActions.id })
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, endpoint.companyId),
          eq(chatActions.endpointId, endpoint.id),
          eq(
            chatActions.providerActionId,
            `telegram_reply_processed:${event.message.id}`,
          ),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (processedDedupe) return true;

    // Resolve the target publication and its bound conversation together using
    // indexed lookups so supergroup migrations (which can leave multiple
    // historical generations active on the same thread) always match the
    // conversation that owns the replied-to question card or "Other…" prompt:
    // 1) chat_message_links_provider_message_uq for replies to the question card
    // 2) chat_actions_provider_action_uq for replies to an "Other…" prompt
    const outboundMatch = await db
      .select({
        conversation: chatConversations,
        publicationId: chatMessageLinks.publicationId,
      })
      .from(chatConversations)
      .innerJoin(
        chatMessageLinks,
        and(
          eq(chatMessageLinks.companyId, chatConversations.companyId),
          eq(chatMessageLinks.endpointId, chatConversations.endpointId),
          eq(chatMessageLinks.conversationId, chatConversations.id),
          eq(chatMessageLinks.providerMessageId, replyToId),
          eq(chatMessageLinks.direction, "outbound"),
        ),
      )
      .where(
        and(
          eq(chatConversations.companyId, endpoint.companyId),
          eq(chatConversations.endpointId, endpoint.id),
          eq(chatConversations.externalThreadId, event.thread.id),
          inArray(chatConversations.state, ["active", "waiting"]),
          isNotNull(chatMessageLinks.publicationId),
        ),
      )
      .orderBy(desc(chatConversations.sessionGeneration))
      .limit(1)
      .then((rows) => rows[0] ?? null);

    let conversation = outboundMatch?.conversation ?? null;
    let targetPublicationId = outboundMatch?.publicationId ?? null;
    if (!conversation || !targetPublicationId) {
      const promptMatch = await db
        .select({
          conversation: chatConversations,
          payload: chatActions.payload,
        })
        .from(chatActions)
        .innerJoin(
          chatConversations,
          and(
            eq(chatConversations.id, chatActions.conversationId),
            eq(chatConversations.companyId, chatActions.companyId),
            eq(chatConversations.endpointId, chatActions.endpointId),
          ),
        )
        .where(
          and(
            eq(chatActions.companyId, endpoint.companyId),
            eq(chatActions.endpointId, endpoint.id),
            eq(chatActions.providerActionId, `telegram_reply_prompt:${replyToId}`),
            eq(chatActions.status, "issued"),
            eq(chatConversations.externalThreadId, event.thread.id),
            inArray(chatConversations.state, ["active", "waiting"]),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (
        promptMatch &&
        typeof promptMatch.payload.publicationId === "string"
      ) {
        conversation = promptMatch.conversation;
        targetPublicationId = promptMatch.payload.publicationId;
      }
    }
    if (!conversation || !targetPublicationId) return false;

    const matched = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, endpoint.companyId),
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.conversationId, conversation.id),
          eq(chatActions.providerActionId, `telegram_reply:${targetPublicationId}`),
          eq(chatActions.kind, "telegram_reply_question"),
          eq(chatActions.status, "issued"),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!matched) return false;

    const expiresAt =
      typeof matched.payload.expiresAt === "string"
        ? Date.parse(matched.payload.expiresAt)
        : Number.NaN;
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;

    const interactionId =
      typeof matched.payload.interactionId === "string"
        ? matched.payload.interactionId
        : null;
    const questionId =
      typeof matched.payload.questionId === "string"
        ? matched.payload.questionId
        : null;
    if (!interactionId || !questionId) return false;

    const interaction = (
      await issueThreadInteractionService(db).listForIssue(conversation.issueId)
    ).find((candidate) => candidate.id === interactionId);
    if (
      !interaction ||
      interaction.status !== "pending" ||
      interaction.kind !== "ask_user_questions"
    ) {
      return false;
    }
    const question = interaction.payload.questions.find(
      (q) => q.id === questionId,
    );
    if (!question) return false;

    const principal = await ensurePrincipal(
      endpoint,
      event.message.author,
      event.message.raw,
    );
    const resource = conversation.resourceId
      ? await db
          .select()
          .from(chatEndpointResources)
          .where(
            and(
              eq(chatEndpointResources.companyId, endpoint.companyId),
              eq(chatEndpointResources.endpointId, endpoint.id),
              eq(chatEndpointResources.id, conversation.resourceId),
            ),
          )
          .then((rows) => rows[0] ?? null)
      : null;
    const destinationAllowed = conversation.isDirectMessage
      ? endpoint.allowDirectMessages
      : nonDirectDestinationAllowed(endpoint, resource);

    const postReplyNotice = async (text: string, suffix: string) => {
      const staged = await db.transaction((tx) =>
        stageProviderEffect(tx, {
          endpoint,
          conversationId: conversation.id,
          principalId: principal.principal.id,
          providerActionId: `provider_effect:telegram_reply_notice:${event.message.id}:${suffix}`,
          payload: {
            version: 1,
            effect: "thread_message",
            authorizationMode: "safe_notice",
            threadId: event.thread.id,
            userId: event.message.author.userId,
            text,
            settleDelivery: false,
          },
          runtimeContext,
        }),
      );
      if (staged) scheduleProviderEffect(staged.id, event.thread);
    };

    if (
      !destinationAllowed ||
      principal.principal.kind !== "user" ||
      principal.principal.isBot
    ) {
      return true;
    }
    if (principal.linkedDenied || !principal.userId) {
      await postReplyNotice(
        "Link your Telegram account to Paperclip with /connect before answering this question.",
        "unauthorized",
      );
      return true;
    }

    const validation = await validateTelegramQuestionTextAnswer(
      interaction,
      question,
      event.message.text,
    );
    if (!validation.ok) {
      await postReplyNotice(
        `${validation.error} Reply directly to the question message to try again.`,
        "invalid",
      );
      return true;
    }

    const issue = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        status: issues.status,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, endpoint.companyId),
          eq(issues.id, conversation.issueId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!issue) return false;

    const answerDisplay = validation.value || "No answer provided (optional)";
    try {
      const answered = await issueThreadInteractionService(db).answerQuestions(
        issue,
        interaction.id,
        {
          answers: [
            {
              questionId: question.id,
              optionIds: [],
              otherText: validation.value,
            },
          ],
        },
        { userId: principal.userId },
        {
          beforeResolveInTransaction: async (tx: DbTransaction) => {
            await requireCurrentExternalActionAuthorization(tx, {
              conversationId: conversation.id,
              endpointId: endpoint.id,
              expectedUserId: principal.userId!,
              principalId: principal.principal.id,
              runtimeContext,
            });
          },
          afterResolveInTransaction: async (
            tx: DbTransaction,
            resolved: IssueThreadInteraction,
          ) => {
            await tx
              .update(chatActions)
              .set({
                principalId: principal.principal.id,
                status: "processed",
                payload: {
                  ...matched.payload,
                  replyMessageId: event.message.id,
                },
                result: {
                  interactionId: resolved.id,
                  interactionStatus: resolved.status,
                },
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(chatActions.id, matched.id),
                  eq(chatActions.status, "issued"),
                ),
              );
            await tx
              .insert(chatActions)
              .values({
                companyId: issue.companyId,
                endpointId: endpoint.id,
                conversationId: conversation.id,
                principalId: principal.principal.id,
                kind: "telegram_reply_question_dedupe",
                providerActionId: `telegram_reply_processed:${event.message.id}`,
                payload: {
                  version: 1,
                  interactionId: resolved.id,
                  publicationId: matched.payload.publicationId ?? null,
                  replyMessageId: event.message.id,
                },
                status: "processed",
                result: {
                  interactionId: resolved.id,
                  interactionStatus: resolved.status,
                },
              })
              .onConflictDoNothing();
            await tx
              .update(chatActions)
              .set({
                status: "expired",
                result: { code: "interaction_resolved_by_sibling_action" },
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(chatActions.companyId, issue.companyId),
                  eq(chatActions.endpointId, endpoint.id),
                  eq(chatActions.conversationId, conversation.id),
                  inArray(chatActions.kind, [
                    "question_answer",
                    "telegram_card_control",
                    "telegram_reply_question",
                    "telegram_reply_prompt",
                  ]),
                  eq(chatActions.status, "issued"),
                  ne(chatActions.id, matched.id),
                  eq(
                    sql<string>`${chatActions.payload}->>'interactionId'`,
                    resolved.id,
                  ),
                ),
              );
            await logActivity(tx as unknown as Db, {
              companyId: issue.companyId,
              actorType: "user",
              actorId: principal.userId!,
              action: "issue.thread_interaction_answered",
              entityType: "issue",
              entityId: issue.id,
              details: {
                source: "external_chat",
                endpointId: endpoint.id,
                provider: endpoint.provider,
                conversationId: conversation.id,
                publicationId: matched.payload.publicationId ?? null,
                providerMessageId: event.message.id,
                interactionId: resolved.id,
                interactionKind: resolved.kind,
                interactionStatus: resolved.status,
                resolutionActorKind: "user",
                answeredQuestionCount: 1,
              },
            });
            await notifyChatPublicationWork(tx);
            await tx
              .insert(chatPublications)
              .values({
                companyId: issue.companyId,
                endpointId: endpoint.id,
                conversationId: conversation.id,
                issueId: issue.id,
                idempotencyKey: `interaction-resolution:${resolved.id}:${endpoint.id}`,
                payload: projectSafeChatPublication({
                  classification: "external",
                  source: "issue_interaction",
                  text: `Answered: ${answerDisplay}.`,
                  interaction: {
                    id: resolved.id,
                    card: {
                      kind: "question",
                      title: question.prompt,
                      body: `Answered: ${answerDisplay}.`,
                      actions: [],
                    },
                  },
                }),
                state: "pending",
              })
              .onConflictDoNothing();
          },
        },
      );
      scheduleMessageProcessing(async () => {
        await processPendingPublications();
      });
      scheduleMessageProcessing(async () => {
        await questionResponses.deliver(answered.id);
      });
      return true;
    } catch (error) {
      if (isExternalActionAuthorizationChange(error)) {
        await postReplyNotice(
          "Your account is no longer authorized to answer this question.",
          "auth_changed",
        );
        return true;
      }
      if (
        typeof error === "object" &&
        error !== null &&
        (error as { status?: unknown }).status === 409
      ) {
        return true;
      }
      throw error;
    }
  }

  return {
    handleTelegramCardControl,
    resolveTelegramSelectionValues,
    sendTelegramCallbackAlert,
    tryHandleTelegramReplyInteraction,
  };
}
