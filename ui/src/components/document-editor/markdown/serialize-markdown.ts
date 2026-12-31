import { DOMSerializer, type Mark, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { BlockContent, List, ListItem, PhrasingContent, RootContent } from "mdast";
import { gfmToMarkdown } from "mdast-util-gfm";
import { toMarkdown, type Join, type Options, type Handle } from "mdast-util-to-markdown";
import { unescapeIntrawordUnderscores } from "@/lib/underscore-markdown";
import { formatChipDate } from "../schema/inline-nodes";
import { formatBlockFormatComment, parseBlockFormatComment } from "./format-comments";
import { encodeHtmlAttribute } from "./html-tags";

const MARK_ORDER = [
  "link",
  "highlight",
  "textColor",
  "underline",
  "superscript",
  "subscript",
  "bold",
  "italic",
  "strike",
  "code",
];
const BARE_URL = /^https?:\/\/[^\s<>()[\]*_~`|\\]*[A-Za-z0-9/#=&-]$/;

type InlineItem = { node: ProseMirrorNode; marks: Mark[]; text: string | null };

const html = (value: string): { type: "html"; value: string } => ({ type: "html", value });

function collectInline(parent: ProseMirrorNode, breaksAsHtml: boolean): InlineItem[] {
  const items: InlineItem[] = [];
  parent.forEach((node) => {
    items.push({
      node,
      marks: [...node.marks].sort((left, right) => MARK_ORDER.indexOf(left.type.name) - MARK_ORDER.indexOf(right.type.name)),
      text: node.isText ? node.text ?? "" : null,
    });
  });
  if (breaksAsHtml) return items;
  const isBreak = (item: InlineItem | undefined) => item?.node.type.name === "hardBreak";
  const isCode = (item: InlineItem) => item.marks.some((mark) => mark.type.name === "code");
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    if (item.text === null || isCode(item)) continue;
    const before = items[index - 1];
    const after = items[index + 1];
    if (!before || isBreak(before)) item.text = item.text.replace(/^[ \t]+/, "");
    if (!after || isBreak(after)) item.text = item.text.replace(/[ \t]+$/, "");
  }
  const kept = items.filter((item) => item.text !== "");
  kept.forEach((item, index) => {
    if (isBreak(item) && item.node.attrs.soft && isBreak(kept[index - 1])) {
      item.node = item.node.type.create({ soft: false }, null, item.node.marks);
    }
  });
  while (isBreak(kept.at(-1))) kept.pop();
  while (isBreak(kept[0])) kept.shift();
  return kept;
}

function atomToPhrasing(node: ProseMirrorNode, breaksAsHtml: boolean): PhrasingContent[] {
  const { attrs } = node;
  switch (node.type.name) {
    case "hardBreak":
      if (breaksAsHtml) return [html("<br>")];
      return attrs.soft ? [{ type: "text", value: "\n" }] : [{ type: "break" }];
    case "mentionChip":
      return [{ type: "link", url: attrs.href, children: [{ type: "text", value: attrs.label }] }];
    case "image":
      if (attrs.width || attrs.align) return [html(imageHtml(attrs))];
      return [{ type: "image", url: attrs.src, alt: attrs.alt, title: attrs.title }];
    case "footnoteReference":
      return [{ type: "footnoteReference", identifier: attrs.identifier, label: attrs.identifier }];
    case "dateChip":
      return [
        html(`<time datetime="${encodeHtmlAttribute(attrs.date)}">`),
        { type: "text", value: attrs.label ?? formatChipDate(attrs.date) },
        html("</time>"),
      ];
    case "dropdownChip":
      return [
        html(`<span data-dropdown="${encodeHtmlAttribute(attrs.options.join("|"))}">`),
        { type: "text", value: attrs.value },
        html("</span>"),
      ];
    case "rawInline":
      return [html(attrs.source)];
    default:
      return [];
  }
}

function imageHtml(attrs: Record<string, any>): string {
  const fields = [
    `src="${encodeHtmlAttribute(attrs.src)}"`,
    attrs.alt ? `alt="${encodeHtmlAttribute(attrs.alt)}"` : null,
    attrs.title ? `title="${encodeHtmlAttribute(attrs.title)}"` : null,
    attrs.width ? `width="${encodeHtmlAttribute(String(attrs.width))}"` : null,
    attrs.align ? `data-align="${attrs.align}"` : null,
  ];
  return `<img ${fields.filter(Boolean).join(" ")}>`;
}

function videoHtml(attrs: Record<string, any>): string {
  const fields = [
    `src="${encodeHtmlAttribute(attrs.src)}"`,
    attrs.title ? `title="${encodeHtmlAttribute(attrs.title)}"` : null,
    attrs.width ? `width="${encodeHtmlAttribute(String(attrs.width))}"` : null,
    attrs.align ? `data-align="${attrs.align}"` : null,
    "controls",
  ];
  return `<video ${fields.filter(Boolean).join(" ")}></video>`;
}

function wrapMark(mark: Mark, children: PhrasingContent[]): PhrasingContent[] {
  const { name } = mark.type;
  const tag = (open: string, close: string) => [html(open), ...children, html(close)];
  switch (name) {
    case "link":
      return [{ type: "link", url: mark.attrs.href ?? "", title: mark.attrs.title ?? null, children: children as any }];
    case "underline":
      return tag("<u>", "</u>");
    case "superscript":
      return tag("<sup>", "</sup>");
    case "subscript":
      return tag("<sub>", "</sub>");
    case "highlight":
      return tag(mark.attrs.color === "yellow" ? "<mark>" : `<mark data-color="${mark.attrs.color}">`, "</mark>");
    case "textColor":
      return tag(`<span data-color="${mark.attrs.color}">`, "</span>");
    case "bold":
      return wrapAttention("strong", children);
    case "italic":
      return wrapAttention("emphasis", children);
    case "strike":
      return wrapAttention("delete", children);
    default:
      return children;
  }
}

function wrapAttention(type: "strong" | "emphasis" | "delete", children: PhrasingContent[]): PhrasingContent[] {
  const inner = [...children];
  const leading: PhrasingContent[] = [];
  const trailing: PhrasingContent[] = [];
  const isBreak = (node: PhrasingContent | undefined) => node?.type === "break" || (node?.type === "html" && node.value === "<br>");
  while (inner.length > 0) {
    const first = inner[0]!;
    const space = first.type === "text" ? first.value.match(/^\s+/)?.[0] : undefined;
    if (!isBreak(first) && !space && !(first.type === "text" && !first.value)) break;
    if (isBreak(first)) leading.push(first);
    else if (space) leading.push({ type: "text", value: space });
    const rest = first.type === "text" ? first.value.slice(space?.length ?? 0) : "";
    if (rest) inner[0] = { type: "text", value: rest };
    else inner.shift();
  }
  while (inner.length > 0) {
    const last = inner.at(-1)!;
    const space = last.type === "text" ? last.value.match(/\s+$/)?.[0] : undefined;
    if (!isBreak(last) && !space && !(last.type === "text" && !last.value)) break;
    if (isBreak(last)) trailing.unshift(last);
    else if (space) trailing.unshift({ type: "text", value: space });
    const rest = last.type === "text" ? last.value.slice(0, last.value.length - (space?.length ?? 0)) : "";
    if (rest) inner[inner.length - 1] = { type: "text", value: rest };
    else inner.pop();
  }
  return [...leading, ...(inner.length > 0 ? [{ type, children: inner } as PhrasingContent] : []), ...trailing];
}

function groupInline(items: InlineItem[], breaksAsHtml: boolean): PhrasingContent[] {
  const output: PhrasingContent[] = [];
  for (let index = 0; index < items.length; ) {
    const item = items[index]!;
    const outer = item.marks.filter((mark) => mark.type.name !== "code");
    if (outer.length === 0) {
      if (item.text === null) {
        output.push(...atomToPhrasing(item.node, breaksAsHtml));
      } else if (item.marks.length > 0) {
        let value = item.text;
        while (items[index + 1]?.text != null && items[index + 1]!.marks.length === 1 && items[index + 1]!.marks[0]!.type.name === "code") {
          index += 1;
          value += items[index]!.text;
        }
        output.push({ type: "inlineCode", value });
      } else {
        output.push({ type: "text", value: item.text });
      }
      index += 1;
      continue;
    }
    let best = outer[0]!;
    let bestEnd = index;
    for (const mark of outer) {
      let end = index + 1;
      while (end < items.length && items[end]!.marks.some((candidate) => candidate.eq(mark))) end += 1;
      if (end > bestEnd) {
        best = mark;
        bestEnd = end;
      }
    }
    const inner = items
      .slice(index, bestEnd)
      .map((entry) => ({ ...entry, marks: entry.marks.filter((mark) => !mark.eq(best)) }));
    output.push(...wrapMark(best, groupInline(inner, breaksAsHtml)));
    index = bestEnd;
  }
  return output.reduce<PhrasingContent[]>((merged, node) => {
    const previous = merged.at(-1);
    if (node.type === "text" && previous?.type === "text") {
      merged[merged.length - 1] = { type: "text", value: previous.value + node.value };
    } else {
      merged.push(node);
    }
    return merged;
  }, []);
}

function inlineToPhrasing(parent: ProseMirrorNode, breaksAsHtml = false): PhrasingContent[] {
  return groupInline(collectInline(parent, breaksAsHtml), breaksAsHtml);
}

function isEmptyParagraph(node: ProseMirrorNode): boolean {
  return node.type.name === "paragraph" && inlineToPhrasing(node).every((child) => child.type === "text" && !child.value.trim());
}

function childrenToBlocks(parent: ProseMirrorNode): RootContent[] {
  const blocks: RootContent[] = [];
  parent.forEach((child) => blocks.push(...blockToMdast(child)));
  return blocks;
}

function listToMdast(node: ProseMirrorNode): List {
  const items: ListItem[] = [];
  node.forEach((item) => {
    const children = childrenToBlocks(item) as BlockContent[];
    const hasAdjacentText = children.some(
      (child, index) => index > 0 && child.type !== "list" && child.type !== "code",
    );
    const isEmptyTask = typeof item.attrs.checked === "boolean" && isEmptyParagraph(item.firstChild!);
    if (isEmptyTask) children.unshift({ type: "paragraph", children: [html(item.attrs.checked ? "[x]" : "[ ]")] });
    items.push({
      type: "listItem",
      checked: isEmptyTask ? null : item.attrs.checked ?? null,
      spread: Boolean(node.attrs.spread) || hasAdjacentText,
      children,
    });
  });
  const ordered = node.type.name === "orderedList";
  return {
    type: "list",
    ordered,
    start: ordered ? node.attrs.start ?? 1 : null,
    spread: Boolean(node.attrs.spread),
    children: items,
    data: { marker: node.attrs.marker } as List["data"],
  };
}

function toggleToMdast(node: ProseMirrorNode): RootContent[] {
  const summary = node.firstChild!;
  const container = document.createElement("summary");
  container.append(DOMSerializer.fromSchema(node.type.schema).serializeFragment(summary.content));
  const body: RootContent[] = [];
  node.forEach((child, _offset, index) => {
    if (index > 0) body.push(...blockToMdast(child));
  });
  return [html(`<details>\n<summary>${container.innerHTML}</summary>`), ...body, html("</details>")];
}

function canUseMarkdownTable(table: ProseMirrorNode): boolean {
  let supported = true;
  const alignments: unknown[] = [];
  table.forEach((row, _offset, rowIndex) => {
    row.forEach((cell, _cellOffset, column) => {
      const { align, colspan, rowspan, colwidth, color } = cell.attrs;
      if (rowIndex === 0) alignments[column] = align;
      if (
        colspan > 1
        || rowspan > 1
        || colwidth
        || color
        || align !== alignments[column]
        || (cell.type.name === "tableHeader") !== (rowIndex === 0)
      ) {
        supported = false;
      }
    });
  });
  return supported;
}

function tableToHtml(table: ProseMirrorNode): string {
  const serializer = DOMSerializer.fromSchema(table.type.schema);
  const rows: string[] = [];
  table.forEach((row) => {
    const cells: string[] = [];
    row.forEach((cell) => {
      const { align, colspan, rowspan, colwidth, color } = cell.attrs;
      const tag = cell.type.name === "tableHeader" ? "th" : "td";
      const container = document.createElement(tag);
      container.append(serializer.serializeFragment(cell.firstChild!.content));
      const fields = [
        align ? ` align="${align}"` : "",
        color ? ` data-color="${color}"` : "",
        colspan > 1 ? ` colspan="${colspan}"` : "",
        rowspan > 1 ? ` rowspan="${rowspan}"` : "",
        colwidth ? ` colwidth="${colwidth.join(",")}"` : "",
      ];
      cells.push(`<${tag}${fields.join("")}>${container.innerHTML}</${tag}>`);
    });
    rows.push(`<tr>${cells.join("")}</tr>`);
  });
  return `<table>\n${rows.join("\n")}\n</table>`;
}

function tableToMdast(table: ProseMirrorNode): RootContent {
  if (!canUseMarkdownTable(table)) return html(tableToHtml(table));
  const align: ("left" | "right" | "center" | null)[] = [];
  const rows: { type: "tableRow"; children: { type: "tableCell"; children: PhrasingContent[] }[] }[] = [];
  table.forEach((row, _offset, rowIndex) => {
    const cells: { type: "tableCell"; children: PhrasingContent[] }[] = [];
    row.forEach((cell) => {
      if (rowIndex === 0) align.push(cell.attrs.align);
      cells.push({ type: "tableCell", children: inlineToPhrasing(cell.firstChild!, true) });
    });
    rows.push({ type: "tableRow", children: cells });
  });
  return { type: "table", align, children: rows as never };
}

function blockToMdast(node: ProseMirrorNode): RootContent[] {
  const withFormat = (block: RootContent): RootContent[] => {
    const comment = formatBlockFormatComment(node.attrs);
    return comment ? [html(comment), block] : [block];
  };
  switch (node.type.name) {
    case "paragraph":
      return isEmptyParagraph(node) ? [] : withFormat({ type: "paragraph", children: inlineToPhrasing(node) });
    case "heading":
      return withFormat({ type: "heading", depth: node.attrs.level, children: inlineToPhrasing(node, true) });
    case "horizontalRule":
      return [{ type: "thematicBreak" }];
    case "codeBlock":
      return [{ type: "code", lang: node.attrs.language || null, meta: node.attrs.meta || null, value: node.textContent }];
    case "blockquote": {
      const children = childrenToBlocks(node);
      if (!node.attrs.callout) return [{ type: "blockquote", children: children as BlockContent[] }];
      const marker = `[!${String(node.attrs.callout).toUpperCase()}]`;
      const [first, ...rest] = children;
      const body =
        first?.type === "paragraph"
          ? [{ ...first, children: [html(`${marker}\n`), ...first.children] }, ...rest]
          : [{ type: "paragraph", children: [html(marker)] }, ...children];
      return [{ type: "blockquote", children: body as BlockContent[] }];
    }
    case "bulletList":
    case "orderedList":
    case "taskList":
      return [listToMdast(node)];
    case "table":
      return [tableToMdast(node)];
    case "toggle":
      return toggleToMdast(node);
    case "footnoteDefinition":
      return [
        {
          type: "footnoteDefinition",
          identifier: node.attrs.identifier,
          label: node.attrs.identifier,
          children: childrenToBlocks(node) as BlockContent[],
        },
      ];
    case "tableOfContents":
      return [html("<!-- toc -->")];
    case "rawBlock":
      return [html(node.attrs.source)];
    case "video":
      return [html(videoHtml(node.attrs))];
    default:
      return node.isTextblock ? [{ type: "paragraph", children: inlineToPhrasing(node) }] : childrenToBlocks(node);
  }
}

const joinFormatComment: Join = (left) =>
  left.type === "html" && parseBlockFormatComment(left.value) ? 0 : undefined;

const joinEmptyNestedItem: Join = (left, right, parent) =>
  parent.type === "listItem" && left.type === "paragraph" && right.type === "list" && right.children[0]?.children.length === 0
    ? 1
    : undefined;

const joinTightContent: Join = (left, right, parent) =>
  parent.type === "listItem" && !parent.spread && left.type === "paragraph" && right.type !== "list" && right.type !== "code"
    ? 1
    : undefined;

const tableHandler: Handle = (node, _parent, state, info) => {
  const rows = node.children.map((row: any) => {
    const cells = row.children.map((cell: any) => {
      const exit = state.enter("tableCell" as never);
      const exitPhrasing = state.enter("phrasing");
      const content = state.containerPhrasing(cell, { ...info, before: "|", after: "|" });
      exitPhrasing();
      exit();
      return content
        .replace(/\r?\n/g, " ")
        .replace(/\\\|/g, "|")
        .replace(/\|/g, "\\|")
        .trim();
    });
    return `| ${cells.join(" | ")} |`;
  });
  const delimiter = node.align.map((align: string | null) =>
    align === "center" ? ":---:" : align === "right" ? "---:" : align === "left" ? ":---" : "---",
  );
  rows.splice(1, 0, `| ${delimiter.join(" | ")} |`);
  return rows.join("\n");
};

const isPunctuation = (character: string) => /[\p{P}\p{S}]/u.test(character);
const canTouch = (inside: string, outside: string) =>
  !isPunctuation(inside) || !outside || /\s/.test(outside) || isPunctuation(outside);

const strikeHandler: Handle & { peek?: Handle } = (node, _parent, state, info) => {
  const exit = state.enter("strikethrough" as never);
  const value = state.containerPhrasing(node, { ...info, before: "~", after: "~" });
  exit();
  const [first = "", last = ""] = [[...value][0], [...value].at(-1)];
  return canTouch(first, info.before) && canTouch(last, info.after) ? `~~${value}~~` : `<del>${value}</del>`;
};
strikeHandler.peek = () => "~";

const defaultLinkText = (node: any): string | null =>
  node.children.length === 1 && node.children[0].type === "text" ? node.children[0].value : null;

function isBareLink(node: any): boolean {
  const text = defaultLinkText(node);
  if (!text || node.title) return false;
  return (BARE_URL.test(text) && node.url === text)
    || (/^www\.[A-Za-z0-9-]+\.[^\s<>()[\]*_~`|\\]*[A-Za-z0-9/]$/.test(text) && node.url === `http://${text}`)
    || (/^[A-Za-z0-9.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(text) && node.url === `mailto:${text}`);
}

