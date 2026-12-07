/**
 * When the WYSIWYG blockquote shortcut does not fire (e.g. the `> ` prefix is
 * assembled by an edit that Lexical's markdown-shortcut transform doesn't catch,
 * which happens on some browsers/IMEs), MDXEditor exports the paragraph as an
 * *escaped* blockquote — `\> text`. `mdast-util-to-markdown` escapes a leading
 * `>` so a literal paragraph round-trips as text rather than a blockquote.
 *
 * In this product `>` at the start of a line always means "blockquote" (there is
 * no separate literal-`>` affordance and the composer has no blockquote toolbar
 * button), so an escaped `\>` is never the user's intent — it is a silently
 * dropped blockquote. This helper rewrites a leading `\>` back to `>` so the
 * stored markdown renders as the blockquote the user typed.
 *
 * Only a marker at the block-level line start is rewritten. The exporter escapes
 * a `>` exactly where CommonMark would otherwise start a blockquote — the first
 * column of a block, allowing the 0–3 spaces of insignificant indent. Restricting
 * to `^ {0,3}\>` deliberately skips:
 *   - indented code blocks (4+ spaces of indent), whose `\>` is literal content;
 *   - content nested in a blockquote or list, whose lines carry a `>`/`-`/`digit.`
 *     container prefix rather than plain indent.
 *
 * Fenced code blocks are also skipped, including fences nested in blockquote or
 * list containers: their contents are never `\`-escaped by the exporter, and a
 * `\>` inside a code fence is meaningful literal text. Fence tracking follows
 * CommonMark: a closing fence must use the same character as the opening fence,
 * be at least as long, and carry no trailing content (an info string is only
 * allowed on the opening fence).
 */

// An opening fence may follow blockquote/list container markers. Capture the
// whole prefix so the closing scan can preserve that container context.
const FENCE_OPEN_RE =
  /^( {0,3}(?:(?:> ?|(?:[-+*]|\d{1,9}[.)]) +))*)(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^( *)(`{3,}|~{3,})[ \t]*$/;
// A block-level escaped blockquote marker: `\>` at column 0, allowing only the
// 0–3 spaces of insignificant leading indent CommonMark permits before a block.
const ESCAPED_BLOCKQUOTE_RE = /^( {0,3})\\>/;

type ContainerToken = { kind: "quote" } | { kind: "list"; width: number };

// Parse the container prefix captured from an opening fence line into its
// ordered blockquote/list tokens. A list token's width is its marker plus the
// following spaces — the column at which its content starts, and therefore
// the number of spaces a continuation line must carry in its place.
function parseContainerPrefix(prefix: string): ContainerToken[] {
  const containers: ContainerToken[] = [];
  const initialIndent = prefix.length - prefix.trimStart().length;
  for (const match of prefix.matchAll(/> ?|(?:[-+*]|\d{1,9}[.)]) +/g)) {
    if (match[0][0] === ">") {
      containers.push({ kind: "quote" });
    } else {
      const indent = containers.length === 0 ? initialIndent : 0;
      containers.push({ kind: "list", width: indent + match[0].length });
    }
  }

  return containers;
}

// A closing fence must reproduce the opening fence's containers, outermost
// first: a list container is replaced by exactly its continuation width in
// spaces, and a blockquote container by `>` (with at most the usual 0–3
// spaces of indent before it and one optional space after it). This covers
// both nesting orders — `10. >` closes with `    >`, while `> 10.` closes
// with `>     ` — and rejects lines indented beyond the list continuation
// plus 3 spaces, which are not inside the list/quote at all. After all
// containers, the fence itself may carry a further 0–3 spaces of indent.
function isClosingFence(
  line: string,
  containers: readonly ContainerToken[],
  fenceChar: string,
  fenceLen: number,
): boolean {
  let pos = 0;

  for (const container of containers) {
    if (container.kind === "list") {
      if (!line.startsWith(" ".repeat(container.width), pos)) return false;
      pos += container.width;
      continue;
    }

    let indent = 0;
    while (line[pos + indent] === " ") indent += 1;
    if (indent > 3) return false;
    pos += indent;
    if (line[pos] !== ">") return false;
    pos += 1;
    if (line[pos] === " ") pos += 1;
  }

  const closeMatch = FENCE_CLOSE_RE.exec(line.slice(pos));
  if (!closeMatch || closeMatch[1].length > 3) return false;
  const run = closeMatch[2];
  return run[0] === fenceChar && run.length >= fenceLen;
}

export function unescapeBlockquoteMarkers(markdown: string): string {
  if (!markdown.includes("\\>")) return markdown;

  const lines = markdown.split("\n");
  let fenceChar = ""; // "" when not inside a fenced code block
  let fenceLen = 0;
  let fenceContainers: ContainerToken[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (fenceChar) {
      if (isClosingFence(line, fenceContainers, fenceChar, fenceLen)) {
        fenceChar = "";
        fenceLen = 0;
        fenceContainers = [];
      }

      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);

    if (fenceMatch) {
      const prefix = fenceMatch[1];
      const run = fenceMatch[2];
      const char = run[0];
      const rest = fenceMatch[3];

      // A backtick info string may not itself contain a backtick (CommonMark);
      // such a line is not a valid opening fence.
      if (!(char === "`" && rest.includes("`"))) {
        fenceChar = char;
        fenceLen = run.length;
        fenceContainers = parseContainerPrefix(prefix);
        continue;
      }
    }

    if (ESCAPED_BLOCKQUOTE_RE.test(line)) {
      lines[i] = line.replace(ESCAPED_BLOCKQUOTE_RE, "$1>");
    }
  }

  return lines.join("\n");
}
