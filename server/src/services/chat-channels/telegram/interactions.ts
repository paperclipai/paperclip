import { createHash } from "node:crypto";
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
import { telegramIgnoresInboundMessage } from "./messages.js";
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

const TELEGRAM_CARD_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const TELEGRAM_CALLBACK_DEDUPE_TTL_MS = 24 * 60 * 60 * 1_000;
const TELEGRAM_CARD_STATE_CAS_ATTEMPTS = 16;
const TELEGRAM_CUSTOM_PROMPT_MAX_CHARS = 500;

function callbackDedupeKey(callbackId: string): string {
  const digest = createHash("sha256")
    .update(`telegram-callback-control:${callbackId}`)
    .digest("hex");
  return `telegram-cb:${digest}`;
}

function telegramCallbackQueryId(
  event: ChatSdkCallbackEvent<ActionEvent>,
): string | null {
  const raw = event.event.raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const id = (raw as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  return null;
}

function clampTelegramPromptExcerpt(prompt: string): string {
  const points = Array.from(prompt.trim());
  if (points.length <= TELEGRAM_CUSTOM_PROMPT_MAX_CHARS) {
    return points.join("");
  }
  return `${points.slice(0, TELEGRAM_CUSTOM_PROMPT_MAX_CHARS - 1).join("").trimEnd()}…`;
}

function cardStateStorageKey(publicationId: string): string {
  const digest = createHash("sha256")
    .update(telegramCardStateKey(publicationId))
    .digest("hex");
  return `telegram-card:${digest}`;
}

function decodeCardState(raw: unknown): TelegramCardState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as { page?: unknown; selectedActionIds?: unknown };
  return {
    page:
      typeof record.page === "number" &&
      Number.isSafeInteger(record.page) &&
      record.page >= 0
        ? record.page
        : 0,
    ...(Array.isArray(record.selectedActionIds) &&
    record.selectedActionIds.every((item) => typeof item === "string")
      ? { selectedActionIds: record.selectedActionIds as string[] }
      : {}),
  };
}

