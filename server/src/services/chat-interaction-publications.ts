import { notifyChatContinuationWork } from "./chat-continuation-notifications.js";
import { chatInteractionForm } from "./chat-interaction-forms.js";
import {
  DISCORD_MAX_SELECT_OPTIONS,
  discordInteractionRequiresBoard,
  discordMultiSelectControlActionId,
  planDiscordInteractionCardFallback,
} from "./chat-channels/discord/cards.js";
import {
  planTeamsInteractionCardFallback,
  teamsInteractionRequiresBoard,
} from "./chat-channels/microsoft-teams/cards.js";
import { slackInteractionRequiresBoard } from "./chat-channels/slack/cards.js";
import {
  planTelegramInteractionPublication,
  TELEGRAM_CALLBACK_DATA_LIMIT_BYTES,
  telegramCallbackDataByteLength,
  telegramChatSdkCallbackData,
} from "./chat-channels/telegram/publication-plan.js";
export {
  TELEGRAM_CALLBACK_DATA_LIMIT_BYTES,
  telegramCallbackDataByteLength,
  telegramChatSdkCallbackData,
};
import { answeredChatQuestionBody, chatInteractionPresentation } from "./chat-interaction-presentation.js";
import { notifyChatPublicationWork } from "./chat-work-notifications.js";
import { nativePhotonInteraction } from "./photon/interactions.js";
import { randomBytes } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  chatActions,
  chatConversations,
  chatEndpoints,
  chatPublications,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import type {
  AskUserQuestionsInteraction,
  AskUserQuestionsQuestion,
  IssueThreadInteraction,
  RequestConfirmationInteraction,
  RequestCheckboxConfirmationInteraction,
  SuggestTasksInteraction,
  SafeExternalChatCard,
  SafeExternalChatCardAction,
} from "@paperclipai/shared";
import { projectSafeChatPublication } from "./chat-publication-projection.js";
import { publicChatTaskUrl } from "./chat-task-url.js";
import {
  chatQuestionFormActionRecords,
  createChatQuestionFormDraft,
} from "./chat-question-forms.js";

const MAX_NATIVE_QUESTION_OPTIONS = 12;
const QUESTION_ACTION_PREFIX = "pcq:";
const QUESTION_ACTION_TOKEN_BYTES = 16;
export const CHAT_QUESTION_ACTION_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

type ChatPublicationDb = Pick<Db, "select" | "insert" | "update" | "transaction">;

function terminalNativeInteractionCopy(
  interaction: IssueThreadInteraction,
): { body: string; text: string } | null {
  if (interaction.kind === "request_confirmation") {
    if (interaction.status === "accepted")
      return { body: "Accepted", text: "Accepted." };
    if (interaction.status === "rejected")
      return { body: "Rejected", text: "Rejected." };
    if (interaction.status === "cancelled") {
      const outcome = interaction.result?.outcome;
      const body =
        outcome === "skipped"
          ? "Skipped in Paperclip"
          : outcome === "withdrawn"
            ? "Withdrawn in Paperclip"
            : outcome === "addressee_deleted"
              ? "Cancelled: addressed agent was removed"
              : "Cancelled in Paperclip";
      return { body, text: `${body}.` };
    }
    if (interaction.status === "expired") {
      const body =
        interaction.result?.outcome === "superseded_by_comment"
          ? "Expired: superseded by a newer reply"
          : interaction.result?.outcome === "superseded_by_newer_request"
            ? "Expired: replaced by a newer request"
            : interaction.result?.outcome === "stale_target"
              ? "Expired: target is no longer current"
              : interaction.result?.outcome === "issue_closed"
                ? "Expired: task is closed"
                : "Expired in Paperclip";
      return { body, text: `${body}.` };
    }
    return null;
  }
  if (interaction.kind === "request_checkbox_confirmation" && interaction.status === "accepted") {
    const labels = interaction.payload.options.filter(option => interaction.result?.selectedOptionIds?.includes(option.id)).map(option => option.label);
    const body = labels.length ? `Saved checks: ${labels.join("; ")}` : "Saved checks: none selected.";
    return { body, text: body };
  }
  if (interaction.kind === "request_item_verdicts" && interaction.status === "answered") {
    const body = interaction.payload.items.map(item => {
      const result = interaction.result?.items.find(result => result.id === item.id);
      return `${item.label}: ${result?.verdict ?? "pending"}${result?.reason ? ` — ${result.reason}` : ""}`;
    }).join("\n\n");
    return { body, text: body };
  }
  if (interaction.kind === "request_decision_view" && interaction.status === "answered") {
    const body = interaction.result?.summary?.trim() || "Decision submitted in Paperclip.";
    return { body, text: body };
  }
  if (interaction.kind === "suggest_tasks" && (interaction.status === "accepted" || interaction.status === "rejected")) {
    const body = interaction.status === "rejected" ? "Dismissed — no tasks created." :
      (interaction.result?.createdTasks ?? []).map(task => {
        const url = publicChatTaskUrl(task.issueId);
        return `Created: ${task.identifier ?? "Task"} — ${task.title}${url ? `\n${url}` : ""}`;
      }).join("\n\n");
    return { body, text: body };
  }
  if (interaction.kind === "connection_intent" && (interaction.status === "accepted" || interaction.status === "rejected")) {
    const body = interaction.status === "accepted" ? `Connected: ${interaction.payload.serviceName}` : `Declined: ${interaction.payload.serviceName}. No access was granted.`;
    return { body, text: body };
  }
  if (interaction.kind !== "ask_user_questions") {
    const body = ({ accepted: "Accepted", rejected: "Rejected", answered: "Answered", cancelled: "Cancelled in Paperclip", expired: "Expired in Paperclip" } as Record<string, string>)[interaction.status];
    return body ? { body, text: `${body}.` } : null;
  }
  if (interaction.status === "answered") {
    const question = nativeChatQuestion(interaction);
    const answer = question
      ? interaction.result?.answers.find(
          (candidate) => candidate.questionId === question.id,
        )
      : null;
    const option =
      answer?.optionIds.length === 1 && !answer.otherText
        ? question?.options.find(
            (candidate) => candidate.id === answer.optionIds[0],
          )
        : null;
    const body = option ? `Answered: ${option.label}.` : answeredChatQuestionBody(interaction);
    return { body, text: body };
  }
  if (interaction.status === "cancelled") {
    const outcome = interaction.result?.outcome;
    const body =
      outcome === "skipped"
        ? "Skipped in Paperclip."
        : outcome === "withdrawn"
          ? "Withdrawn in Paperclip."
          : "Cancelled in Paperclip.";
    return { body, text: body };
  }
  if (interaction.status === "expired") {
    const body =
      interaction.result?.expirationReason === "superseded_by_comment"
        ? "Expired: superseded by a newer reply"
        : interaction.result?.expirationReason ===
            "superseded_by_newer_interaction"
          ? "Expired: replaced by a newer request"
          : interaction.result?.outcome === "issue_closed"
            ? "Expired: task is closed"
            : "Expired in Paperclip";
    return { body, text: `${body}.` };
  }
  return null;
}

