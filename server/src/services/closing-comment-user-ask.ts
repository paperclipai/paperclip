const HEADING_ASK =
  /^[ \t]*(?:#{1,6}[ \t]*|\*\*)(?:your (?:decision|call|choice|answer|input|step|turn|action)|decision needed|action needed|over to you)\b/im;

const SENTENCE_ASKS: RegExp[] = [
  /\b(?:tell|let) me (?:which|what|if|whether|how)\b/i,
  /\bwhich (?:one|option)\b[^.\n?]*\b(?:do|would) you\b/i,
  /\b(?:do|would) you (?:want|like|prefer)\b[^.\n]*\?/i,
  /\bshould I\b[^.\n]*\?/i,
  /\bplease (?:confirm|choose|decide|pick|approve|reply|answer)\b/i,
  /\b(?:you need to|you have to|you must|needs you to)\s+(?:run|apply|approve|merge|choose|decide|confirm|reply)\b/i,
];

const QUOTED_TEXT = /```[\s\S]*?```|`[^`\n]*`|^[ \t]*>.*$/gm;

export function findUserAskInClosingComment(text: string | null | undefined): string | null {
  if (!text) return null;
  const body = text.replace(QUOTED_TEXT, " ");
  for (const pattern of [HEADING_ASK, ...SENTENCE_ASKS]) {
    const match = body.match(pattern);
    if (match) return match[0].replace(/[#*]/g, "").trim();
  }
  return null;
}
