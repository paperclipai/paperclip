import { nativeSha256 } from "../native-runtime/canonical.js";
import { createHash } from "node:crypto";
import type {
  AskUserQuestionsInteraction,
  AskUserQuestionsAnswer,
  ConnectionIntentInteraction,
  IssueThreadInteraction,
  RequestCheckboxConfirmationInteraction,
  RequestConfirmationInteraction,
  SuggestTasksInteraction,
} from "@paperclipai/shared";
import { PhotonChatAdapter } from "./adapter.js";
import { PhotonError, photonFailure } from "./cloud.js";
import { projectSafeChatPublicationText } from "../chat-publication-projection.js";

export type NativePhotonInteraction =
  | AskUserQuestionsInteraction
  | RequestConfirmationInteraction
  | RequestCheckboxConfirmationInteraction
  | SuggestTasksInteraction
  | ConnectionIntentInteraction;

export class PhotonAnswerValidationError extends Error {}

export interface PhotonInteractionBinding {
  version: 1;
  reference: string;
  interactionId: string;
  publicationId: string;
  sessionGeneration: number;
  expiresAt: string;
}
export interface PhotonPromptReceipt {
  schema: 1;
  reference: string;
  questionIndex: number;
  publicationId: string;
  promptMessageGuid: string;
  promptMessageGuids?: string[];
  pollMessageGuid?: string;
  options: Record<string, string>;
}
export interface PhotonDraft {
  schema: 1;
  interactionId: string;
  userId: string;
  principalId: string;
  answers: AskUserQuestionsAnswer[];
  decision?: "accept" | "reject";
  reason?: string;
  lastSequence: number;
}
export function nativePhotonInteraction(
  interaction: IssueThreadInteraction,
): interaction is NativePhotonInteraction {
  if (interaction.kind === "ask_user_questions")
    return (
      interaction.payload.questions.length > 0 &&
      interaction.payload.questions.length <= 64
    );
  if (interaction.kind === "request_checkbox_confirmation")
    return (
      interaction.payload.options.length > 0 &&
      interaction.payload.options.length <= 64
    );
  if (interaction.kind === "suggest_tasks")
    return (
      interaction.payload.tasks.length > 0 &&
      interaction.payload.tasks.length <= 64
    );
  if (interaction.kind === "connection_intent") return true;
  return (
    interaction.kind === "request_confirmation" &&
    !interaction.payload.toolAction &&
    !interaction.payload.secretProposal &&
    !interaction.payload.connectionAuthorization
  );
}
export function photonResponseCommand(text: string): {
  command: "answer" | "submit";
  reference: string;
  questionIndex: number;
  value: string;
} | null {
  const match =
    /^\/(answer|submit)\s+([a-zA-Z0-9_-]{8,24})(?:\.(\d{1,2}))?(?:\s+([\s\S]*))?$/i.exec(
      text.trim(),
    );
  if (!match) return null;
  return {
    command: match[1].toLowerCase() as "answer" | "submit",
    reference: match[2],
    questionIndex: Number(match[3] ?? 1) - 1,
    value: match[4]?.trim() ?? "",
  };
}
export function parsePhotonQuestionAnswer(
  interaction: AskUserQuestionsInteraction,
  questionIndex: number,
  value: string,
): AskUserQuestionsAnswer {
  const question = interaction.payload.questions[questionIndex];
  if (!question)
    throw new PhotonAnswerValidationError("That question does not exist");
  if (value.toLowerCase() === "skip") {
    if (question.required !== false)
      throw new PhotonAnswerValidationError("This question requires an answer");
    return { questionId: question.id, optionIds: [] };
  }
  if (!value || value.length > 100_000)
    throw new PhotonAnswerValidationError(
      "Enter a nonempty answer within the task’s length limit",
    );
  const hasSelectableOptions = question.options.some((option) => !option.freeText);
  const numbers =
    /^\d+(?:[ ,]+\d+)*$/.test(value) && hasSelectableOptions
      ? value.split(/[ ,]+/).map(Number)
      : null;
  if (numbers) {
    if (
      new Set(numbers).size !== numbers.length ||
      numbers.some((index) => index < 1 || index > question.options.length)
    )
      throw new PhotonAnswerValidationError(
        "Choose valid option numbers without duplicates",
      );
    if (question.selectionMode === "single" && numbers.length !== 1)
      throw new PhotonAnswerValidationError("Choose one option");
    if (numbers.some((index) => question.options[index - 1].freeText))
      throw new PhotonAnswerValidationError("Write your custom answer as text");
    return {
      questionId: question.id,
      optionIds: numbers.map((index) => question.options[index - 1].id),
    };
  }
  const freeText = question.options.find((option) => option.freeText);
  if (hasSelectableOptions && question.allowOther === false && !freeText)
    throw new PhotonAnswerValidationError(
      "Answer with the option number(s) shown in the prompt",
    );
  return {
    questionId: question.id,
    optionIds: freeText ? [freeText.id] : [],
    otherText: value,
  };
}