export const publicChatInteractionTaskUrl = publicChatTaskUrl;

/**
 * Provider callbacks carry this compact, cryptographically random action id.
 * Its durable chat_actions row is the only mapping back to an interaction,
 * question, and option. Keeping the token opaque avoids exposing canonical ids
 * and fits Telegram's strict 64-byte callback_data envelope.
 */
export function createChatQuestionOptionActionToken(): string {
  return `${QUESTION_ACTION_PREFIX}${randomBytes(QUESTION_ACTION_TOKEN_BYTES).toString("base64url")}`;
}

export function createChatConfirmationActionToken(): string {
  return createChatQuestionOptionActionToken();
}

/** Mirrors the pinned Chat SDK Telegram adapter's exact wire envelope. */
export function nativeChatQuestion(
  interaction: AskUserQuestionsInteraction,
  maxOptions = MAX_NATIVE_QUESTION_OPTIONS,
): AskUserQuestionsQuestion | null {
  if (interaction.payload.questions.length !== 1) return null;
  const question = interaction.payload.questions[0];
  if (
    question.selectionMode !== "single" ||
    question.allowOther === true ||
    question.options.length > maxOptions ||
    question.options.some((option) => option.freeText === true)
  ) {
    return null;
  }
  return question;
}

export function nativeChatCustomQuestion(
  interaction: AskUserQuestionsInteraction,
  options: { allowLegacyAllowOther?: boolean } = {},
): AskUserQuestionsQuestion | null {
  const question = interaction.payload.questions[0];
  if (
    interaction.payload.questions.length !== 1 ||
    !question ||
    question.selectionMode !== "single" ||
    !question.allowOther
  ) {
    return null;
  }
  const hasQuestionSetCustomAnswer =
    interaction.payload.questionSet?.questions[0]?.customAnswer?.enabled === true;
  const hasLegacyAllowOther =
    options.allowLegacyAllowOther === true && !interaction.payload.questionSet;
  if (!hasQuestionSetCustomAnswer && !hasLegacyAllowOther) return null;
  const listedOptions = question.options.filter((option) => !option.freeText);
  return listedOptions.length > 0 && listedOptions.length <= 100
    ? { ...question, options: listedOptions }
    : null;
}

export function nativeChatMultiQuestion(interaction: AskUserQuestionsInteraction): AskUserQuestionsQuestion | null {
  const question = interaction.payload.questions[0];
  if (interaction.payload.questions.length !== 1 || !question || question.selectionMode !== "multi" || question.allowOther || question.options.length === 0 || question.options.length > 100 || question.options.some(option => option.freeText)) return null;
  return question;
}

export function nativeChatSuggestions(interaction: IssueThreadInteraction): SuggestTasksInteraction | null {
  return interaction.kind === "suggest_tasks" && interaction.payload.tasks.filter(task => !task.hiddenInPreview).length > 0 && interaction.payload.tasks.length <= 100 ? interaction : null;
}

export function nativeChatCheckbox(interaction: IssueThreadInteraction): RequestCheckboxConfirmationInteraction | null {
  return interaction.kind === "request_checkbox_confirmation" && !interaction.payload.rejectRequiresReason &&
    interaction.payload.target?.type !== "issue_document" && interaction.payload.options.length <= 100 ? interaction : null;
}

/**
 * Slack and Telegram can render ordinary binary confirmations as inline buttons.
 * Confirmations that collect a rejection reason or authorize a credential,
 * connection, or tool side effect stay in Paperclip, where the complete
 * governed review UI and permission checks are available.
 */
