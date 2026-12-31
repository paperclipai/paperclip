import {
  projectMarkdownToText,
  type DocumentAnnotationComment,
  type DocumentAnnotationThreadWithComments,
  type DocumentQuestion,
  type DocumentSuggestionPatch,
} from "@paperclipai/shared";

export interface SuggestionSummary {
  verb: "Add" | "Delete" | "Replace" | "Format";
  before: string;
  after: string;
}

function plain(markdown: string): string {
  return projectMarkdownToText(markdown).text.trim();
}

export function summarizeSuggestion(patch: DocumentSuggestionPatch): SuggestionSummary {
  const before = plain(patch.original);
  const after = plain(patch.replacement);
  if (before === after) return { verb: "Format", before: before || patch.original.trim(), after: patch.replacement.trim() };
  if (!before) return { verb: "Add", before, after };
  if (!after) return { verb: "Delete", before, after };
  return { verb: "Replace", before, after };
}

export function threadQuote(thread: DocumentAnnotationThreadWithComments): string | null {
  if (thread.kind === "document") return null;
  if (thread.kind === "suggestion" && thread.suggestion) {
    const { before, after } = summarizeSuggestion(thread.suggestion);
    return before || after;
  }
  return thread.selectedText;
}

export function threadMatches(thread: DocumentAnnotationThreadWithComments, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [
    threadQuote(thread) ?? "",
    thread.suggestion?.replacement ?? "",
    ...thread.comments.map((comment) => comment.body),
  ].some((text) => text.toLowerCase().includes(needle));
}

const ADDRESSED_AGENT = /^\[@[^\]]*\]\(agent:\/\/[^)]*\)\s*/;

export function questionText(body: string): string {
  return body.replace(ADDRESSED_AGENT, "");
}

export interface OpenQuestion extends DocumentQuestion {
  comment: DocumentAnnotationComment;
}

export function openQuestions(
  thread: DocumentAnnotationThreadWithComments,
  unsentCommentIds: ReadonlySet<string> = new Set(),
): OpenQuestion[] {
  const questions = new Map<string, OpenQuestion>();
  for (const comment of thread.comments) {
    if (!comment.askedAgentId || comment.authorType !== "user") continue;
    const { agentId, state } = comment.question ?? { agentId: comment.askedAgentId, state: "working" as const };
    if (state === "answered") {
      questions.delete(agentId);
      continue;
    }
    const shownState = unsentCommentIds.has(comment.id) ? "unsent" : state;
    const key = shownState === "unsent" ? comment.id : agentId;
    questions.delete(key);
    questions.set(key, { comment, agentId, state: shownState });
  }
  return [...questions.values()];
}