export function parsePhotonCheckboxAnswer(
  interaction: RequestCheckboxConfirmationInteraction,
  value: string,
):
  | { decision: "accept"; selectedOptionIds: string[] }
  | { decision: "reject"; reason: string } {
  const trimmed = value.trim();
  if (!trimmed)
    throw new PhotonAnswerValidationError(
      "Choose option numbers separated by commas, or send Reject",
    );
  const rejectMatch = /^reject(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (rejectMatch) {
    return { decision: "reject", reason: rejectMatch[1]?.trim() ?? "" };
  }
  const options = interaction.payload.options;
  let selectedOptionIds: string[];
  if (/^none$/i.test(trimmed)) {
    selectedOptionIds = [];
  } else if (/^\d+(?:[ ,]+\d+)*$/.test(trimmed)) {
    const numbers = trimmed.split(/[ ,]+/).map(Number);
    if (
      new Set(numbers).size !== numbers.length ||
      numbers.some((index) => index < 1 || index > options.length)
    )
      throw new PhotonAnswerValidationError(
        "Choose valid option numbers without duplicates",
      );
    selectedOptionIds = numbers.map((index) => options[index - 1].id);
  } else {
    throw new PhotonAnswerValidationError(
      "Reply with the option numbers separated by commas, or send Reject",
    );
  }
  const minimum = interaction.payload.minSelected ?? 0;
  const maximum = interaction.payload.maxSelected ?? options.length;
  if (selectedOptionIds.length < minimum || selectedOptionIds.length > maximum) {
    const bounds =
      minimum === maximum
        ? `Select exactly ${minimum}`
        : `Select between ${minimum} and ${maximum}`;
    throw new PhotonAnswerValidationError(
      `That selection was not saved. ${bounds} checks`,
    );
  }
  return { decision: "accept", selectedOptionIds };
}

export function parsePhotonSuggestTasksAnswer(
  interaction: SuggestTasksInteraction,
  value: string,
):
  | { decision: "accept"; selectedClientKeys: string[] }
  | { decision: "reject"; reason: string } {
  const trimmed = value.trim();
  if (!trimmed)
    throw new PhotonAnswerValidationError(
      "Choose task numbers to create, Accept for all, or Dismiss",
    );
  const rejectMatch = /^(?:dismiss|reject)(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (rejectMatch) {
    return { decision: "reject", reason: rejectMatch[1]?.trim() ?? "" };
  }
  const tasks = interaction.payload.tasks;
  if (/^(?:accept|all)$/i.test(trimmed)) {
    return {
      decision: "accept",
      selectedClientKeys: tasks.map((task) => task.clientKey),
    };
  }
  if (/^\d+(?:[ ,]+\d+)*$/.test(trimmed)) {
    const numbers = trimmed.split(/[ ,]+/).map(Number);
    if (
      new Set(numbers).size !== numbers.length ||
      numbers.some((index) => index < 1 || index > tasks.length)
    )
      throw new PhotonAnswerValidationError(
        "Choose valid task numbers without duplicates",
      );
    return {
      decision: "accept",
      selectedClientKeys: numbers.map((index) => tasks[index - 1].clientKey),
    };
  }
  throw new PhotonAnswerValidationError(
    "Reply with task numbers separated by commas, Accept to create all, or Dismiss",
  );
}

export function parsePhotonConnectionIntentAnswer(
  value: string,
): { decision: "reject" } {
  const trimmed = value.trim();
  if (/^(?:not\s+now|reject|decline|dismiss|no)$/i.test(trimmed)) {
    return { decision: "reject" };
  }
  throw new PhotonAnswerValidationError(
    "Review and approve connections in Paperclip, or send Not now to decline without granting access",
  );
}
export function photonAnswersMatch(
  interaction: AskUserQuestionsInteraction,
  result: unknown,
): boolean {
  if (!result || typeof result !== "object") return false;
  const record = result as {
    code?: unknown;
    interactionId?: unknown;
    answersSha256?: unknown;
  };
  return (
    record.code === "photon_question_answered" &&
    record.interactionId === interaction.id &&
    record.answersSha256 === nativeSha256(interaction.result?.answers)
  );
}

/** Prompt and poll receipts persist independently, before the outbox is settled.
 * A vote arriving before this binding is finalized must wait for this record. */
export async function publishPhotonPrompt(input: {
  adapter: PhotonChatAdapter;
  threadId: string;
  binding: PhotonInteractionBinding;
  interaction: NativePhotonInteraction;
  questionIndex: number;
  taskUrl?: string | null;
  retryUnknown?: boolean;
  assertCurrent(): Promise<void>;
}): Promise<PhotonPromptReceipt> {
  const { adapter, binding, interaction, questionIndex, assertCurrent } = input;
  const key = `prompt:${binding.reference}:${questionIndex}`;
  const digest = nativeSha256({
    binding,
    threadId: input.threadId,
    kind: interaction.kind,
    payload: interaction.payload,
    questionIndex,
    taskUrl: input.taskUrl ?? null,
  });
  await adapter.state.update<{ digest: string }>(
    `${key}:identity`,
    (current) => {
      if (current && current.digest !== digest)
        throw new PhotonError(
          "rejected",
          "Photon prompt changed after preparation",
        );
      return current ?? { digest };
    },
  );
  const existing = await adapter.state.read<PhotonPromptReceipt>(key);
  if (existing) {
    for (const guid of existing.promptMessageGuids ?? [
      existing.promptMessageGuid,
    ])
      await adapter.state.update<PhotonPromptReceipt>(
        `prompt-message:${guid}`,
        (current) => current ?? existing,
      );
    if (existing.pollMessageGuid)
      await adapter.state.update<PhotonPromptReceipt>(
        `poll-message:${existing.pollMessageGuid}`,
        (current) => current ?? existing,
      );
    return existing;
  }
  const question =
    interaction.kind === "ask_user_questions"
      ? interaction.payload.questions[questionIndex]
      : null;
  if (interaction.kind === "ask_user_questions" && !question)
    throw new PhotonAnswerValidationError("Photon question index is invalid");
  const reference = `${binding.reference}.${questionIndex + 1}`;
  const questionSetQuestion =
    interaction.kind === "ask_user_questions" && question
      ? interaction.payload.questionSet?.questions.find(
          (item) => item.id === question.id,
        )
      : undefined;
  let title: string;
  let choices: Array<{ id: string; label: string; displayLine: string }> = [];
  let nativePoll = false;
  const textParts: string[] = [];

  if (interaction.kind === "ask_user_questions" && question) {
    title =
      projectSafeChatPublicationText(question.prompt).trim() || "Input needed";
    textParts.push(title);
    if (question.helpText) {
      const help = projectSafeChatPublicationText(question.helpText).trim();
      if (help) textParts.push(help);
    }
    choices = question.options.flatMap((option, index) => {
      if (option.freeText) return [];
      const baseLabel =
        projectSafeChatPublicationText(option.label).trim() ||
        `Choice ${index + 1}`;
      const isRecommended = Boolean(
        questionSetQuestion?.options?.find((item) => item.id === option.id)
          ?.recommended,
      );
      const label =
        isRecommended && !/\(recommended\)\s*$/i.test(baseLabel)
          ? `${baseLabel} (recommended)`
          : baseLabel;
      const description = option.description
        ? projectSafeChatPublicationText(option.description).trim()
        : "";
      return [
        {
          id: option.id,
          label,
          displayLine: description
            ? `${index + 1}. ${label} — ${description}`
            : `${index + 1}. ${label}`,
        },
      ];
    });
    const allowsCustomText =
      question.allowOther !== false ||
      question.options.some((option) => option.freeText);
    nativePoll =
      question.selectionMode === "single" &&
      !allowsCustomText &&
      choices.length >= 2 &&
      choices.length <= 10;
    if (choices.length > 0) {
      textParts.push(...choices.map((choice) => choice.displayLine));
    }
    if (choices.length === 0) {
      textParts.push(
        `Reply to this message, or send /answer ${reference} <your answer>.`,
      );
    } else if (question.selectionMode === "multi") {
      textParts.push(
        `Reply to this message, or send /answer ${reference} <numbers separated by commas>.`,
      );
    } else {
      textParts.push(
        `Reply to this message, or send /answer ${reference} <answer>.`,
      );
    }
    if (choices.length > 0 && allowsCustomText) {
      textParts.push("Or reply with your own custom answer.");
    }
    if (question.required === false) {
      textParts.push(`Optional: /answer ${reference} skip`);
    }
    if (interaction.payload.questions.length > 1) {
      textParts.push(
        `Answers are saved for you. Finish with /submit ${binding.reference}.`,
      );
    }
  } else if (interaction.kind === "request_confirmation") {
    title =
      projectSafeChatPublicationText(interaction.payload.prompt).trim() ||
      "Input needed";
    textParts.push(title);
    if (interaction.payload.detailsMarkdown) {
      const details = projectSafeChatPublicationText(
        interaction.payload.detailsMarkdown,
      ).trim();
      if (details) textParts.push(details);
    }
    const acceptLabel = projectSafeChatPublicationText(
      interaction.payload.acceptLabel ?? "Accept",
    ).trim() || "Accept";
    const rejectLabel = projectSafeChatPublicationText(
      interaction.payload.rejectLabel ?? "Reject",
    ).trim() || "Reject";
    choices = [
      { id: "accept", label: acceptLabel, displayLine: `1. ${acceptLabel}` },
      { id: "reject", label: rejectLabel, displayLine: `2. ${rejectLabel}` },
    ];
    nativePoll = true;
    textParts.push(...choices.map((choice) => choice.displayLine));
    textParts.push(
      `Reply to this message, or send /answer ${reference} <answer>.`,
    );
    if (interaction.payload.rejectRequiresReason) {
      textParts.push("To reject, send Reject followed by your reason.");
    }
  } else if (interaction.kind === "request_checkbox_confirmation") {
    title =
      projectSafeChatPublicationText(interaction.payload.prompt).trim() ||
      "Checklist confirmation";
    textParts.push(title);
    if (interaction.payload.detailsMarkdown) {
      const details = projectSafeChatPublicationText(
        interaction.payload.detailsMarkdown,
      ).trim();
      if (details) textParts.push(details);
    }
    const defaults = new Set(interaction.payload.defaultSelectedOptionIds ?? []);
    const minimum = interaction.payload.minSelected ?? 0;
    const maximum =
      interaction.payload.maxSelected ?? interaction.payload.options.length;
    if (minimum > 0 || maximum < interaction.payload.options.length) {
      textParts.push(
        minimum === maximum
          ? `Select exactly ${minimum} ${minimum === 1 ? "check" : "checks"}.`
          : `Select between ${minimum} and ${maximum} checks.`,
      );
    }
    choices = interaction.payload.options.map((option, index) => {
      const label =
        projectSafeChatPublicationText(option.label).trim() ||
        `Check ${index + 1}`;
      const suffix = defaults.has(option.id) ? " [checked]" : "";
      const description = option.description
        ? projectSafeChatPublicationText(option.description).trim()
        : "";
      return {
        id: option.id,
        label,
        displayLine: description
          ? `${index + 1}. ${label}${suffix} — ${description}`
          : `${index + 1}. ${label}${suffix}`,
      };
    });
    textParts.push(...choices.map((choice) => choice.displayLine));
    textParts.push(
      `Reply to this message, or send /answer ${reference} <numbers separated by commas>${minimum === 0 ? ", none," : ""} or Reject${interaction.payload.rejectRequiresReason ? " <reason>" : ""}.`,
    );
  } else if (interaction.kind === "suggest_tasks") {
    const taskCount = interaction.payload.tasks.length;
    title = taskCount === 1 ? "Suggested task" : "Suggested tasks";
    textParts.push(title);
    choices = interaction.payload.tasks.map((task, index) => {
      const label =
        projectSafeChatPublicationText(task.title).trim() ||
        `Task ${index + 1}`;
      const description = task.description
        ? projectSafeChatPublicationText(task.description).trim()
        : "";
      return {
        id: task.clientKey,
        label,
        displayLine: description
          ? `${index + 1}. ${label} — ${description}`
          : `${index + 1}. ${label}`,
      };
    });
    textParts.push(...choices.map((choice) => choice.displayLine));
    textParts.push(
      `Reply to this message, or send /answer ${reference} <numbers separated by commas> to create selected, Accept to create all, or Dismiss.`,
    );
  } else if (interaction.kind === "connection_intent") {
    const agentName =
      projectSafeChatPublicationText(
        interaction.payload.requestingAgentName,
      ).trim() || "An agent";
    const serviceName =
      projectSafeChatPublicationText(interaction.payload.serviceName).trim() ||
      "a service";
    title = `${agentName} requested access to ${serviceName}`;
    textParts.push(title);
    textParts.push(
      input.taskUrl
        ? `Review connection in Paperclip: ${input.taskUrl}`
        : "Review and approve this connection in Paperclip.",
    );
    textParts.push(
      `To decline without granting access, reply Not now or send /answer ${reference} Not now.`,
    );
  } else {
    throw new PhotonAnswerValidationError("Unsupported Photon interaction");
  }

  if (input.taskUrl && interaction.kind !== "connection_intent") {
    textParts.push(`Open this Paperclip task: ${input.taskUrl}`);
  }
  const text = textParts.filter(Boolean).join("\n\n");
  const prompt = await adapter.publish(
    input.threadId,
    `${binding.publicationId}:question:${questionIndex}`,
    { markdown: text },
    { assertCurrent, retryUnknown: input.retryUnknown },
  );
  const receipt: PhotonPromptReceipt = {
    schema: 1,
    reference: binding.reference,
    publicationId: binding.publicationId,
    questionIndex,
    promptMessageGuid: prompt.id,
    promptMessageGuids: prompt.messageIds,
    options: {},
  };
  if (nativePoll) {
    const stateKey = `poll:${binding.publicationId}:${questionIndex}`;
    type PollSend = {
      schema: 1;
      phase: "prepared" | "creating" | "created";
      receipt?: {
        pollMessageGuid: string;
        options: Array<{ optionIdentifier: string; text: string }>;
      };
    };
    let saved = await adapter.state.read<PollSend>(stateKey);
    if (saved?.phase === "creating" && !input.retryUnknown)
      throw new PhotonError(
        "delivery_unknown",
        "Photon poll creation is unknown; reconcile this publication before retrying",
      );
    if (!saved || saved.phase !== "created") {
      await assertCurrent();
      await adapter.state.update<PollSend>(stateKey, (current) => {
        if (current?.phase === "creating" && !input.retryUnknown)
          throw new PhotonAnswerValidationError("Photon poll already claimed");
        return { schema: 1, phase: "creating" };
      });
      const poll = await adapter.withClient(client => client.polls
        .create(
          adapter.decodeThreadId(input.threadId).chatGuid,
          title,
          choices.map((choice) => choice.label),
          {
            clientMessageId: createHash("sha256")
              .update(`${adapter.state.scope.endpointId}:${stateKey}`)
              .digest("hex"),
          },
        )
        .catch(async (error) => {
          const failure = photonFailure(error, true);
          if (failure.code !== "delivery_unknown")
            await adapter.state.update<PollSend>(stateKey, () => ({
              schema: 1,
              phase: "prepared",
            }));
          throw failure;
        }));
      if (
        !poll.pollMessageGuid ||
        poll.options.length !== choices.length ||
        new Set(poll.options.map((option) => option.optionIdentifier)).size !==
          choices.length ||
        poll.options.some(
          (option, index) =>
            !option.optionIdentifier ||
            option.text.trim() !== choices[index].label.trim(),
        )
      )
        throw new PhotonError(
          "delivery_unknown",
          "Photon returned an incomplete poll receipt",
        );
      saved = await adapter.state.update<PollSend>(stateKey, () => ({
        schema: 1,
        phase: "created",
        receipt: {
          pollMessageGuid: poll.pollMessageGuid,
          options: poll.options.map((option) => ({
            optionIdentifier: option.optionIdentifier,
            text: option.text,
          })),
        },
      }));
    }
    receipt.pollMessageGuid = saved.receipt!.pollMessageGuid;
    // Creation response preserves requested option order; labels/titles are never a lookup key.
    receipt.options = Object.fromEntries(
      saved.receipt!.options.map((option, index) => [
        option.optionIdentifier,
        choices[index].id,
      ]),
    );
  }
  await adapter.state.update<PhotonPromptReceipt>(
    key,
    (current) => current ?? receipt,
  );
  for (const guid of prompt.messageIds)
    await adapter.state.update<PhotonPromptReceipt>(
      `prompt-message:${guid}`,
      (current) => current ?? receipt,
    );
  if (receipt.pollMessageGuid)
    await adapter.state.update<PhotonPromptReceipt>(
      `poll-message:${receipt.pollMessageGuid}`,
      (current) => current ?? receipt,
    );
  return receipt;
}