export function nativeChatConfirmation(
  interaction: IssueThreadInteraction,
): RequestConfirmationInteraction | null {
  if (interaction.kind !== "request_confirmation") return null;
  if (
    interaction.payload.rejectRequiresReason === true ||
    interaction.payload.toolAction !== undefined ||
    interaction.payload.secretProposal !== undefined ||
    interaction.payload.connectionAuthorization !== undefined ||
    interaction.payload.target?.type === "issue_document"
  ) {
    return null;
  }
  return interaction;
}

/**
 * Enqueues one immutable outbox item per live external task binding. A lone
 * closed single-select question receives compact executable buttons. Slack and
 * Teams can also receive an opaque modal opener for safe text and closed
 * single-select forms. Unsupported question shapes stay link-only.
 */
export async function enqueueIssueInteractionChatPublications(
  db: ChatPublicationDb,
  interaction: IssueThreadInteraction,
) {
  if (interaction.status !== "pending") return [];
  if (interaction.kind === "request_confirmation"
    && interaction.payload.target?.type === "custom"
    && interaction.payload.target.key === "native_completion_review") return [];
  // An endpoint is one immutable provider bot identity. Never externalize a
  // user/system-authored interaction, or let one agent speak through another
  // agent's endpoint. If the interaction names a source run, verify that run's
  // company and agent instead of trusting the denormalized creator alone.
  if (!interaction.createdByAgentId) return [];
  if (interaction.sourceRunId) {
    const sourceRun = await db
      .select({ agentId: heartbeatRuns.agentId })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, interaction.sourceRunId),
          eq(heartbeatRuns.companyId, interaction.companyId),
          eq(heartbeatRuns.agentId, interaction.createdByAgentId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!sourceRun) return [];
  }
  const bindings = await db
    .select({
      conversation: chatConversations,
      endpoint: chatEndpoints,
    })
    .from(chatConversations)
    .innerJoin(
      chatEndpoints,
      and(
        eq(chatEndpoints.companyId, chatConversations.companyId),
        eq(chatEndpoints.id, chatConversations.endpointId),
          eq(chatEndpoints.publicationMode, "automatic"),
      ),
    )
    .where(
      and(
        eq(chatConversations.companyId, interaction.companyId),
        eq(chatConversations.issueId, interaction.issueId),
        inArray(chatConversations.state, ["active", "waiting"]),
        inArray(chatEndpoints.status, ["active", "verifying"]),
      ),
    );
  if (bindings.length === 0) return [];

  const taskUrl = publicChatInteractionTaskUrl(interaction.issueId);
  const inserted: Array<typeof chatPublications.$inferSelect> = [];
  for (const { conversation, endpoint } of bindings) {
    if (endpoint.assignedAgentId !== interaction.createdByAgentId) continue;
    // Routine offers are accepted in Paperclip only; chat actions cannot create routines.
    if (interaction.kind === "suggest_routine") continue;
    // Routine template recommendations are accepted in Paperclip only; chat actions cannot install routines.
    if (interaction.kind === "recommend_routine_template") continue;
    // Bar proposals are accepted in Paperclip only, by someone who may edit the responsibility.
    if (interaction.kind === "propose_responsibility_bar") continue;
    // Automation proposals are accepted in Paperclip only, by someone who may set up routines.
    if (interaction.kind === "propose_automation") continue;
    // Dashboard changes are applied in Paperclip only, by someone who may edit that person's responsibilities.
    if (interaction.kind === "propose_dashboard_changes") continue;
    if (
      endpoint.provider !== "slack" &&
      endpoint.provider !== "discord" &&
      endpoint.provider !== "telegram" &&
      endpoint.provider !== "microsoft-teams" &&
      endpoint.provider !== "imessage-photon" &&
      interaction.kind !== "ask_user_questions" &&
      interaction.kind !== "request_confirmation"
    ) continue;
    const isRichActionProvider =
      endpoint.provider === "slack" ||
      endpoint.provider === "discord" ||
      endpoint.provider === "telegram" ||
      endpoint.provider === "microsoft-teams";
    let connectionDecline = isRichActionProvider && endpoint.capabilities.actions && interaction.kind === "connection_intent" ? interaction : null;
    let suggestions = isRichActionProvider && endpoint.capabilities.actions ? nativeChatSuggestions(interaction) : null;
    const suggestedOptions = suggestions?.payload.tasks.filter(task => !task.hiddenInPreview).map(task => ({ actionId: createChatQuestionOptionActionToken(), option: { id: task.clientKey, label: task.title, description: task.description } })) ?? [];
    let checklist = isRichActionProvider && endpoint.capabilities.actions ? nativeChatCheckbox(interaction) : null;
    const checklistOptions = checklist?.payload.options.map(option => ({ actionId: createChatQuestionOptionActionToken(), option })) ?? [];
    const customQuestion =
      interaction.kind === "ask_user_questions" &&
      (((endpoint.provider === "slack" ||
        endpoint.provider === "discord" ||
        endpoint.provider === "microsoft-teams") &&
        endpoint.capabilities.modals === true) ||
        (endpoint.provider === "telegram" && endpoint.capabilities.actions === true))
        ? nativeChatCustomQuestion(interaction, {
            allowLegacyAllowOther:
              endpoint.provider === "microsoft-teams" ||
              endpoint.provider === "discord",
          })
        : null;
    const multipleQuestion = isRichActionProvider && interaction.kind === "ask_user_questions" ? nativeChatMultiQuestion(interaction) : null;
    const telegramPlan =
      endpoint.provider === "telegram"
        ? planTelegramInteractionPublication({
            interaction,
            supportsActions: endpoint.capabilities.actions === true,
            customQuestion,
            createActionToken: createChatQuestionOptionActionToken,
          })
        : null;
    const question = interaction.kind === "ask_user_questions"
      ? multipleQuestion ?? customQuestion ?? nativeChatQuestion(interaction, isRichActionProvider ? 100 : MAX_NATIVE_QUESTION_OPTIONS) : null;
    const inlineSelection =
      ((endpoint.provider === "slack" || endpoint.provider === "microsoft-teams") &&
        Boolean(question && (multipleQuestion !== null || question.options.length > 5))) ||
      (endpoint.provider === "discord" &&
        Boolean(
          question &&
            (multipleQuestion !== null ||
              (customQuestion !== null
                ? question.options.length > 4
                : question.options.length > 5)),
        )) ||
      (telegramPlan !== null && Boolean(question && (multipleQuestion !== null || question.options.length > telegramPlan.inlineSelectionThreshold)));
    const multipleActionId = multipleQuestion ? createChatQuestionOptionActionToken() : null;
    const presentation = chatInteractionPresentation(interaction, { compactChoices: endpoint.provider !== "telegram" && Boolean(inlineSelection || checklist || suggestedOptions.length > 1), nativeCustomAnswer: Boolean(customQuestion) });
    const presentationBody = telegramPlan ? telegramPlan.formatBody(presentation.body) : presentation.body;
    const requiresBoard =
      (endpoint.provider === "slack" && slackInteractionRequiresBoard(presentationBody)) ||
      (endpoint.provider === "discord" && discordInteractionRequiresBoard(presentationBody)) ||
      (endpoint.provider === "microsoft-teams" && teamsInteractionRequiresBoard(presentationBody));
    if (requiresBoard) {
      connectionDecline = null;
      suggestions = null;
      checklist = null;
    }
    const formInteraction = chatInteractionForm(interaction, endpoint.provider);
    const formDraft =
      !requiresBoard && (!inlineSelection || customQuestion) && formInteraction &&
      (endpoint.provider === "slack" ||
        endpoint.provider === "discord" ||
        endpoint.provider === "microsoft-teams") &&
      endpoint.capabilities.actions === true &&
      endpoint.capabilities.modals === true
        ? createChatQuestionFormDraft(
            formInteraction,
            (endpoint.provider === "discord" ||
              endpoint.provider === "slack" ||
              endpoint.provider === "microsoft-teams")
              ? { nativeProvider: endpoint.provider }
              : {},
          )
        : null;
    const supportsCallbacks =
      !requiresBoard && endpoint.provider !== "imessage-photon" &&
      (formDraft === null || customQuestion !== null) &&
      question !== null &&
      endpoint.capabilities.actions === true;
    const questionActionTokens = supportsCallbacks
      ? question.options.map((option) => ({
          actionId: createChatQuestionOptionActionToken(),
          option,
        }))
      : [];
    const confirmation =
      !requiresBoard &&
      (endpoint.provider === "telegram" ||
        endpoint.provider === "slack" ||
        endpoint.provider === "discord" ||
        endpoint.provider === "microsoft-teams") &&
      endpoint.capabilities.actions === true
        ? nativeChatConfirmation(interaction) ?? checklist
        : null;
    const confirmationActionTokens = confirmation || suggestions || connectionDecline
      ? (connectionDecline ? ["reject"] as const : ["accept", "reject"] as const).map((decision) => ({
          actionId: createChatConfirmationActionToken(),
          decision,
        }))
      : [];
    const selectionOptionCount = suggestions && suggestedOptions.length > 1
      ? suggestedOptions.length
      : checklist
        ? checklistOptions.length
        : inlineSelection && supportsCallbacks
          ? questionActionTokens.length
          : 0;
    const telegramPaginationTokens =
      telegramPlan?.planPaginationTokens(selectionOptionCount) ?? null;
    const discordPaginationTokens =
      endpoint.provider === "discord" &&
      selectionOptionCount > DISCORD_MAX_SELECT_OPTIONS
        ? {
            prevActionId: createChatQuestionOptionActionToken(),
            nextActionId: createChatQuestionOptionActionToken(),
          }
        : null;
    const paginationTokens = telegramPaginationTokens ?? discordPaginationTokens;
    telegramPlan?.assertActionDataLimits([
      ...questionActionTokens.map((item) => item.actionId),
      ...confirmationActionTokens.map((item) => item.actionId),
      ...suggestedOptions.map((item) => item.actionId),
      ...checklistOptions.map((item) => item.actionId),
      ...(multipleActionId ? [multipleActionId] : []),
      ...(telegramPlan.customAnswerActionId
        ? [telegramPlan.customAnswerActionId]
        : []),
      ...(telegramPaginationTokens
        ? [
            telegramPaginationTokens.prevActionId,
            telegramPaginationTokens.nextActionId,
          ]
        : []),
    ]);
    const actions: SafeExternalChatCardAction[] = formDraft
      ? [
          ...(customQuestion && !inlineSelection ? questionActionTokens.map(({ actionId, option }) => ({ type: "callback" as const, actionId, label: option.label })) : []),
          {
            type: "callback" as const,
            actionId: formDraft.openActionId,
            label: customQuestion ? "Other…" : interaction.kind === "request_item_verdicts" ? "Review decisions" : "Respond",
            style: customQuestion ? "default" as const : "primary" as const,
          },
        ]
      : supportsCallbacks
        ? [
            ...(inlineSelection ? [] : questionActionTokens).map(({ actionId, option }) => ({
              type: "callback" as const,
              actionId,
              label: option.label,
            })),
            ...(telegramPlan?.extraCallbackActions({ inlineSelection, taskUrl }) ?? []),
          ]
        : confirmation || suggestions || connectionDecline
          ? confirmationActionTokens.filter(item => !(checklist || suggestedOptions.length > 1) || item.decision !== "accept").map(({ actionId, decision }) => ({
              type: "callback" as const,
              actionId,
              label:
                decision === "accept"
                  ? (suggestions ? "Create task" : confirmation!.payload.acceptLabel ?? "Accept")
                  : (connectionDecline ? "Not now" : suggestions ? "Dismiss" : confirmation!.payload.rejectLabel ?? "Reject"),
              style:
                decision === "accept"
                  ? ("primary" as const)
                  : (connectionDecline || suggestions ? "default" as const : "danger" as const),
            }))
          : taskUrl
            ? [
                {
                  type: "link" as const,
                  label:
                    interaction.kind === "request_decision_view"
                      ? "Open interactive review in Paperclip"
                      : interaction.kind === "request_item_verdicts"
                        ? "Review decisions in Paperclip"
                        : interaction.kind === "request_confirmation"
                          ? "Review in Paperclip"
                          : "Open in Paperclip",
                  url: taskUrl,
                },
              ]
            : [];
    if (connectionDecline && taskUrl) actions.unshift({ type: "link", label: "Review connection", url: taskUrl });
    if (suggestions && taskUrl) actions.push({ type: "link", label: "Revise in Paperclip", url: taskUrl });
    const selectionPayload: SafeExternalChatCard["selection"] = suggestions && suggestedOptions.length > 1
      ? {
          actionId: confirmationActionTokens.find(item => item.decision === "accept")!.actionId,
          label: "Select tasks to create", multiple: true, submitLabel: "Create selected",
          ...(paginationTokens ?? {}),
          options: suggestedOptions.map(({ actionId, option }) => ({ actionId, label: option.label, ...(option.description ? { description: option.description } : {}) })),
        }
      : checklist
        ? {
            actionId: confirmationActionTokens.find(item => item.decision === "accept")!.actionId,
            label: "Select checks", multiple: true, submitLabel: checklist.payload.acceptLabel ?? "Save checks",
            ...(paginationTokens ?? {}),
            options: checklistOptions.map(({ actionId, option }) => ({ actionId, label: option.label,
              ...(option.description ? { description: option.description } : {}),
              selected: checklist.payload.defaultSelectedOptionIds?.includes(option.id) ?? false })),
          }
        : inlineSelection && supportsCallbacks
          ? {
              actionId: multipleActionId ?? `pcs:${interaction.id}`,
              label: multipleQuestion ? "Choose one or more" : "Choose an answer",
              ...(multipleQuestion ? { multiple: true, submitLabel: "Submit answer" } : {}),
              ...(paginationTokens ?? {}),
              options: questionActionTokens.map(({ actionId, option }) => ({ actionId,
                label: option.label + (interaction.kind === "ask_user_questions" && interaction.payload.questionSet?.questions.find(item => item.id === question.id)?.options?.find(item => item.id === option.id)?.recommended ? " (recommended)" : ""),
                ...(option.description ? { description: option.description } : {}) })),
            }
          : undefined;
    const cardTitle = interaction.kind === "ask_user_questions" && (question ?? telegramPlan?.textQuestion)
      ? (question ?? telegramPlan?.textQuestion)!.prompt
      : presentation.title;
    const teamsPlan = endpoint.provider === "microsoft-teams"
      ? planTeamsInteractionCardFallback({ interaction, requiresBoard, taskUrl, title: cardTitle, body: presentationBody, actions, selection: selectionPayload })
      : null;
    const discordPlan = endpoint.provider === "discord"
      ? planDiscordInteractionCardFallback({ interaction, requiresBoard, taskUrl, title: cardTitle, body: presentationBody, actions, selection: selectionPayload })
      : null;
    const cardExceedsBudget =
      (teamsPlan?.exceedsBudget ?? false) ||
      (discordPlan?.exceedsBudget ?? false);
    const effectiveBody = teamsPlan
      ? teamsPlan.body
      : discordPlan
        ? discordPlan.body
        : presentationBody;
    const effectiveActions = teamsPlan
      ? teamsPlan.actions
      : discordPlan
        ? discordPlan.actions
        : actions;
    const effectiveSelection = teamsPlan
      ? teamsPlan.selection
      : discordPlan
        ? discordPlan.selection
        : selectionPayload;
    const text = [presentation.title, effectiveBody, taskUrl ? `Open the task in Paperclip to respond: ${taskUrl}` : "Open the task in Paperclip to respond."].join("\n\n");
    const payload = projectSafeChatPublication({
      classification: "external",
      source: "issue_interaction",
      text,
      progressState: "waiting_for_input",
      interaction: {
        id: interaction.id,
        card: {
          kind: interaction.kind === "ask_user_questions" ? "question" : interaction.kind === "request_confirmation" ? "confirmation" : "status",
          title: cardTitle,
          body: effectiveBody,
          actions: effectiveActions,
          ...(effectiveSelection ? { selection: effectiveSelection } : {}),
        },
      },
    });
    const rows = await db.transaction(async (tx) => {
      await notifyChatPublicationWork(tx);
      const rows = await tx
        .insert(chatPublications)
        .values({
          companyId: interaction.companyId,
          endpointId: endpoint.id,
          conversationId: conversation.id,
          issueId: interaction.issueId,
          idempotencyKey: `interaction:${interaction.id}:${endpoint.id}`,
          payload,
          state: "pending",
        })
        .onConflictDoNothing()
        .returning();
      const publication = rows[0];
      if (publication && endpoint.provider === "imessage-photon" && nativePhotonInteraction(interaction)) {
        const reference = randomBytes(9).toString("base64url");
        await tx.insert(chatActions).values({ companyId: interaction.companyId, endpointId: endpoint.id, conversationId: conversation.id,
          kind: "photon_interaction", providerActionId: `photon:${reference}`,
          payload: { version: 1, reference, interactionId: interaction.id, publicationId: publication.id, sessionGeneration: conversation.sessionGeneration,
            expiresAt: new Date(publication.createdAt.getTime() + CHAT_QUESTION_ACTION_TOKEN_TTL_MS).toISOString() }, status: "issued" });
      } else if (publication && formDraft && !cardExceedsBudget) {
        await tx.insert(chatActions).values(
          chatQuestionFormActionRecords(formDraft, {
            companyId: interaction.companyId,
            endpointId: endpoint.id,
            conversationId: conversation.id,
            publicationId: publication.id,
          }),
        );
      }
      if (publication && supportsCallbacks && !cardExceedsBudget && multipleQuestion && multipleActionId) {
        await tx.insert(chatActions).values({
          companyId: interaction.companyId, endpointId: endpoint.id, conversationId: conversation.id,
          kind: "question_answer", providerActionId: multipleActionId, status: "issued",
          payload: { version: 1, publicationId: publication.id, interactionId: interaction.id, questionId: multipleQuestion.id,
            selectionOptions: questionActionTokens.map(({ actionId, option }) => ({ value: actionId, optionId: option.id })),
            expiresAt: new Date(publication.createdAt.getTime() + CHAT_QUESTION_ACTION_TOKEN_TTL_MS).toISOString() },
        });
      } else if (publication && !cardExceedsBudget && question && questionActionTokens.length > 0) {
        const expiresAt = new Date(
          publication.createdAt.getTime() + CHAT_QUESTION_ACTION_TOKEN_TTL_MS,
        ).toISOString();
        await tx.insert(chatActions).values(
          questionActionTokens.map(({ actionId, option }) => ({
            companyId: interaction.companyId,
            endpointId: endpoint.id,
            conversationId: conversation.id,
            kind: "question_answer",
            providerActionId: actionId,
            payload: {
              version: 1,
              publicationId: publication.id,
              interactionId: interaction.id,
              questionId: question.id,
              optionId: option.id,
              expiresAt,
            },
            status: "issued",
          })),
        );
      } else if (
        publication &&
        !cardExceedsBudget &&
        (confirmation || suggestions || connectionDecline) &&
        confirmationActionTokens.length > 0
      ) {
        const expiresAt = new Date(
          publication.createdAt.getTime() + CHAT_QUESTION_ACTION_TOKEN_TTL_MS,
        ).toISOString();
        await tx.insert(chatActions).values(
          confirmationActionTokens.map(({ actionId, decision }) => ({
            companyId: interaction.companyId,
            endpointId: endpoint.id,
            conversationId: conversation.id,
            kind: "confirmation_response",
            providerActionId: actionId,
            payload: {
              version: 1,
              publicationId: publication.id,
              interactionId: interaction.id,
              decision,
              ...(suggestions ? { selectionOptions: suggestedOptions.map(({ actionId, option }) => ({ value: actionId, optionId: option.id })) } : {}),
              ...(checklist ? { selectionOptions: checklistOptions.map(({ actionId, option }) => ({ value: actionId, optionId: option.id })) } : {}),
              expiresAt,
            },
            status: "issued",
          })),
        );
      }
      if (publication && endpoint.provider === "discord" && !cardExceedsBudget) {
        const expiresAt = new Date(
          publication.createdAt.getTime() + CHAT_QUESTION_ACTION_TOKEN_TTL_MS,
        ).toISOString();
        const discordControlRows: Array<typeof chatActions.$inferInsert> = [];
        if (discordPaginationTokens) {
          discordControlRows.push(
            {
              companyId: interaction.companyId,
              endpointId: endpoint.id,
              conversationId: conversation.id,
              kind: "discord_card_control",
              providerActionId: discordPaginationTokens.prevActionId,
              status: "issued",
              payload: {
                version: 1,
                control: "page_prev",
                publicationId: publication.id,
                interactionId: interaction.id,
                expiresAt,
              },
            },
            {
              companyId: interaction.companyId,
              endpointId: endpoint.id,
              conversationId: conversation.id,
              kind: "discord_card_control",
              providerActionId: discordPaginationTokens.nextActionId,
              status: "issued",
              payload: {
                version: 1,
                control: "page_next",
                publicationId: publication.id,
                interactionId: interaction.id,
                expiresAt,
              },
            },
          );
        }
        if (effectiveSelection?.multiple) {
          discordControlRows.push({
            companyId: interaction.companyId,
            endpointId: endpoint.id,
            conversationId: conversation.id,
            kind: "discord_card_control",
            providerActionId: discordMultiSelectControlActionId(
              effectiveSelection.actionId,
            ),
            status: "issued",
            payload: {
              version: 1,
              control: "selection_update",
              submitActionId: effectiveSelection.actionId,
              publicationId: publication.id,
              interactionId: interaction.id,
              expiresAt,
            },
          });
        }
        if (discordControlRows.length > 0) {
          await tx.insert(chatActions).values(discordControlRows);
        }
      }
      if (publication && telegramPlan) {
        const expiresAt = new Date(
          publication.createdAt.getTime() + CHAT_QUESTION_ACTION_TOKEN_TTL_MS,
        ).toISOString();
        const multiToggleTokens = multipleQuestion
          ? questionActionTokens.map((item) => item.actionId)
          : checklist
            ? checklistOptions.map((item) => item.actionId)
            : suggestions && suggestedOptions.length > 1
              ? suggestedOptions.map((item) => item.actionId)
              : [];
        const telegramRows = telegramPlan.buildActionRows({
          companyId: interaction.companyId,
          endpointId: endpoint.id,
          conversationId: conversation.id,
          publicationId: publication.id,
          interactionId: interaction.id,
          expiresAt,
          paginationTokens: telegramPaginationTokens,
          multiToggleTokens,
        });
        if (telegramRows.length) {
          await tx.insert(chatActions).values(telegramRows);
        }
      }
      return rows;
    });
    inserted.push(...rows);
  }
  return inserted;
}

