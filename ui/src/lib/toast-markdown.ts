const PROTECT_OPEN = "\uE000";
const PROTECT_CLOSE = "\uE001";
const SERVER_SNIPPET_CUTOFF = 120;

function sliceCodePoints(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, max).join("");
}

function collectReferenceDefinitions(markdown: string): Set<string> {
  const defined = new Set<string>();
  const refDefPattern = /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*\S/gm;
  for (const match of markdown.matchAll(refDefPattern)) {
    const label = match[1]?.trim().toLowerCase().replace(/\s+/g, " ");
    if (label) defined.add(label);
  }
  return defined;
}

function stripUnclosedTrailingSyntax(text: string): string {
  const protectedSpans: string[] = [];
  const protect = (span: string) =>
    `${PROTECT_OPEN}${protectedSpans.push(span) - 1}${PROTECT_CLOSE}`;

  let result = text
    .replace(new RegExp(`[${PROTECT_OPEN}${PROTECT_CLOSE}]`, "g"), "")
    // Protect complete fenced code blocks and complete inline code spans so
    // literal markdown characters inside code are never stripped.
    .replace(/^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]{0,3}\1[ \t]*(?=\n|$)/gm, protect)
    .replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, protect);

  // Drop an empty dangling opening code fence right at the cutoff.
  result = result.replace(/\n?[ \t]{0,3}(?:`{3,}|~{3,})[^\n]*$/, (match) => {
    const before = result.slice(0, result.length - match.length);
    const fenceCount = (before.match(/^[ \t]{0,3}(?:`{3,}|~{3,})/gm) ?? []).length;
    return fenceCount % 2 === 0 ? "" : match;
  });

  // Clean unclosed trailing syntax only when outside an open fenced code block.
  const fenceCount = (result.match(/^[ \t]{0,3}(?:`{3,}|~{3,})/gm) ?? []).length;
  if (fenceCount % 2 === 0) {
    // Drop a partial 1-2 character fence remnant on a trailing new line (e.g. `\n`` `).
    result = result.replace(/\n[ \t]{0,3}(?:`{1,2}|~{1,2})[ \t]*$/, "");

    // Replace an incomplete trailing inline link or image: `[label](https://...` -> `label`.
    result = result.replace(/!?\[([^\]\n]*)\]\([^)\n]*$/, "$1");
    // Replace an incomplete trailing reference link: `[label][ref` -> `label`.
    result = result.replace(/!?\[([^\]\n]*)\]\[[^\]\n]*$/, "$1");

    const lastNewline = result.lastIndexOf("\n");
    const head = lastNewline >= 0 ? result.slice(0, lastNewline + 1) : "";
    let tail = lastNewline >= 0 ? result.slice(lastNewline + 1) : result;

    // Unclosed inline code backtick on the final line (complete code spans are protected above).
    const singleBackticks = (tail.match(/(?<!`)`(?!`)/g) ?? []).length;
    if (singleBackticks % 2 === 1) {
      const lastTick = tail.lastIndexOf("`");
      tail = tail.slice(0, lastTick) + tail.slice(lastTick + 1);
    }

    // Unclosed double-character emphasis markers (** / ~~) on the final line.
    // Only strip when the trailing marker is a left-flanking opener (not inside a glob/path or operator).
    for (const marker of ["**", "~~"] as const) {
      const escaped = marker === "**" ? "\\*\\*" : "~~";
      const count = (tail.match(new RegExp(escaped, "g")) ?? []).length;
      if (count % 2 === 1) {
        const idx = tail.lastIndexOf(marker);
        const charBefore = idx > 0 ? tail[idx - 1] : "";
        const charAfter = tail[idx + marker.length] ?? "";
        const isLeftFlankingOpener =
          Boolean(charAfter) && !/\s/.test(charAfter) && !/[\w/]/.test(charBefore);
        if (isLeftFlankingOpener) {
          tail = tail.slice(0, idx) + tail.slice(idx + marker.length);
        }
      }
    }

    result = head + tail;
  }

  const restored = result.replace(
    new RegExp(`${PROTECT_OPEN}(\\d+)${PROTECT_CLOSE}`, "g"),
    (_match, index: string) => protectedSpans[Number(index)] ?? "",
  );

  return restored.trimEnd();
}

function resolveMissingReferenceLinks(markdown: string): string {
  const defined = collectReferenceDefinitions(markdown);
  const protectedSpans: string[] = [];
  const protect = (span: string) =>
    `${PROTECT_OPEN}${protectedSpans.push(span) - 1}${PROTECT_CLOSE}`;

  let cleaned = markdown
    .replace(new RegExp(`[${PROTECT_OPEN}${PROTECT_CLOSE}]`, "g"), "")
    // Protect fenced code blocks and inline code spans from link replacement.
    .replace(/^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]{0,3}\1[^\n]*|$)/gm, protect)
    .replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, protect);

  // Replace reference links `[label][ref]` or collapsed `[label][]` whose definition is missing.
  cleaned = cleaned.replace(
    /(!?)\[([^\]\n]+)\]\[([^\]\n]*)\]/g,
    (match, _bang: string, label: string, ref: string) => {
      const lookup = (ref || label).trim().toLowerCase().replace(/\s+/g, " ");
      if (defined.has(lookup)) return match;
      return label;
    },
  );

  return cleaned.replace(
    new RegExp(`${PROTECT_OPEN}(\\d+)${PROTECT_CLOSE}`, "g"),
    (_match, index: string) => protectedSpans[Number(index)] ?? "",
  );
}

/**
 * Prepare a bounded markdown preview for toast notifications.
 * Cleans up reference links whose definitions were lost to server-side truncation
 * and repairs unclosed trailing markdown syntax only when truncation occurred or
 * could have occurred upstream.
 */
export function prepareToastMarkdown(markdown: string, maxLength = 240): string {
  const rawLength = Array.from(markdown).length;
  const trimmed = markdown.trim();
  if (!trimmed) return "";

  const resolved = resolveMissingReferenceLinks(trimmed);
  const chars = Array.from(resolved);
  const couldBeTruncatedUpstream =
    rawLength >= Math.min(maxLength, SERVER_SNIPPET_CUTOFF);

  if (chars.length <= maxLength) {
    return couldBeTruncatedUpstream ? stripUnclosedTrailingSyntax(resolved) : resolved;
  }

  const sliced = sliceCodePoints(resolved, Math.max(1, maxLength - 1));
  const cleaned = stripUnclosedTrailingSyntax(sliced);
  return `${cleaned}\u2026`;
}
