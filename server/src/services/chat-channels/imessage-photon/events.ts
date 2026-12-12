import { photonIntakeAfter } from "./setup.js";
import { photonStateFor, PHOTON_EXTERNAL_STATE } from "./external-store.js";
import { credentialFingerprint } from "../credential-fingerprint.js";
import { stagePhotonResponseNotice } from "./response-notices.js";
import { notifyChatReceiver } from "../runtime/receiver-work-notifications.js";
import type { EndpointRow, DbTransaction, RuntimeContext, LifecycleRuntimeFence } from "../../chat-channels/runtime-types.js";


import { nativeSha256 } from "../../native-runtime/canonical.js";

import {
  PhotonAnswerValidationError,
  nativePhotonInteraction,
  photonResponseCommand,
  parsePhotonCheckboxAnswer,
  parsePhotonConnectionIntentAnswer,
  parsePhotonQuestionAnswer,
  parsePhotonSuggestTasksAnswer,
  type PhotonPromptReceipt,
  type PhotonInteractionBinding,
  type PhotonDraft,
} from "../../photon/interactions.js";
import { connectionIntentService } from "../../connection-intents.js";
import { validateNativeQuestionResponseInput } from "../../native-runtime/native-question-bridge.js";
import type { AskUserQuestionsAnswer, AskUserQuestionsInteraction, IssueThreadInteraction } from "@paperclipai/shared";
import { PhotonError, photonFailure } from "../../photon/cloud.js";
import { PhotonChatAdapter, fromPhotonReaction, photonThreadId } from "../../photon/adapter.js";

import type { LiveEvent as PhotonEvent } from "@photon-ai/advanced-imessage";

import {
  and,
  eq,
  inArray,
  isNotNull,
  sql,
} from "drizzle-orm";

import type { Db } from "@paperclipai/db";

import {
  chatActions,
  chatConversations,
  chatEndpointResources,
  chatEndpoints,
  chatExternalPrincipals,
  chatPublications,
  issues,
  toolConnections,
} from "@paperclipai/db";

import {
  HttpError,
  forbidden,
} from "../../../errors.js";

import {
  type ChatSdkCallbackEvent,
  type ChatSdkMessageCallbackEvent,
} from "../../chat-sdk-runtime.js";

import {
  logActivity,
} from "../../activity-log.js";

import { issueThreadInteractionService } from "../../issue-thread-interactions.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "../../issue-assignment-wakeup.js";
import {
  questionResponseDeliveryService,
} from "../../question-response-delivery.js";

import type {
  Author,
  ReactionEvent,
} from "chat";

import type { EndpointRecord } from "../runtime-types.js";

type PhotonEventsOptions = {
  runtimeCallbackRecord: (endpointId: string, context: RuntimeContext, statuses: EndpointRow["status"][]) => Promise<EndpointRecord | null>;
  runtimeCallbackEndpoint: (tx: DbTransaction, endpointId: string, context: LifecycleRuntimeFence, statuses: EndpointRow["status"][]) => Promise<EndpointRow | null>;
  invalidateRuntime: (endpointId: string) => Promise<boolean>;
  ownsRetiringRuntime: (endpointId: string, context: RuntimeContext) => boolean;
  ensurePrincipal: (endpoint: EndpointRow, author: Author, raw?: unknown) => Promise<{ principal: Pick<typeof chatExternalPrincipals.$inferSelect, "id" | "kind" | "isBot">; userId: string | null; linkedDenied: boolean }>;
  requireCurrentExternalActionAuthorization: (tx: DbTransaction, input: { conversationId: string; endpointId: string; expectedUserId: string; principalId: string; runtimeContext: LifecycleRuntimeFence }) => Promise<void>;
  isExternalActionAuthorizationChange: (error: unknown) => boolean;
  scheduleMessageProcessing: (task: () => Promise<void>) => void;
  processPendingPublications: () => Promise<unknown>;
  questionResponses: Pick<ReturnType<typeof questionResponseDeliveryService>, "deliver">;
  redactError: (error: unknown) => string;
  renewDiscordGatewayOwnershipForMessageAdmission: (tx: DbTransaction, endpointId: string, context: RuntimeContext) => Promise<{ kind: "owned" | "lost" }>;
  handleSdkMessage: (event: ChatSdkMessageCallbackEvent, runtimeContext?: RuntimeContext, messageOptions?: { receiptReactionSupported?: boolean; slackSlashControl?: boolean }) => Promise<void>;
  handleReaction?: (event: ChatSdkCallbackEvent<ReactionEvent>, runtimeContext: RuntimeContext) => Promise<void>;
  heartbeat?: IssueAssignmentWakeupDeps;
};