/**
 * Settles every delivered question or confirmation card. Providers without a
 * native callback receive the same actionless terminal edit/follow-up as
 * providers with buttons, so an "Open in Paperclip" prompt never remains
 * visibly pending after the authoritative board decision.
 *
 * The terminal publication shares the provider callback idempotency key. If a
 * provider click wins the race, its handler converges on the same row; if the
 * Paperclip UI wins, all still-issued callback tokens expire in this same
 * authoritative resolution transaction.
 */
export async function enqueueTerminalIssueInteractionChatPublications(
  db: ChatPublicationDb,
  interaction: IssueThreadInteraction,
) {
  if (interaction.status === "pending") return [];
  const originals = (
    await db
      .select()
      .from(chatPublications)
      .where(
        and(
          eq(chatPublications.companyId, interaction.companyId),
          eq(chatPublications.issueId, interaction.issueId),
          eq(
            sql<string>`${chatPublications.payload}->>'interactionId'`,
            interaction.id,
          ),
        ),
      )
  ).filter(
    (publication) =>
      publication.idempotencyKey ===
      `interaction:${interaction.id}:${publication.endpointId}`,
  );
  if (originals.length === 0) return [];

  await db
    .update(chatActions)
    .set({
      status: "expired",
      result: { code: "interaction_resolved_elsewhere" },
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(chatActions.companyId, interaction.companyId),
        inArray(chatActions.kind, [
          "photon_interaction",
          "question_answer",
          "question_form_open",
          "question_form_submit",
          "confirmation_response",
          "discord_card_control",
          "telegram_card_control",
          "telegram_reply_question",
          "telegram_reply_prompt",
        ]),
        eq(chatActions.status, "issued"),
        eq(
          sql<string>`${chatActions.payload}->>'interactionId'`,
          interaction.id,
        ),
      ),
    );

  const unsentIds = originals
    .filter(
      (publication) =>
        publication.state === "pending" || publication.state === "retry",
    )
    .map((publication) => publication.id);
  if (unsentIds.length > 0) {
    await db.transaction(async (tx) => {
      await notifyChatPublicationWork(tx);
      return tx
        .update(chatPublications)
        .set({
          state: "cancelled",
          nextAttemptAt: null,
          redactedError: "Interaction was resolved before provider publication",
          updatedAt: new Date(),
        })
        .where(
          and(
            inArray(chatPublications.id, unsentIds),
            inArray(chatPublications.state, ["pending", "retry"]),
          ),
        );
    });
  }

  const originalIds = originals.map((publication) => publication.id);
  // The dispatcher may claim pending -> streaming after the first read but
  // before the cancellation CAS. Re-read every executable original after that
  // CAS so a loser is treated as potentially provider-visible and receives a
  // terminal replacement instead of being decided from the stale snapshot.
  // A published row without a provider id is also potentially visible: that
  // is the durable result of an operator choosing `mark_delivered` after an
  // ambiguous send, so resolution must post a terminal follow-up rather than
  // leaving the external card looking actionable forever.
  const currentOriginals =
    originalIds.length > 0
      ? await db
          .select()
          .from(chatPublications)
          .where(inArray(chatPublications.id, originalIds))
      : [];
  const providerVisibleOriginals = currentOriginals.filter(
    (original) =>
      original.state === "streaming" ||
      original.state === "delivery_unknown" ||
      original.state === "published",
  );
  const planTarget =
    interaction.kind === "request_confirmation" &&
    interaction.payload.target?.type === "issue_document" &&
    interaction.payload.target.issueId === interaction.issueId &&
    interaction.payload.target.key === "plan"
      ? interaction.payload.target
      : null;
  const rejectedPlanNeedsRevision =
    interaction.status === "rejected" && planTarget !== null;
  const resolutionOutcome = (interaction.result as { outcome?: unknown } | null)
    ?.outcome;
  const continuationWakeRequired =
    (interaction.kind === "ask_user_questions" || interaction.kind === "request_confirmation" || interaction.kind === "request_item_verdicts") &&
    interaction.status !== "expired" &&
    resolutionOutcome !== "skipped" &&
    !(
      interaction.kind === "ask_user_questions" &&
      interaction.status === "answered"
    ) &&
    (interaction.continuationPolicy === "wake_assignee" ||
      (interaction.continuationPolicy === "wake_assignee_on_accept" &&
        (interaction.status === "accepted" ||
          interaction.status === "answered")) ||
      rejectedPlanNeedsRevision);
  if (continuationWakeRequired && currentOriginals.length > 0) {
    const issue = await db
      .select({
        assigneeAgentId: issues.assigneeAgentId,
        status: issues.status,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, interaction.companyId),
          eq(issues.id, interaction.issueId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    const requestedByActorType = interaction.resolvedByUserId
      ? "user"
      : interaction.resolvedByAgentId
        ? "agent"
        : "system";
    const requestedByActorId =
      interaction.resolvedByUserId ??
      interaction.resolvedByAgentId ??
      "system:interaction-resolution";
    const wakeBinding = currentOriginals[0]!;
    if (
      issue?.assigneeAgentId &&
      issue.status !== "done" &&
      issue.status !== "cancelled" &&
      !(
        resolutionOutcome === "withdrawn" &&
        interaction.resolvedByAgentId === issue.assigneeAgentId
      )
    ) {
      await db.transaction(async tx => {
        await notifyChatContinuationWork(tx, { companyId: interaction.companyId, issueId: interaction.issueId });
        await tx
          .insert(chatActions)
          .values({
            companyId: interaction.companyId,
            endpointId: wakeBinding.endpointId,
            conversationId: wakeBinding.conversationId,
            kind: "interaction_wakeup",
            providerActionId: `interaction_wakeup:${interaction.id}`,
            payload: {
              version: 1,
              interactionId: interaction.id,
              interactionKind: interaction.kind,
              interactionStatus: interaction.status,
              issueId: interaction.issueId,
              agentId: issue.assigneeAgentId,
              sourceCommentId: interaction.sourceCommentId ?? null,
              sourceRunId: interaction.sourceRunId ?? null,
              requestedByActorType,
              requestedByActorId,
              ...(planTarget
                ? {
                    planReviewInteraction: {
                      id: interaction.id,
                      kind: interaction.kind,
                      status: interaction.status,
                      target: planTarget,
                      acceptedTargetRevision:
                        interaction.status === "accepted" ? planTarget : null,
                      result: interaction.result,
                    },
                  }
                : {}),
              ...(interaction.status === "accepted" && planTarget
                ? {
                    forceFreshSession: true,
                    workspaceRefreshReason: "accepted_plan_confirmation",
                  }
                : {}),
              ...(interaction.resolvedByUserId
                ? { requestedByUserId: interaction.resolvedByUserId }
                : {}),
            },
            status: "issued",
          })
          .onConflictDoNothing();
      });
    }
  }

  const copy = terminalNativeInteractionCopy(interaction);
  if (!copy) return [];
  const inserted: Array<typeof chatPublications.$inferSelect> = [];
  for (const original of providerVisibleOriginals) {
    const card = original.payload.card;
    if (!card) continue;
    const rows = await db.transaction(async (tx) => {
      await notifyChatPublicationWork(tx);
      return tx
        .insert(chatPublications)
        .values({
          companyId: interaction.companyId,
          endpointId: original.endpointId,
          conversationId: original.conversationId,
          issueId: interaction.issueId,
          idempotencyKey: `interaction-resolution:${interaction.id}:${original.endpointId}`,
          payload: projectSafeChatPublication({
            classification: "external",
            source: "issue_interaction",
            text: copy.text,
            interaction: {
              id: interaction.id,
              card: {
                kind: card.kind,
                title: card.title,
                body: copy.body,
                actions: [],
              },
            },
          }),
          state: "pending",
        })
        .onConflictDoNothing()
        .returning();
    });
    inserted.push(...rows);
  }
  return inserted;
}

/** Prevents an unstarted stale question card from being sent after replacement. */
export async function cancelPendingIssueInteractionChatPublications(
  db: ChatPublicationDb,
  input: {
    companyId: string;
    issueId: string;
    interactionIds: readonly string[];
  },
) {
  if (input.interactionIds.length === 0) return [];
  await db
    .update(chatActions)
    .set({
      status: "expired",
      result: { code: "interaction_superseded_before_publication" },
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(chatActions.companyId, input.companyId),
        inArray(chatActions.kind, [
          "question_answer",
          "question_form_open",
          "question_form_submit",
          "confirmation_response",
          "photon_interaction",
          "discord_card_control",
          "telegram_card_control",
          "telegram_reply_question",
          "telegram_reply_prompt",
        ]),
        eq(chatActions.status, "issued"),
        inArray(sql<string>`${chatActions.payload}->>'interactionId'`, [
          ...input.interactionIds,
        ]),
      ),
    );
  return db.transaction(async (tx) => {
    await notifyChatPublicationWork(tx);
    return tx
      .update(chatPublications)
      .set({
        state: "cancelled",
        nextAttemptAt: null,
        redactedError: "Interaction was superseded before publication",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(chatPublications.companyId, input.companyId),
          eq(chatPublications.issueId, input.issueId),
          inArray(chatPublications.state, ["pending", "retry"]),
          inArray(sql<string>`${chatPublications.payload}->>'interactionId'`, [
            ...input.interactionIds,
          ]),
        ),
      )
      .returning();
  });
}