function serializerOptions(blocks: RootContent[]): Options {
  let bullet: Options["bullet"];
  let bulletOrdered: Options["bulletOrdered"];
  const visit = (nodes: readonly RootContent[]) => {
    for (const node of nodes) {
      if (node.type === "list") {
        const marker = (node.data as { marker?: string } | undefined)?.marker;
        if (node.ordered) bulletOrdered ??= marker === ")" ? ")" : ".";
        else if (marker === "*" || marker === "+" || marker === "-") bullet ??= marker;
      }
      if ("children" in node) visit(node.children as RootContent[]);
    }
  };
  visit(blocks);
  return {
    bullet: bullet ?? "-",
    bulletOther: bullet === "*" ? "-" : "*",
    bulletOrdered: bulletOrdered ?? ".",
    emphasis: "*",
    strong: "*",
    fence: "`",
    fences: true,
    rule: "-",
    listItemIndent: "one",
    incrementListMarker: true,
    resourceLink: true,
    join: [joinFormatComment, joinTightContent, joinEmptyNestedItem],
    extensions: [gfmToMarkdown()],
    handlers: {
      table: tableHandler,
      link: linkHandler,
      delete: strikeHandler,
    },
  };
}

const linkHandler: Handle & { peek?: Handle } = (node, _parent, state, info) => {
  if (isBareLink(node)) return defaultLinkText(node)!;
  const exit = state.enter("link");
  const exitLabel = state.enter("label");
  const tracker = state.createTracker(info);
  let value = tracker.move("[");
  value += tracker.move(state.containerPhrasing(node, { before: value, after: "](", ...tracker.current() }));
  value += tracker.move("](");
  exitLabel();
  const needsBrackets = !node.url || /[\0- \u007F]/.test(node.url);
  const exitDestination = state.enter(needsBrackets ? "destinationLiteral" : "destinationRaw");
  const url = state.safe(node.url, { before: value, after: needsBrackets ? ">" : ")", ...tracker.current() });
  value += tracker.move(needsBrackets ? `<${url}>` : url);
  exitDestination();
  if (node.title) {
    const exitTitle = state.enter("titleQuote");
    value += tracker.move(` "${state.safe(node.title, { before: '"', after: '"', ...tracker.current() })}"`);
    exitTitle();
  }
  value += tracker.move(")");
  exit();
  return value;
};
linkHandler.peek = (node) => (isBareLink(node) ? defaultLinkText(node)!.charAt(0) : "[");

export function serializeBlock(node: ProseMirrorNode): string {
  const blocks = blockToMdast(node);
  if (blocks.length === 0) return "";
  const markdown = toMarkdown({ type: "root", children: blocks }, serializerOptions(blocks));
  return unescapeIntrawordUnderscores(markdown.replace(/\n+$/, ""));
}

