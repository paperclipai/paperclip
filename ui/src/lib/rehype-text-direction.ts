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

export function detectTextDirection(text: string): TextDirection | null {
  for (const character of text) {
    if (!STRONG_CHARACTER.test(character)) continue;
    return RTL_CHARACTER.test(character) ? "rtl" : "ltr";
  }
  return null;
}

function firstStrongDirection(node: DirectionNode): TextDirection | null {
  if (node.type === "text") return detectTextDirection(node.value ?? "");
  if (node.tagName && DIRECTION_NEUTRAL_TAGS.has(node.tagName)) return null;
  for (const child of node.children ?? []) {
    const direction = firstStrongDirection(child);
    if (direction) return direction;
  }
  return null;
}

export function rehypeTextDirection() {
  return (tree: DirectionNode) => {
    const visit = (node: DirectionNode, inherited: TextDirection) => {
      if (node.tagName && DIRECTION_NEUTRAL_TAGS.has(node.tagName)) return;
      let current = inherited;
      if (node.tagName && DIRECTION_BLOCK_TAGS.has(node.tagName)) {
        const detected = firstStrongDirection(node);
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