function isTelegramMessageNotModifiedError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return text.toLowerCase().includes("message is not modified");
}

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

  async function loadCardState(
    companyId: string,
    endpointId: string,
    publicationId: string,
  ): Promise<{ state: TelegramCardState | null; version: number | null }> {
    const record = await persistence.read(
      { companyId, endpointId },
      cardStateStorageKey(publicationId),
    );
    if (!record) return { state: null, version: null };
    if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) {
      return { state: null, version: record.version };
    }
    return { state: decodeCardState(record.value), version: record.version };
  }

  /**
   * Atomically updates shared Telegram card state using optimistic CAS so
   * rapid overlapping button taps never overwrite each other's toggles.
   */
  async function updateCardStateCas(
    companyId: string,
    endpointId: string,
    publicationId: string,
    updater: (current: TelegramCardState | null) => TelegramCardState,
  ): Promise<{
    previousState: TelegramCardState | null;
    nextState: TelegramCardState;
    writtenVersion: number;
  }> {
    const key = cardStateStorageKey(publicationId);
    for (let attempt = 0; attempt < TELEGRAM_CARD_STATE_CAS_ATTEMPTS; attempt += 1) {
      const { state: current, version } = await loadCardState(
        companyId,
        endpointId,
        publicationId,
      );
      const nextState = updater(current);
      const written = await persistence.compareAndSet({
        companyId,
        endpointId,
        key,
        expectedVersion: version,
        value: nextState,
        expiresAt: new Date(Date.now() + TELEGRAM_CARD_STATE_TTL_MS),
      });
      if (written) {
        return {
          previousState: current,
          nextState,
          writtenVersion: (version ?? 0) + 1,
        };
      }
    }
    throw new Error("Could not update Telegram card state after concurrent clicks");
  }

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

    // Deduplicate webhook retries / polling replays of the same Telegram
    // callback_query.id so retries never double-toggle options, skip pages, or
    // post duplicate "Other…" prompts.
    const callbackId = telegramCallbackQueryId(event);
    if (callbackId) {
      const claimed = await persistence.compareAndSet({
        companyId: record.endpoint.companyId,
        endpointId: record.endpoint.id,
        key: callbackDedupeKey(callbackId),
        expectedVersion: null,
        value: { control, publicationId: publication.id },
        expiresAt: new Date(Date.now() + TELEGRAM_CALLBACK_DEDUPE_TTL_MS),
      });
      if (!claimed) return;
    }

    if (control === "toggle" || control === "page_prev" || control === "page_next") {
      if (!selection) return deny(safelyKnown);
      const pageSize =
        selection.options.length > TELEGRAM_UNPAGINATED_MAX_OPTIONS
          ? TELEGRAM_INLINE_PAGE_SIZE
          : selection.options.length;
      const pageCount = Math.max(
        1,
        Math.ceil(selection.options.length / pageSize),
      );

      let casResult: {
        previousState: TelegramCardState | null;
        nextState: TelegramCardState;
        writtenVersion: number;
      };
      try {
        casResult = await updateCardStateCas(
          record.endpoint.companyId,
          record.endpoint.id,
          publication.id,
          (saved) => {
            const current: TelegramCardState = saved ?? {
              page: 0,
              selectedActionIds: selection.multiple
                ? defaultSelectionTokens(selection)
                : undefined,
            };
            const nextState: TelegramCardState = {
              page: current.page,
              ...(current.selectedActionIds
                ? { selectedActionIds: [...current.selectedActionIds] }
                : {}),
            };
            if (control === "page_prev") {
              nextState.page = Math.max(0, current.page - 1);
            } else if (control === "page_next") {
              nextState.page = Math.min(pageCount - 1, current.page + 1);
            } else if (control === "toggle") {
              const optionToken =
                typeof tokenPayload.optionToken === "string"
                  ? tokenPayload.optionToken
                  : event.event.actionId;
              const selected = new Set(
                nextState.selectedActionIds ?? defaultSelectionTokens(selection),
              );
              if (selected.has(optionToken)) selected.delete(optionToken);
              else selected.add(optionToken);
              nextState.selectedActionIds = [...selected];
            }
            return nextState;
          },
        );
      } catch {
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
        const runtimeThread = endpointRuntime.thread(conversation.externalThreadId);
        try {
          await runtimeThread.adapter.editMessage(
            runtimeThread.id,
            event.event.messageId,
            {
              card: updatedCard,
              fallbackText: payload.text,
            },
          );
          // If a concurrent tap advanced the CAS state while our editMessage
          // was in flight, re-render the latest state once so an out-of-order
          // Telegram edit never leaves visible checkboxes out of sync with DB.
          const latest = await loadCardState(
            record.endpoint.companyId,
            record.endpoint.id,
            publication.id,
          );
          if (
            latest.state &&
            latest.version !== null &&
            latest.version > casResult.writtenVersion
          ) {
            const latestCard = telegramPublicationCard(payload, latest.state);
            if (latestCard) {
              await runtimeThread.adapter
                .editMessage(runtimeThread.id, event.event.messageId, {
                  card: latestCard,
                  fallbackText: payload.text,
                })
                .catch((refreshError) => {
                  if (!isTelegramMessageNotModifiedError(refreshError)) {
                    return undefined;
                  }
                });
            }
          }
        } catch (error) {
          if (!isTelegramMessageNotModifiedError(error)) {
            // Roll back our version if nobody else updated the card since, so
            // Submit never applies hidden choices that failed to render.
            const key = cardStateStorageKey(publication.id);
            if (casResult.previousState) {
              await persistence
                .compareAndSet({
                  companyId: record.endpoint.companyId,
                  endpointId: record.endpoint.id,
                  key,
                  expectedVersion: casResult.writtenVersion,
                  value: casResult.previousState,
                  expiresAt: new Date(Date.now() + TELEGRAM_CARD_STATE_TTL_MS),
                })
                .catch(() => undefined);
            } else {
              await persistence
                .deleteIfVersion({
                  companyId: record.endpoint.companyId,
                  endpointId: record.endpoint.id,
                  key,
                  expectedVersion: casResult.writtenVersion,
                })
                .catch(() => undefined);
            }
            await sendTelegramCallbackAlert(
              record.endpoint,
              event,
              "Could not update the card in Telegram. Please try again.",
            );
          }
        }
      }
      return;
    }

    if (control === "custom_answer") {
      if (interaction.kind !== "ask_user_questions") return deny(safelyKnown);
      const question = interaction.payload.questions[0];
      if (!question || !question.allowOther) return deny(safelyKnown);

      const promptText = `Reply directly to this message with your custom answer for:\n\n${clampTelegramPromptExcerpt(question.prompt)}`;
      const thread =
        event.event.thread ??
        (await runtimeFor(record.endpoint)).thread(
          conversation.externalThreadId,
        );
      const sent = await thread.post(promptText).catch(() => null);
      if (!sent) {
        await sendTelegramCallbackAlert(
          record.endpoint,
          event,
          "Could not open the custom answer prompt in Telegram. Please try again.",
        );
        return;
      }

      try {
        await db.transaction(async (tx) => {
          await requireCurrentExternalActionAuthorization(tx, {
            conversationId: conversation.id,
            endpointId: record.endpoint.id,
            expectedUserId: principal.userId,
            principalId: principal.principal.id,
            runtimeContext,
          });
          const [currentInteraction] = await tx
            .select({ status: issueThreadInteractions.status })
            .from(issueThreadInteractions)
            .where(
              and(
                eq(issueThreadInteractions.companyId, record.endpoint.companyId),
                eq(issueThreadInteractions.id, interaction.id),
              ),
            )
            .for("update");
          if (currentInteraction?.status !== "pending") return;

          const existing = await tx
            .select()
            .from(chatActions)
            .where(
              and(
                eq(chatActions.companyId, record.endpoint.companyId),
                eq(chatActions.endpointId, record.endpoint.id),
                eq(chatActions.conversationId, conversation.id),
                eq(chatActions.kind, "telegram_reply_question"),
                eq(chatActions.status, "issued"),
                sql`${chatActions.payload}->>'interactionId' = ${interaction.id}`,
              ),
            )
            .for("update")
            .then((rows) => rows[0] ?? null);

          if (existing) {
            const prevIds = Array.isArray(existing.payload.promptMessageIds)
              ? (existing.payload.promptMessageIds as string[])
              : [];
            await tx
              .update(chatActions)
              .set({
                payload: {
                  ...existing.payload,
                  promptMessageIds: [...new Set([...prevIds, sent.id])],
                },
                updatedAt: new Date(),
              })
              .where(eq(chatActions.id, existing.id));
          } else {
            await tx
              .insert(chatActions)
              .values({
                companyId: record.endpoint.companyId,
                endpointId: record.endpoint.id,
                conversationId: conversation.id,
                kind: "telegram_reply_question",
                providerActionId: `telegram_reply:${publication.id}`,
                payload: {
                  version: 1,
                  publicationId: publication.id,
                  interactionId: interaction.id,
                  questionId: question.id,
                  mode: "other",
                  promptMessageIds: [sent.id],
                  expiresAt: tokenPayload.expiresAt,
                },
                status: "issued",
              })
              .onConflictDoNothing();
          }
          await tx
            .insert(chatActions)
            .values({
              companyId: record.endpoint.companyId,
              endpointId: record.endpoint.id,
              conversationId: conversation.id,
              kind: "telegram_reply_prompt",
              providerActionId: `telegram_reply_prompt:${sent.id}`,
              payload: {
                version: 1,
                publicationId: publication.id,
                interactionId: interaction.id,
                expiresAt: tokenPayload.expiresAt,
              },
              status: "issued",
            })
            .onConflictDoNothing();
        });
      } catch (error) {
        if (isExternalActionAuthorizationChange(error)) return;
        throw error;
      }
      return;
    }

    return deny(safelyKnown);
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
    if (
      event.message.author.isMe ||
      event.message.author.isBot === true ||
      event.message.author.isBot === "unknown" ||
      event.message.author.isSystem
    ) {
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
