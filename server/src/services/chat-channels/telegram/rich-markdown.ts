import { parseMarkdown } from "chat";

type MarkdownNode = {
  type: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

const ESCAPE_FORMULA_OR_DOLLAR =
  /\\[^]|\$\$(?:\\[^]|[^\\$])+\$\$|\$(?!\s)(?:\\.|[^\\$\n])+(?<!\s)\$(?!\d)|\$/g;

function verbatimRanges(node: MarkdownNode, markdown: string): [number, number][] {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  const isBareLink =
    node.type === "link" && start !== undefined && markdown[start] !== "[";
  if (
    start !== undefined &&
    end !== undefined &&
    (isBareLink || ["code", "inlineCode", "html"].includes(node.type))
  ) {
    return [[start, end]];
  }
  return (node.children ?? []).flatMap((child) => verbatimRanges(child, markdown));
}

function escapePriceDollars(markdown: string): string {
  if (!/\$[^]*\$/.test(markdown)) return markdown;
  let result = "";
  let offset = 0;
  for (const [start, end] of [
    ...verbatimRanges(parseMarkdown(markdown), markdown),
    [markdown.length, markdown.length] as const,
  ]) {
    result += markdown
      .slice(offset, start)
      .replace(ESCAPE_FORMULA_OR_DOLLAR, (match) => (match === "$" ? "\\$" : match));
    result += markdown.slice(start, end);
    offset = end;
  }
  return result;
}

function keepParagraphGaps(markdown: string): string {
  if (!/\n[ \t]*\n/.test(markdown)) return markdown;
  const blocks: MarkdownNode[] = parseMarkdown(markdown).children;
  let result = "";
  let offset = 0;
  blocks.forEach((block, index) => {
    const start = block.position?.start.offset;
    if (
      start === undefined ||
      block.type !== "paragraph" ||
      blocks[index - 1]?.type !== "paragraph"
    ) {
      return;
    }
    result += `${markdown.slice(offset, start)}<br>`;
    offset = start;
  });
  return result + markdown.slice(offset);
}

export function formatTelegramRichMessage(richMessage: unknown): unknown {
  if (!richMessage || typeof richMessage !== "object") return richMessage;
  const { markdown } = richMessage as { markdown?: unknown };
  if (typeof markdown !== "string") return richMessage;
  const formatted = keepParagraphGaps(escapePriceDollars(markdown));
  return formatted === markdown ? richMessage : { ...richMessage, markdown: formatted };
}
