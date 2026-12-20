// Each fill window is bounded, so one match attempt reads at most a few
// hundred characters, and the body is capped below. A soft line break (one
// newline that does not start a new paragraph, list item, heading or quote)
// stays inside the window, because Markdown shows it as one sentence.
const FILL = String.raw`(?:[^.?\n]|\n(?![ \t]*(?:\n|[-*+#>]|\d+[.)])))`;
const WINDOW = `${FILL}{0,200}`;

const HEADING_ASK =
  /^[ \t]*(?:#{1,6}[ \t]*|\*\*)(?:your (?:decision|call|choice|answer|input|step|turn|action)|decision needed|action needed|over to you)\b/im;

const SENTENCE_ASKS: RegExp[] = [
  /\b(?:tell|let) me (?:which|what|if|whether|how)\b/i,
  new RegExp(String.raw`\bwhich (?:one|option)\b${WINDOW}\b(?:do|would) you\b`, "i"),
  new RegExp(String.raw`\b(?:do|would) you (?:want|like|prefer)\b${WINDOW}\?`, "i"),
  new RegExp(String.raw`\bshould I\b${WINDOW}\?`, "i"),
  /\bplease (?:confirm|choose|decide|pick|approve|reply|answer)\b/i,
  /\b(?:you need to|you have to|you must|needs you to)\s{1,20}(?:run|apply|approve|merge|choose|decide|confirm|reply)\b/i,
];

// Fenced code blocks (``` or ~~~, closed by a fence of the same kind and at
// least the same length, or by the end of the comment), inline code, and
// quoted lines.
const QUOTED_TEXT =
  /^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]{0,3}\1[`~]*[ \t]*$|(?![\s\S]))|`[^`\n]*`|^[ \t]*>.*$/gm;

// A closing ask sits near the start (a heading) or the end (the last
// sentence) of a report. Longer comments keep their head and tail only.
const MAX_SCANNED_CHARS = 20_000;

function scannedPart(text: string): string {
  if (text.length <= MAX_SCANNED_CHARS) return text;
  const half = MAX_SCANNED_CHARS / 2;
  return `${text.slice(0, half)}\n\n${text.slice(-half)}`;
}

export function findUserAskInClosingComment(text: string | null | undefined): string | null {
  if (!text) return null;
  const body = scannedPart(text).replace(QUOTED_TEXT, " ");
  for (const pattern of [HEADING_ASK, ...SENTENCE_ASKS]) {
    const match = body.match(pattern);
    if (match) return match[0].replace(/[#*]/g, "").replace(/\s+/g, " ").trim();
  }
  return null;
}
