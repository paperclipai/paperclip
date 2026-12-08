import {
  asString,
  isPaperclipRecoveryWakePayload,
  joinPromptSections,
  renderTemplate,
  selectInitialCommunicationGuidance,
  selectPaperclipPromptSections,
} from "./server-utils.js";

export interface PaperclipRunPromptInput {
  context: Record<string, unknown>;
  resumedSession: boolean;
  templateData: Record<string, unknown>;
  promptTemplate: string;
  bootstrapPromptTemplate?: string;
  instructionsPrefix?: string;
  runtimeNotes?: string[];
}

export interface PaperclipRunPrompt {
  prompt: string;
  metrics: Record<
    | "promptChars"
    | "instructionsChars"
    | "bootstrapPromptChars"
    | "wakePromptChars"
    | "taskContextChars"
    | "sessionHandoffChars"
    | "runtimeNoteChars"
    | "heartbeatPromptChars",
    number
  >;
}

export function buildPaperclipRunPrompt(input: PaperclipRunPromptInput): PaperclipRunPrompt {
  const { context, resumedSession } = input;
  const sections = selectPaperclipPromptSections(context, {
    resumedSession,
    includeCommunicationGuidance: false,
  });
  const instructionsPrefix = input.instructionsPrefix ?? "";
  const runtimeNotes = input.runtimeNotes ?? [];
  const sessionHandoffNote = asString(context.paperclipSessionHandoffMarkdown, "").trim();
  const bootstrapTemplate = input.bootstrapPromptTemplate ?? "";
  const bootstrapPrompt =
    !resumedSession && bootstrapTemplate.trim().length > 0
      ? renderTemplate(bootstrapTemplate, input.templateData).trim()
      : "";
  const heartbeatPrompt =
    (resumedSession && sections.wakePrompt.length > 0) ||
    isPaperclipRecoveryWakePayload(context.paperclipWake)
      ? ""
      : renderTemplate(input.promptTemplate, input.templateData);
  const prompt = joinPromptSections([
    selectInitialCommunicationGuidance(context, { resumedSession }),
    joinPromptSections([
      instructionsPrefix,
      bootstrapPrompt,
      sections.wakePrompt,
      sections.taskContextNote,
      sessionHandoffNote,
      ...runtimeNotes,
      heartbeatPrompt,
    ]),
  ]);
  return {
    prompt,
    metrics: {
      promptChars: prompt.length,
      instructionsChars: instructionsPrefix.length,
      bootstrapPromptChars: bootstrapPrompt.length,
      wakePromptChars: sections.wakePrompt.length,
      taskContextChars: sections.taskContextNote.length,
      sessionHandoffChars: sessionHandoffNote.length,
      runtimeNoteChars: runtimeNotes.reduce((total, note) => total + note.length, 0),
      heartbeatPromptChars: heartbeatPrompt.length,
    },
  };
}
