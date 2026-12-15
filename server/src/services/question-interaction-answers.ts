import type { AskUserQuestionsAnswer, AskUserQuestionsPayload, IssueThreadInteraction, PaperclipQuestionSetPayload } from "@paperclipai/shared";
import { parsePaperclipQuestionResponse, type PaperclipQuestionResponse } from "../vendor/paperclip-runner/index.js";
import { isAppQuestionCardKey } from "./mcp-elicitation.js";
import { validateQuestionPatterns } from "./question-pattern-validation.js";

/** A card that relays a native runtime's or an app's question: its answer goes back in that runtime's own shape. */
export function isRuntimeQuestionCard(payload: AskUserQuestionsPayload, idempotencyKey?: string | null) {
  return Boolean(payload.runtimeRequestId || isAppQuestionCardKey(idempotencyKey) || idempotencyKey?.startsWith("paperclip-runner-question:"));
}

export function pendingReviewQuestionPayload(payload: AskUserQuestionsPayload, idempotencyKey?: string | null) {
  if (isRuntimeQuestionCard(payload, idempotencyKey)) return payload;
  const canonical = new Map(payload.questionSet?.questions.map(question => [question.id, question]));
  return {
    ...payload,
    questions: payload.questions.map(question => {
      const source = canonical.get(question.id);
      const allowOther = source ? source.customAnswer?.enabled !== false : question.allowOther !== false;
      return { ...question, allowOther };
    }),
    ...(payload.questionSet ? { questionSet: {
      ...payload.questionSet,
      questions: payload.questionSet.questions.map(question =>
        question.answerMode === "text" || question.customAnswer ? question : {
          ...question, customAnswer: { enabled: true as const },
        }),
    } } : {}),
  };
}

export function presentReviewQuestion(interaction: IssueThreadInteraction): IssueThreadInteraction {
  if (interaction.kind !== "ask_user_questions" || interaction.status !== "pending") return interaction;
  return { ...interaction, payload: pendingReviewQuestionPayload(interaction.payload, interaction.idempotencyKey) };
}

export interface QuestionAnswerOptions {
  /** Accept a note beside the one option of a single-select answer. Never for a runtime's own question. */
  noteWithChoice?: boolean;
}

function prepareQuestionInteractionAnswers(
  questionSet: PaperclipQuestionSetPayload,
  answers: readonly AskUserQuestionsAnswer[],
  storageQuestions: AskUserQuestionsPayload["questions"],
  options: QuestionAnswerOptions = {},
) {
  const notes = new Map<string, string>();
  const answerByQuestionId = new Map(answers.map((answer) => [answer.questionId, answer]));
  const response: PaperclipQuestionResponse = {
    schema: "paperclip.question_response.v1",
    answers: {},
  };
  for (const question of questionSet.questions) {
    const answer = answerByQuestionId.get(question.id);
    if (!answer) continue;
    if (question.answerMode === "text") {
      response.answers[question.id] = {
        ...(answer.otherText !== undefined && answer.otherText !== null
          ? { text: answer.otherText }
          : {}),
      };
    } else {
      const customOptionId = storageQuestions.find((entry) => entry.id === question.id)
        ?.options.find((option) => option.freeText)?.id ?? null;
      const selectedOptionIds = answer.optionIds.filter((optionId) => optionId !== customOptionId);
      const note = answer.otherText?.trim() ? answer.otherText : null;
      // A Paperclip card may take a note with its one choice ("I'll send footage" + the link). The portable contract
      // keeps single-select to one value, because native runtimes have one slot for it, so the note is checked here.
      if (options.noteWithChoice && note && question.answerMode === "single_select" && selectedOptionIds.length === 1) {
        notes.set(question.id, note);
        response.answers[question.id] = { selectedOptionIds };
        continue;
      }
      response.answers[question.id] = {
        selectedOptionIds,
        ...(answer.otherText !== undefined && answer.otherText !== null
          ? { customText: answer.otherText }
          : {}),
      };
    }
  }
  // Historical dual forms may offer a written answer only in storage. Keep
  // that pending answer path usable; new creation rejects this mismatch.
  const answerableQuestionSet = {
    ...questionSet,
    questions: questionSet.questions.map((question) => {
      const storage = storageQuestions.find((entry) => entry.id === question.id);
      if (question.answerMode !== "text" && !question.customAnswer
        && (storage?.allowOther === true || storage?.options.some((option) => option.freeText))) {
        return { ...question, customAnswer: { enabled: true as const } };
      }
      return question;
    }),
  };
  // The portable parser uses JavaScript regexes. Validate all other fields
  // there, but run pattern matching only in a bounded, isolated worker.
  const withoutPatterns = {
    ...answerableQuestionSet,
    questions: answerableQuestionSet.questions.map((question) => {
      if (!question.textValidation) return question;
      const { pattern: _pattern, ...textValidation } = question.textValidation;
      return { ...question, textValidation };
    }),
  };
  const parsed = parsePaperclipQuestionResponse(withoutPatterns, response);
  for (const [questionId, note] of notes) {
    if (answerableQuestionSet.questions.find((question) => question.id === questionId)?.customAnswer?.enabled !== true) {
      throw new Error(`/response/answers/${questionId}/customText: custom answers are not enabled for this question`);
    }
    if (note.length > 100_000) throw new Error(`/response/answers/${questionId}/customText: must be at most 100000 characters`);
    parsed.answers[questionId] = { ...parsed.answers[questionId], customText: note };
  }
  const checks = answerableQuestionSet.questions.flatMap((question) => {
    const pattern = question.textValidation?.pattern;
    const answer = parsed.answers[question.id];
    const text = question.answerMode === "text" ? answer?.text : answer?.customText;
    return pattern !== undefined && text !== undefined ? [{ questionId: question.id, pattern, text }] : [];
  });
  return { parsed, checks };
}

/** Validate untrusted answers before persistence, including bounded patterns. */
export async function parseQuestionInteractionAnswers(
  questionSet: PaperclipQuestionSetPayload,
  answers: readonly AskUserQuestionsAnswer[],
  storageQuestions: AskUserQuestionsPayload["questions"],
  options: QuestionAnswerOptions = {},
): Promise<PaperclipQuestionResponse> {
  const { parsed, checks } = prepareQuestionInteractionAnswers(questionSet, answers, storageQuestions, options);
  await validateQuestionPatterns(checks);
  return parsed;
}

/** Saved answers already passed pattern validation; delivery must not depend on worker capacity. */
export function parseSavedQuestionInteractionAnswers(
  questionSet: PaperclipQuestionSetPayload,
  answers: readonly AskUserQuestionsAnswer[],
  storageQuestions: AskUserQuestionsPayload["questions"],
): PaperclipQuestionResponse {
  return prepareQuestionInteractionAnswers(questionSet, answers, storageQuestions).parsed;
}
