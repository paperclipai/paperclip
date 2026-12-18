const LINK_TARGET = /\]\(\s*<?([^\s)>]+)/g;
const HTTP_URL = /^https?:\/\//i;
const WHITESPACE = /\s/;

function isLineTerminator(char: string) {
  return char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029";
}

function hasUnsupportedSyntax(text: string) {
  if (text.includes("\r") || text.includes("![") || text.includes("][")) return true;
  let lineStart = true;
  let indentedFromLineStart = false;
  let openAngle = -1;
  let nextCloseBracket = -1;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (lineStart) {
      if (text.startsWith("---\n", index) || text.startsWith("+++\n", index)) return true;
      indentedFromLineStart = true;
    }
    lineStart = isLineTerminator(char);
    if (char === "<") {
      if (openAngle < 0) openAngle = index;
    } else if (char === ">") {
      if (openAngle >= 0 && openAngle < index - 1) return true;
      openAngle = -1;
    }
    if (WHITESPACE.test(char)) continue;
    if (indentedFromLineStart && char === "[") {
      if (nextCloseBracket <= index) {
        const found = text.indexOf("]", index + 1);
        nextCloseBracket = found < 0 ? text.length : found;
      }
      if (nextCloseBracket > index + 1 && text[nextCloseBracket + 1] === ":") return true;
    }
    indentedFromLineStart = false;
  }
  return false;
}

export function canEditMarkdown(text: string) {
  if (!text.trim() || hasUnsupportedSyntax(text)) return false;
  for (const link of text.matchAll(LINK_TARGET)) {
    if (!HTTP_URL.test(link[1] ?? "")) return false;
  }
  return true;
}
