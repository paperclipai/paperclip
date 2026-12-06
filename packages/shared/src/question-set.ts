import type { AskUserQuestionsPayload, PaperclipQuestionSetPayload } from "./types/issue.js";

function syntheticOptionId(existing: readonly string[], preferred: string): string {
  const ids = new Set(existing);
  let candidate = preferred;
  for (let suffix = 2; ids.has(candidate); suffix += 1) candidate = `${preferred}_${suffix}`;
  return candidate;
}

/**
 * New choice questions offer a written "Other" answer unless the author sends
 * `customAnswer: { enabled: false }`; a `customAnswer` with only a label or
 * placeholder names that answer. This runs on untrusted creation input,
 * before validation, so the stored form always states its choice explicitly.
 */
export function applyQuestionSetCreationDefaults(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const questionSet = value as Record<string, unknown>;
  if (!Array.isArray(questionSet.questions)) return value;
  return {
    ...questionSet,
    questions: questionSet.questions.map((question: unknown) => {
      if (!question || typeof question !== "object" || Array.isArray(question)) return question;
      const entry = question as Record<string, unknown>;
      if (entry.answerMode !== "single_select" && entry.answerMode !== "multi_select") return question;
      if (entry.customAnswer === undefined) return { ...entry, customAnswer: { enabled: true } };
      const custom = entry.customAnswer;
      if (!custom || typeof custom !== "object" || Array.isArray(custom)) return question;
      const enabled = (custom as Record<string, unknown>).enabled;
      if (enabled === false) {
        const { customAnswer: _off, ...rest } = entry;
        return rest;
      }
      // A label or placeholder alone names the default answer.
      if (enabled === undefined) return { ...entry, customAnswer: { ...custom, enabled: true } };
      return question;
    }),
  };
}

/** Project a complete canonical form into the legacy storage/answer contract. */
export function questionSetToAskUserQuestionsPayload(
  questionSet: PaperclipQuestionSetPayload,
): AskUserQuestionsPayload {
  return {
    version: 1,
    ...(questionSet.title ? { title: questionSet.title.slice(0, 240) } : {}),
    ...(questionSet.submitLabel ? { submitLabel: questionSet.submitLabel.slice(0, 120) } : {}),
    questionSet,
    questions: questionSet.questions.map((question) => {
      const options = (question.options ?? []).map(({ id, label, description }) => ({
        id, label, ...(description !== undefined ? { description } : {}),
      }));
      const freeTextOption = question.answerMode === "text"
        ? {
            id: "paperclip_text_answer",
            label: question.header || "Type an answer",
            ...(question.textValidation?.inputType
              ? { description: `Expected ${question.textValidation.inputType} input` } : {}),
            freeText: true as const,
          }
        : question.customAnswer?.enabled
          ? {
              id: syntheticOptionId(options.map((option) => option.id), "paperclip_custom_answer"),
              label: question.customAnswer.label || "Other",
              ...(question.customAnswer.placeholder !== undefined
                ? { description: question.customAnswer.placeholder } : {}),
              freeText: true as const,
            }
          : null;
      return {
        id: question.id,
        prompt: question.prompt,
        ...((question.helpText || question.header) ? { helpText: question.helpText ?? question.header } : {}),
        selectionMode: question.answerMode === "multi_select" ? "multi" : "single",
        required: question.required,
        allowOther: freeTextOption !== null,
        options: freeTextOption ? [...options, freeTextOption] : options,
      };
    }),
  };
}


export function onboardingWelcomeQuestionPayload(): AskUserQuestionsPayload {
  return questionSetToAskUserQuestionsPayload({
    schema: "paperclip.question_set.v1",
    submitLabel: "Continue",
    questions: [{
      id: "what_next",
      prompt: "What would you like to do first?",
      answerMode: "single_select",
      required: true,
      options: [
        { id: "interview", label: "Interview me about my goals" },
        { id: "show_capabilities", label: "Tell me what Paperclip can do" },
        { id: "do_task", label: "Help me accomplish a task" },
      ],
    }, {
      id: "task_description",
      prompt: "Describe the task you want help with",
      answerMode: "text",
      required: false,
    }],
  });
}
