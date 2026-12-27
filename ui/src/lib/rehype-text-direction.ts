type DirectionNode = {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: DirectionNode[];
};

export type TextDirection = "ltr" | "rtl";

const DIRECTION_BLOCK_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "blockquote",
  "td",
  "th",
]);
const DIRECTION_NEUTRAL_TAGS = new Set(["pre", "code"]);
const STRONG_CHARACTER = /\p{L}/u;
const RTL_CHARACTER = /[֐-ࣿיִ-﷿ﹰ-ﻼ\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

function wordDirection(word: string): TextDirection | null {
  for (const character of word) {
    if (!STRONG_CHARACTER.test(character)) continue;
    return RTL_CHARACTER.test(character) ? "rtl" : "ltr";
  }
  return null;
}

/**
 * Text that starts with a right-to-left word is right-to-left. Text that starts
 * with a left-to-right word (often a product name) is right-to-left only when
 * most of its words are. A URL or path counts as one word.
 */
export function detectTextDirection(text: string): TextDirection | null {
  let first: TextDirection | null = null;
  let balance = 0;
  for (const word of text.split(/\s+/)) {
    const direction = wordDirection(word);
    if (!direction) continue;
    if (direction === "rtl" && !first) return "rtl";
    first ??= direction;
    balance += direction === "rtl" ? 1 : -1;
  }
  return balance > 0 ? "rtl" : first;
}

function directionText(node: DirectionNode): string {
  if (node.type === "text") return node.value ?? "";
  if (node.tagName && DIRECTION_NEUTRAL_TAGS.has(node.tagName)) return " ";
  const text = (node.children ?? []).map(directionText).join("");
  return node.tagName && DIRECTION_BLOCK_TAGS.has(node.tagName) ? ` ${text} ` : text;
}

export function rehypeTextDirection() {
  return (tree: DirectionNode) => {
    const visit = (node: DirectionNode, inherited: TextDirection) => {
      if (node.tagName && DIRECTION_NEUTRAL_TAGS.has(node.tagName)) return;
      let current = inherited;
      if (node.tagName && DIRECTION_BLOCK_TAGS.has(node.tagName)) {
        const detected = detectTextDirection(directionText(node));
        if (detected && detected !== inherited) {
          node.properties = { ...node.properties, dir: detected };
          current = detected;
        }
      }
      for (const child of node.children ?? []) visit(child, current);
    };
    visit(tree, "ltr");
  };
}
