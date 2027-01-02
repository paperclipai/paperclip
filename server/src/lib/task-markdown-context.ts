export const GROK_CHAT_OFFER_MARKDOWN_KEY = "paperclipGrokChatOfferMarkdown";

export const RENDERED_TASK_MARKDOWN_KEYS = [
  "paperclipTaskMarkdown",
  "paperclipTaskMarkdownAssignment",
  "paperclipTaskMarkdownCompact",
  "paperclipTaskMarkdownAssignmentCompact",
  GROK_CHAT_OFFER_MARKDOWN_KEY,
] as const;

export function hasGrokChatOfferMarkdown(context: Record<string, unknown> | null | undefined): boolean {
  const note = context?.[GROK_CHAT_OFFER_MARKDOWN_KEY];
  return typeof note === "string" && note.trim().length > 0;
}