export function createPhotonEvents(db: Db, options: PhotonEventsOptions) {
  const { runtimeCallbackRecord, runtimeCallbackEndpoint, invalidateRuntime, ensurePrincipal, requireCurrentExternalActionAuthorization, isExternalActionAuthorizationChange, scheduleMessageProcessing, processPendingPublications, questionResponses, redactError, renewDiscordGatewayOwnershipForMessageAdmission, handleSdkMessage, handleReaction } = options;


  /** The durable operator ingress fence accepts only cleanup of this exact local owner.
   * This grants no admission, publication, lease or credential-removal authority. */
  async function retiredLocalFailure(expected: EndpointRow, context: RuntimeContext, localOnly: boolean) {
    if (!localOnly || expected.provider !== "imessage-photon" || !options.ownsRetiringRuntime(expected.id, context))
      return { kind: "obsolete" as const };
    return db.transaction(async tx => {
      const [endpoint] = await tx.select().from(chatEndpoints).where(and(
        eq(chatEndpoints.id, expected.id), eq(chatEndpoints.companyId, expected.companyId),
      )).for("no key update");
      if (!endpoint || endpoint.provider !== "imessage-photon" || endpoint.connectionId !== expected.connectionId
        || endpoint.publicId !== expected.publicId) return { kind: "obsolete" as const };
      const generation = Number((endpoint.setup as { runtimeGeneration?: number }).runtimeGeneration ?? 0);
      const expectedGeneration = Number((expected.setup as { runtimeGeneration?: number }).runtimeGeneration ?? 0);
      if (expectedGeneration !== context.generation || !Number.isSafeInteger(generation)
        || !(endpoint.status === "paused" && generation === context.generation
          || endpoint.status === "archived" && generation === context.generation + 1)) return { kind: "obsolete" as const };
      const [connection] = await tx.select().from(toolConnections).where(and(
        eq(toolConnections.companyId, expected.companyId), eq(toolConnections.id, expected.connectionId),
      )).for("share");
      if (!connection || connection.enabled || connection.status !== (endpoint.status === "paused" ? "disabled" : "archived")
        || credentialFingerprint(connection.credentialSecretRefs) !== context.credentialFingerprint) return { kind: "obsolete" as const };
      // A retained external handoff has its own durable cleanup owner. Missing
      // state only classifies this captured local-only allocation; it is never
      // evidence of physical closure (the receiver supplies that after joining).
      if (await photonStateFor(tx, { companyId: expected.companyId, endpointId: expected.id }).read(PHOTON_EXTERNAL_STATE) !== null
        || !options.ownsRetiringRuntime(expected.id, context)) return { kind: "obsolete" as const };
      return { kind: "retired-local" as const };
    });
  }

  async function handlePhotonFailure(
    endpointId: string,
    error: unknown,
    context: RuntimeContext,
  ) {
    if (error instanceof PhotonError && error.code === "attachment_not_ready")
      return;
    error = photonFailure(error);
    const fatal =
      error instanceof PhotonError &&
      [
        "credentials",
        "line_unavailable",
        "history_gap",
        "invalid_response",
      ].includes(error.code);
    const message =
      error instanceof PhotonError
        ? error.message
        : "Photon connection interrupted; reconnecting";
    const responsibility = await db.transaction(async (tx) => {
      const endpoint = await runtimeCallbackEndpoint(tx, endpointId, context, [
        "verifying",
        "active",
        "attention",
      ]);
      if (!endpoint) return { kind: "obsolete" as const };
      await notifyChatReceiver(tx, endpoint);
      await tx
        .update(chatEndpoints)
        .set({
          status: "attention",
          healthMessage: message,
          lastError: message,
          updatedAt: new Date(),
        })
        .where(eq(chatEndpoints.id, endpointId));
      if (fatal)
        await tx
          .update(toolConnections)
          .set({
            enabled: false,
            healthStatus: "error",
            healthMessage: message,
          })
          .where(eq(toolConnections.id, endpoint.connectionId));
      return { kind: "recorded" as const };
    });
    // Retirement is queued outside the receiver callback to avoid self-joining.
    void invalidateRuntime(endpointId).catch(() => undefined);
    return responsibility;
  }

  async function processPhotonResponse(
    endpoint: EndpointRow,
    event: PhotonEvent,
    threadId: string,
    adapter: PhotonChatAdapter,
    context: RuntimeContext,
  ): Promise<boolean> {
    const command =
      event.type === "message.received"
        ? photonResponseCommand(event.message.content.text ?? "")
        : null;
    const replyGuid =
      event.type === "message.received" ? event.message.replyTargetGuid : null;
    const prompt =
      event.type === "poll.changed"
        ? await adapter.state.read<PhotonPromptReceipt>(
            `poll-message:${event.pollMessageGuid}`,
          )
        : replyGuid
          ? ((await adapter.state.read<PhotonPromptReceipt>(
              `prompt-message:${replyGuid}`,
            )) ??
            (await adapter.state.read<PhotonPromptReceipt>(
              `poll-message:${replyGuid}`,
            )))
          : null;
    const reference = command?.reference ?? prompt?.reference;
    if (!reference) {
      if (
        !event.isFromMe &&
        (replyGuid ||
          (event.type === "poll.changed" &&
            (event.delta.type === "voted" || event.delta.type === "unvoted")))
      ) {
        // A vote can beat the local poll-binding write. Keep it behind the
        // checkpoint while a publication in this chat is in flight.
        const pending = await db
          .select({ id: chatPublications.id })
          .from(chatPublications)
          .innerJoin(
            chatConversations,
            eq(chatConversations.id, chatPublications.conversationId),
          )
          .where(
            and(
              eq(chatPublications.endpointId, endpoint.id),
              eq(chatConversations.externalThreadId, threadId),
              inArray(chatPublications.state, [
                "pending",
                "retry",
                "streaming",
                "delivery_unknown",
              ]),
              isNotNull(sql`${chatPublications.payload}->>'interactionId'`),
            ),
          )
          .limit(1);
        if (pending.length)
          throw new PhotonError(
            "attachment_not_ready",
            "Waiting for Photon poll binding",
          );
      }
      return (
        event.type === "poll.changed" ||
        (event.type === "message.received" &&
          /^\/(answer|submit)\b/i.test(event.message.content.text ?? ""))
      );
    }
    const action = await db
      .select()
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, endpoint.companyId),
          eq(chatActions.endpointId, endpoint.id),
          eq(chatActions.kind, "photon_interaction"),
          eq(chatActions.providerActionId, `photon:${reference}`),
        ),
      )
      .then((rows) => rows[0]);
    if (!action || action.status !== "issued" || !action.conversationId)
      return true;
    const binding = action.payload as unknown as PhotonInteractionBinding;
    if (
      binding.version !== 1 ||
      binding.reference !== reference ||
      !Number.isFinite(Date.parse(binding.expiresAt)) ||
      Date.parse(binding.expiresAt) <= Date.now()
    )
      return true;
    const conversation = await db
      .select()
      .from(chatConversations)
      .where(
        and(
          eq(chatConversations.companyId, endpoint.companyId),
          eq(chatConversations.endpointId, endpoint.id),
          eq(chatConversations.id, action.conversationId),
        ),
      )
      .then((rows) => rows[0]);
    if (
      !conversation ||
      !["active", "waiting"].includes(conversation.state) ||
      conversation.sessionGeneration !== binding.sessionGeneration ||
      conversation.externalThreadId !== threadId
    )
      return true;
    const publication = await db
      .select()
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.companyId, endpoint.companyId),
          eq(chatPublications.endpointId, endpoint.id),
          eq(chatPublications.id, binding.publicationId),
          eq(chatPublications.conversationId, conversation.id),
        ),
      )
      .then((rows) => rows[0]);
    if (
      !publication ||
      publication.payload.interactionId !== binding.interactionId ||
      new Date(event.occurredAt).getTime() < action.createdAt.getTime()
    )
      return true;
    if (
      ["pending", "retry", "streaming", "delivery_unknown"].includes(
        publication.state,
      )
    )
      throw new PhotonError(
        "attachment_not_ready",
        "Waiting for Photon prompt publication",
      );
    if (publication.state !== "published") return true;
    const interaction = (
      await issueThreadInteractionService(db).listForIssue(conversation.issueId)
    ).find((candidate) => candidate.id === binding.interactionId);
    if (
      !interaction ||
      interaction.status !== "pending" ||
      interaction.companyId !== endpoint.companyId ||
      interaction.createdByAgentId !== endpoint.assignedAgentId ||
      !nativePhotonInteraction(interaction)
    )
      return true;
    const actor =
      event.type === "message.received" ? event.message.sender : event.actor;
    if (event.isFromMe || !actor?.address || actor.service !== "iMessage")
      return true;
    const chat = await adapter.chatInfo(threadId);
    if (
      chat.isArchived ||
      !chat.participants.some(
        (person) =>
          person.address === actor.address && person.service === actor.service,
      )
    )
      return true;
    const principal = await ensurePrincipal(
      endpoint,
      {
        userId: `${actor.service}:${actor.address}`,
        userName: actor.address,
        fullName: actor.address,
        isMe: false,
        isBot: false,
      },
      event,
    );
    if (
      !principal.userId ||
      principal.linkedDenied ||
      principal.principal.kind !== "user" ||
      principal.principal.isBot
    )
      return true;
    const assertCurrent = async () =>
      db.transaction((tx) =>
        requireCurrentExternalActionAuthorization(tx, {
          conversationId: conversation.id,
          endpointId: endpoint.id,
          expectedUserId: principal.userId!,
          principalId: principal.principal.id,
          runtimeContext: context,
        }),
      );
    try {
      await assertCurrent();
    } catch (error) {
      if (isExternalActionAuthorizationChange(error)) return true;
      throw error;
    }
    const draftKey = `draft:${reference}:${principal.principal.id}:${principal.userId}`;
    let draft = (await adapter.state.read<PhotonDraft>(draftKey)) ?? {
      schema: 1,
      interactionId: interaction.id,
      principalId: principal.principal.id,
      userId: principal.userId,
      answers: [],
      lastSequence: 0,
    };
    if (draft.lastSequence > event.sequence) return true;
    const questionIndex = command?.questionIndex ?? prompt?.questionIndex ?? 0;
    let answerValue =
      command?.value ??
      (event.type === "message.received"
        ? (event.message.content.text ?? "")
        : "");
    let pollChoice: string | undefined;
    if (event.type === "poll.changed") {
      if (!prompt || event.pollMessageGuid !== prompt.pollMessageGuid)
        return true;
      if (event.delta.type !== "voted" && event.delta.type !== "unvoted")
        return true;
      pollChoice = prompt.options[event.delta.optionIdentifier];
      if (!pollChoice) return true;
      if (event.delta.type === "unvoted") {
        const questionId =
          interaction.kind === "ask_user_questions"
            ? interaction.payload.questions[questionIndex]?.id
            : null;
        await adapter.state.update<PhotonDraft>(draftKey, () => ({
          ...draft,
          answers: draft.answers.filter(
            (answer) =>
              answer.questionId !== questionId ||
              !answer.optionIds.includes(pollChoice!),
          ),
          decision: draft.decision === pollChoice ? undefined : draft.decision,
          lastSequence: event.sequence,
        }));
        return true;
      }
    }
    const enqueueResponse = async (key: string, text: string) => {
      await assertCurrent();
      await db.transaction(tx => stagePhotonResponseNotice(tx, {
        publication, reference, questionIndex, key, text,
      }));
      scheduleMessageProcessing(() =>
        processPendingPublications().then(() => undefined),
      );
    };
    const notice = (text: string) =>
      enqueueResponse(`photon-response:${reference}:${event.sequence}`, text);
    try {
      if (interaction.kind === "ask_user_questions") {
        if (command?.command !== "submit") {
          let answer: AskUserQuestionsAnswer;
          if (pollChoice) {
            const question = interaction.payload.questions[questionIndex];
            if (
              !question ||
              !question.options.some((option) => option.id === pollChoice)
            )
              return true;
            answer = { questionId: question.id, optionIds: [pollChoice] };
          } else
            answer = parsePhotonQuestionAnswer(
              interaction,
              questionIndex,
              answerValue,
            );
          draft = {
            ...draft,
            answers: [
              ...draft.answers.filter(
                (entry) => entry.questionId !== answer.questionId,
              ),
              answer,
            ],
            lastSequence: event.sequence,
          };
        }
        const answers = interaction.payload.questions.flatMap((question) =>
          draft.answers.filter((answer) => answer.questionId === question.id),
        );
        if (
          interaction.payload.questions.length > 1 &&
          command?.command !== "submit"
        ) {
          await adapter.state.update<PhotonDraft>(draftKey, () => draft);
          const next = interaction.payload.questions.findIndex(
            (question) =>
              !answers.some((answer) => answer.questionId === question.id),
          );
          if (next >= 0)
            await enqueueResponse(
              `photon-question:${reference}:${next}`,
              "Input needed",
            );
          else
            await notice(
              `Your answers are saved. Send /submit ${reference} to submit them.`,
            );
          return true;
        }
        await validateNativeQuestionResponseInput(interaction, { answers });
        // Canonical service rechecks required fields, options, audience, and
        // pending -> answered atomically with the response-delivery receipt.
        const issue = await db
          .select()
          .from(issues)
          .where(
            and(
              eq(issues.companyId, endpoint.companyId),
              eq(issues.id, conversation.issueId),
            ),
          )
          .then((rows) => rows[0]);
        if (!issue) return true;
        const answered = await issueThreadInteractionService(
          db,
        ).answerQuestions(
          issue,
          interaction.id,
          { answers },
          { userId: principal.userId },
          {
            beforeResolveInTransaction: async (tx) => {
              await requireCurrentExternalActionAuthorization(tx, {
                conversationId: conversation.id,
                endpointId: endpoint.id,
                expectedUserId: principal.userId!,
                principalId: principal.principal.id,
                runtimeContext: context,
              });
              const current = await tx
                .select()
                .from(chatConversations)
                .where(eq(chatConversations.id, conversation.id))
                .then((rows) => rows[0]);
              if (
                current?.sessionGeneration !== binding.sessionGeneration ||
                Date.parse(binding.expiresAt) <= Date.now()
              )
                throw forbidden(
                  "Photon prompt expired or its task generation changed",
                );
            },
            afterResolveInTransaction: async (tx, resolved) => {
              const claimed = await tx
                .update(chatActions)
                .set({
                  principalId: principal.principal.id,
                  status: "processed",
                  result: {
                    code: "photon_question_answered",
                    interactionId: resolved.id,
                    interactionStatus: resolved.status,
                    answersSha256: nativeSha256(
                      (resolved as AskUserQuestionsInteraction).result?.answers,
                    ),
                  },
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(chatActions.id, action.id),
                    eq(chatActions.status, "issued"),
                  ),
                )
                .returning({ id: chatActions.id });
              if (!claimed.length)
                throw forbidden("Photon prompt has already been resolved");
              await logActivity(tx as unknown as Db, {
                companyId: endpoint.companyId,
                actorType: "user",
                actorId: principal.userId!,
                action: "issue.thread_interaction_answered",
                entityType: "issue",
                entityId: issue.id,
                details: {
                  source: "external_chat",
                  provider: endpoint.provider,
                  endpointId: endpoint.id,
                  conversationId: conversation.id,
                  interactionId: resolved.id,
                },
              });
            },
          },
        );
        scheduleMessageProcessing(async () => {
          await questionResponses.deliver(answered.id);
          await processPendingPublications();
        });
      } else {
        if (command?.command === "submit") return true;
        let decision: "accept" | "reject";
        let reason = "";
        let selectedOptionIds: string[] | undefined;
        let selectedClientKeys: string[] | undefined;

        if (interaction.kind === "request_confirmation") {
          const matched = /^(accept|reject|1|2)(?:\s+([\s\S]+))?$/i.exec(
            answerValue.trim(),
          );
          const resolvedDecision =
            pollChoice === "accept" || pollChoice === "reject"
              ? pollChoice
              : matched
                ? /^(accept|1)$/i.test(matched[1])
                  ? "accept"
                  : "reject"
                : draft.decision;
          if (!resolvedDecision)
            throw new PhotonAnswerValidationError(
              `Send /answer ${reference} Accept or /answer ${reference} Reject <reason>.`,
            );
          decision = resolvedDecision;
          reason =
            matched?.[2]?.trim() ??
            (draft.decision === "reject" && !pollChoice
              ? answerValue.trim()
              : "");
          if (
            decision === "reject" &&
            interaction.payload.rejectRequiresReason &&
            !reason
          ) {
            await adapter.state.update<PhotonDraft>(draftKey, () => ({
              ...draft,
              decision,
              lastSequence: event.sequence,
            }));
            await notice(
              `Give a rejection reason with /answer ${reference} Reject <reason>.`,
            );
            return true;
          }
        } else if (interaction.kind === "request_checkbox_confirmation") {
          const parsed =
            draft.decision === "reject" &&
            !/^\d+(?:[ ,]+\d+)*$/.test(answerValue.trim()) &&
            !/^none$/i.test(answerValue.trim())
              ? {
                  decision: "reject" as const,
                  reason: answerValue
                    .trim()
                    .replace(/^reject\s*/i, "")
                    .trim(),
                }
              : parsePhotonCheckboxAnswer(interaction, answerValue);
          decision = parsed.decision;
          if (parsed.decision === "accept") {
            selectedOptionIds = parsed.selectedOptionIds;
          } else {
            reason = parsed.reason;
            if (interaction.payload.rejectRequiresReason && !reason) {
              await adapter.state.update<PhotonDraft>(draftKey, () => ({
                ...draft,
                decision: "reject",
                lastSequence: event.sequence,
              }));
              await notice(
                `Give a rejection reason with /answer ${reference} Reject <reason>.`,
              );
              return true;
            }
          }
        } else if (interaction.kind === "suggest_tasks") {
          const parsed = parsePhotonSuggestTasksAnswer(interaction, answerValue);
          decision = parsed.decision;
          if (parsed.decision === "accept") {
            selectedClientKeys = parsed.selectedClientKeys;
          } else {
            reason = parsed.reason;
          }
        } else {
          // connection_intent: NEVER approve or grant access via chat; only decline is allowed.
          parsePhotonConnectionIntentAnswer(answerValue);
          decision = "reject";
        }

        const issue = await db
          .select()
          .from(issues)
          .where(
            and(
              eq(issues.companyId, endpoint.companyId),
              eq(issues.id, conversation.issueId),
            ),
          )
          .then((rows) => rows[0]);
        if (!issue) return true;
        const mutation = {
          beforeResolveInTransaction: async (tx: DbTransaction) => {
            await requireCurrentExternalActionAuthorization(tx, {
              conversationId: conversation.id,
              endpointId: endpoint.id,
              expectedUserId: principal.userId!,
              principalId: principal.principal.id,
              runtimeContext: context,
            });
            const current = await tx
              .select()
              .from(chatConversations)
              .where(eq(chatConversations.id, conversation.id))
              .then((rows) => rows[0]);
            if (
              current?.sessionGeneration !== binding.sessionGeneration ||
              Date.parse(binding.expiresAt) <= Date.now()
            )
              throw forbidden(
                "Photon prompt expired or its task generation changed",
              );
          },
          afterResolveInTransaction: async (
            tx: DbTransaction,
            resolved: IssueThreadInteraction,
          ) => {
            const claimed = await tx
              .update(chatActions)
              .set({
                principalId: principal.principal.id,
                status: "processed",
                result: {
                  code: "photon_confirmation_resolved",
                  interactionId: resolved.id,
                  interactionStatus: resolved.status,
                },
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(chatActions.id, action.id),
                  eq(chatActions.status, "issued"),
                ),
              )
              .returning({ id: chatActions.id });
            if (!claimed.length)
              throw forbidden("Photon prompt has already been resolved");
            await logActivity(tx as unknown as Db, {
              companyId: endpoint.companyId,
              actorType: "user",
              actorId: principal.userId!,
              action:
                decision === "accept"
                  ? "issue.thread_interaction_accepted"
                  : "issue.thread_interaction_rejected",
              entityType: "issue",
              entityId: issue.id,
              details: {
                source: "external_chat",
                provider: endpoint.provider,
                endpointId: endpoint.id,
                conversationId: conversation.id,
                interactionId: resolved.id,
              },
            });
          },
        };
        if (interaction.kind === "connection_intent") {
          await connectionIntentService(db).decline(
            interaction.id,
            principal.userId,
            undefined,
            { mutationOptions: mutation },
          );
        } else if (decision === "accept") {
          const accepted = await issueThreadInteractionService(db).acceptInteraction(
            issue,
            interaction.id,
            {
              ...(selectedOptionIds ? { selectedOptionIds } : {}),
              ...(selectedClientKeys ? { selectedClientKeys } : {}),
            },
            { userId: principal.userId },
            mutation,
          );
          if (options.heartbeat && accepted.createdIssues.length > 0) {
            for (const createdIssue of accepted.createdIssues) {
              await queueIssueAssignmentWakeup({
                heartbeat: options.heartbeat,
                issue: createdIssue,
                reason: "issue_assigned",
                mutation: "interaction_accept",
                contextSource: "issue.interaction.accept",
                requestedByActorType: "user",
                requestedByActorId: principal.userId,
              });
            }
          }
        } else {
          await issueThreadInteractionService(db).rejectInteraction(
            issue,
            interaction.id,
            { reason },
            { userId: principal.userId },
            mutation,
          );
        }
        scheduleMessageProcessing(async () => {
          await processPendingPublications();
        });
      }
    } catch (error) {
      if (error instanceof PhotonError) throw error;
      if (isExternalActionAuthorizationChange(error)) return true;
      if (error instanceof HttpError && [403, 404, 409].includes(error.status))
        return true;
      // Only validator errors become correction copy. Infrastructure errors
      // leave the checkpoint unchanged and retry through durable recovery.
      if (
        (error instanceof HttpError && error.status === 422) ||
        error instanceof PhotonAnswerValidationError
      ) {
        const missingIndex = interaction.kind === "ask_user_questions" && command?.command === "submit"
          ? interaction.payload.questions.findIndex((question) =>
              question.required !== false && !draft.answers.some((answer) => answer.questionId === question.id))
          : -1;
        const message = redactError(error).trim();
        const punctuated = /[.!?]$/.test(message) ? message : `${message}.`;
        await notice(
          `${punctuated} Send /answer ${reference}.${(missingIndex >= 0 ? missingIndex : questionIndex) + 1} <answer> to correct it.`,
        );
        return true;
      }
      throw error;
    }
    return true;
  }

  async function handlePhotonEvent(
    endpointId: string,
    event: PhotonEvent,
    context: RuntimeContext,
  ) {
    const record = await runtimeCallbackRecord(endpointId, context, [
      "verifying",
      "active",
      "attention",
    ]);
    if (!record)
      throw new Error("Photon receiver no longer owns this endpoint");
    // Cloud custody can survive a same-generation pause/resume. Use the
    // authorized endpoint's CURRENT policy, never its older sealed binding.
    const occurredAt = new Date(event.occurredAt).getTime();
    if (!Number.isFinite(occurredAt))
      throw new PhotonError("invalid_response", "Photon event timestamp is invalid");
    const intakeAfter = photonIntakeAfter(record.endpoint);
    if (!Number.isFinite(intakeAfter))
      throw new PhotonError("invalid_response", "Photon intake boundary is invalid");
    // A fulfilled no-effect admission still lets the ordinary external owner
    // durably checkpoint this sequence and the normal caller ACK its delivery.
    // Membership is control state, not useful input. Replay it even across a
    // pause boundary so removals and re-additions remain ordered and recoverable.
    if (event.type !== "group.changed" && occurredAt < intakeAfter) return;
    const adapter = context.endpointRuntime!.getProviderAdapter();
    if (!(adapter instanceof PhotonChatAdapter))
      throw new Error("Photon adapter unavailable");
    if (adapter.authentication.identity.allocation === "shared" && event.type === "group.changed") return;
    if (
      event.type === "group.changed" &&
      (event.change.type === "participantRemoved" ||
        event.change.type === "participantLeft") &&
      event.change.participant.address === record.endpoint.botExternalId
    ) {
      const removedThreadId = photonThreadId({
        lineId: adapter.authentication.identity.lineId,
        chatGuid: event.chatGuid,
        isGroup: true,
      });
      await db.transaction(async (tx) => {
        if (
          !(await runtimeCallbackEndpoint(tx, endpointId, context, [
            "verifying",
            "active",
          ]))
        )
          throw new Error("Photon receiver is no longer current");
        if (
          (
            await renewDiscordGatewayOwnershipForMessageAdmission(
              tx,
              endpointId,
              context,
            )
          ).kind !== "owned"
        )
          throw new Error("Photon receiver lease was replaced");
        // Removal can be the first retained event after activation. Preserve a
        // tombstone even when the group has never been discovered locally.
        await tx
          .insert(chatEndpointResources)
          .values({
            companyId: record.endpoint.companyId,
            endpointId,
            providerResourceId: removedThreadId,
            type: "group_chat",
            label: "Unavailable iMessage group",
            enabled: false,
            availability: "unavailable",
            metadata: { photonRemoved: true },
          })
          .onConflictDoUpdate({
            target: [
              chatEndpointResources.endpointId,
              chatEndpointResources.type,
              chatEndpointResources.providerResourceId,
            ],
            set: {
              availability: "unavailable",
              metadata: sql`jsonb_set(${chatEndpointResources.metadata}, '{photonRemoved}', 'true'::jsonb)`,
              updatedAt: new Date(),
            },
          });
      });
      await adapter.endTyping(removedThreadId);
      return;
    }
    const groupIdentity = photonThreadId({ lineId: adapter.authentication.identity.lineId, chatGuid: event.chatGuid, isGroup: true });
    const removedGroup = await db.select({ metadata: chatEndpointResources.metadata }).from(chatEndpointResources).where(and(eq(chatEndpointResources.companyId, record.endpoint.companyId), eq(chatEndpointResources.endpointId, endpointId), eq(chatEndpointResources.providerResourceId, groupIdentity))).limit(1).then((rows) => rows[0]);
    const readded = event.type === "group.changed" && event.change.type === "participantAdded" && event.change.participant.address === record.endpoint.botExternalId;
    // Late events from a removed chat must still advance recovery without a
    // now-forbidden chat lookup holding every other conversation behind them.
    if (removedGroup?.metadata.photonRemoved === true && !readded) return;
    const chat = await adapter.withClient(client => client.chats
      .get(event.chatGuid)
      .catch((error) => {
        throw photonFailure(error);
      }));
    if (chat.guid !== event.chatGuid || chat.service !== "iMessage" || (chat.isGroup && adapter.authentication.identity.allocation === "shared")) return;
    const threadId = photonThreadId({
      lineId: adapter.authentication.identity.lineId,
      chatGuid: chat.guid,
      isGroup: chat.isGroup,
    });
    const removed =
      event.type === "group.changed" &&
      (event.change.type === "participantRemoved" ||
        event.change.type === "participantLeft") &&
      event.change.participant.address === record.endpoint.botExternalId;
    const available = await db.transaction(async (tx) => {
      if (
        !(await runtimeCallbackEndpoint(tx, endpointId, context, [
          "verifying",
          "active",
        ]))
      )
        throw new Error("Photon receiver is no longer current");
      const ownership = await renewDiscordGatewayOwnershipForMessageAdmission(
        tx,
        endpointId,
        context,
      );
      if (ownership.kind !== "owned")
        throw new Error("Photon receiver lease was replaced");
      const existing = await tx
        .select()
        .from(chatEndpointResources)
        .where(
          and(
            eq(chatEndpointResources.endpointId, endpointId),
            eq(chatEndpointResources.providerResourceId, threadId),
            eq(
              chatEndpointResources.type,
              chat.isGroup ? "group_chat" : "direct_message",
            ),
          ),
        )
        .then((rows) => rows[0]);
      const added =
        event.type === "group.changed" &&
        event.change.type === "participantAdded" &&
        event.change.participant.address === record.endpoint.botExternalId;
      const stillRemoved =
        removed || (existing?.metadata.photonRemoved === true && !added);
      const availability =
        stillRemoved || chat.isArchived ? "unavailable" : "available";
      const metadata = {
        photonRemoved: stillRemoved,
        participants: chat.participants
          .slice(0, 256)
          .map((p) => ({ address: p.address, service: p.service })),
      };
      const label = (
        chat.displayName || chat.participants.map((p) => p.address).join(", ")
      ).slice(0, 512);
      await tx
        .insert(chatEndpointResources)
        .values({
          companyId: record.endpoint.companyId,
          endpointId,
          providerResourceId: threadId,
          type: chat.isGroup ? "group_chat" : "direct_message",
          label,
          enabled: !chat.isGroup,
          availability,
          metadata,
        })
        .onConflictDoUpdate({
          target: [
            chatEndpointResources.endpointId,
            chatEndpointResources.type,
            chatEndpointResources.providerResourceId,
          ],
          set: { label, availability, metadata, updatedAt: new Date() },
        });
      return availability === "available";
    });
    if (!available) return;
    if (
      !event.isFromMe &&
      (await processPhotonResponse(
        record.endpoint,
        event,
        threadId,
        adapter,
        context,
      ))
    )
      return;
    if (event.type === "message.received" && !event.isFromMe) {
      await handleSdkMessage(
        {
          provider: "imessage-photon",
          endpointId,
          thread: context.endpointRuntime!.thread(threadId),
          message: adapter.normalize(event.message, chat),
          trigger: chat.isGroup ? "unaddressed_message" : "direct_message",
        },
        context,
      );
      return;
    }
    if (
      (event.type === "message.reactionAdded" ||
        event.type === "message.reactionRemoved") &&
      !event.isFromMe &&
      handleReaction
    ) {
      const mapped = fromPhotonReaction(event.reaction);
      const address = event.actor?.address ?? "";
      const service = event.actor?.service;
      if (!mapped || !address || service !== "iMessage") return;
      await handleReaction(
        {
          provider: "imessage-photon",
          endpointId,
          event: {
            adapter,
            thread: context.endpointRuntime!.thread(threadId),
            threadId,
            messageId: event.messageGuid,
            emoji: { name: mapped.name } as ReactionEvent["emoji"],
            rawEmoji: mapped.rawEmoji,
            added: event.type === "message.reactionAdded",
            user: {
              userId: `${service}:${address}`,
              userName: address,
              fullName: address,
              isBot: false,
              isMe: false,
            },
            raw: event,
          },
        },
        context,
      );
    }
  }
  return { handlePhotonFailure, handlePhotonEvent, retiredLocalFailure };
}
