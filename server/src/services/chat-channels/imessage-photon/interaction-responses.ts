import type { LiveEvent as PhotonEvent } from "@photon-ai/advanced-imessage";
import type { Author } from "chat";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  chatActions,
  chatConversations,
  chatExternalPrincipals,
  chatPublications,
  issues,
} from "@paperclipai/db";
import type {
  AskUserQuestionsAnswer,
  AskUserQuestionsInteraction,
  IssueThreadInteraction,
} from "@paperclipai/shared";
import { HttpError, forbidden } from "../../../errors.js";
import { logActivity } from "../../activity-log.js";
import { connectionIntentService } from "../../connection-intents.js";
import {
  queueIssueAssignmentWakeup,
  type IssueAssignmentWakeupDeps,
} from "../../issue-assignment-wakeup.js";
import { issueThreadInteractionService } from "../../issue-thread-interactions.js";
import { nativeSha256 } from "../../native-runtime/canonical.js";
import { validateNativeQuestionResponseInput } from "../../native-runtime/native-question-bridge.js";
import { PhotonChatAdapter } from "../../photon/adapter.js";
import { PhotonError } from "../../photon/cloud.js";
import {
  PhotonAnswerValidationError,
  nativePhotonInteraction,
  parsePhotonCheckboxAnswer,
  parsePhotonConnectionIntentAnswer,
  parsePhotonQuestionAnswer,
  parsePhotonSuggestTasksAnswer,
  photonResponseCommand,
  type PhotonDraft,
  type PhotonInteractionBinding,
  type PhotonPromptReceipt,
} from "../../photon/interactions.js";
import { questionResponseDeliveryService } from "../../question-response-delivery.js";
import type {
  DbTransaction,
  EndpointRow,
  LifecycleRuntimeFence,
  RuntimeContext,
} from "../runtime-types.js";
import { stagePhotonResponseNotice } from "./response-notices.js";

export type PhotonInteractionResponsesOptions = {
  ensurePrincipal: (
    endpoint: EndpointRow,
    author: Author,
    raw?: unknown,
  ) => Promise<{
    principal: Pick<
      typeof chatExternalPrincipals.$inferSelect,
      "id" | "kind" | "isBot"
    >;
    userId: string | null;
    linkedDenied: boolean;
  }>;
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
  scheduleMessageProcessing: (task: () => Promise<void>) => void;
  processPendingPublications: () => Promise<unknown>;
  questionResponses: Pick<
    ReturnType<typeof questionResponseDeliveryService>,
    "deliver"
  >;
  redactError: (error: unknown) => string;
  heartbeat?: IssueAssignmentWakeupDeps;
};

export function createPhotonInteractionResponses(
  db: Db,
  options: PhotonInteractionResponsesOptions,
) {
  const {
    ensurePrincipal,
    requireCurrentExternalActionAuthorization,
    isExternalActionAuthorizationChange,
    scheduleMessageProcessing,
    processPendingPublications,
    questionResponses,
    redactError,
  } = options;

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
    const answerValue =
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
      await db.transaction((tx) =>
        stagePhotonResponseNotice(tx, {
          publication,
          reference,
          questionIndex,
          key,
          text,
        }),
      );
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
          const accepted = await issueThreadInteractionService(
            db,
          ).acceptInteraction(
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
      if (
        (error instanceof HttpError && error.status === 422) ||
        error instanceof PhotonAnswerValidationError
      ) {
        const missingIndex =
          interaction.kind === "ask_user_questions" &&
          command?.command === "submit"
            ? interaction.payload.questions.findIndex(
                (question) =>
                  question.required !== false &&
                  !draft.answers.some(
                    (answer) => answer.questionId === question.id,
                  ),
              )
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

  return { processPhotonResponse };
}
