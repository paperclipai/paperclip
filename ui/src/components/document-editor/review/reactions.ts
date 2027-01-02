import type { DocumentAnnotationCommentReactionName } from "@paperclipai/shared";

export const REACTION_DISPLAY: Record<DocumentAnnotationCommentReactionName, { emoji: string; label: string }> = {
  thumbs_up: { emoji: "👍", label: "Thumbs up" },
  plus: { emoji: "➕", label: "Plus" },
  heart: { emoji: "❤️", label: "Heart" },
  tada: { emoji: "🎉", label: "Celebrate" },
  eyes: { emoji: "👀", label: "Eyes" },
  smile: { emoji: "😄", label: "Smile" },
  rocket: { emoji: "🚀", label: "Rocket" },
  done: { emoji: "✅", label: "Done" },
  check: { emoji: "✔️", label: "Check" },
  question: { emoji: "❓", label: "Question" },
};
