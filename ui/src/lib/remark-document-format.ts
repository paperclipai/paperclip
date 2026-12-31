import {
  isTableOfContentsComment,
  parseBlockFormatComment,
} from "@/components/document-editor/markdown/format-comments";
import { findClosingTag, parseHtmlTag, type HtmlTag } from "@/components/document-editor/markdown/html-tags";
import {
  CALLOUT_KINDS,
  CELL_COLORS,
  HIGHLIGHT_COLORS,
  TEXT_COLORS,
  isOneOf,
} from "@/components/document-editor/schema/format-options";

interface FormatNode {
  type: string;
  value?: string;
  depth?: number;
  children?: FormatNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}

const CALLOUT = /^\[!([a-z]+)\][ \t]*(?:\n|$)/i;
const DETAILS_OPEN = /^<details(?:\s+open(?:="[^"]*")?)?\s*>/i;
const DETAILS_CLOSE = /^<\/details\s*>$/i;
const SUMMARY = /^\s*<summary\s*>([\s\S]*?)<\/summary\s*>\s*/i;
const TABLE = /^<table[\s>][\s\S]*<\/table\s*>$/i;
const DIMENSION = /^\d{1,5}%?$/;
const PLAIN_TAGS = new Set([
  "a", "b", "br", "code", "del", "em", "i", "img", "mark", "p", "s", "span", "strong", "sub", "sup",
  "table", "tbody", "td", "th", "thead", "time", "tr", "u",
]);

function element(name: string, children: FormatNode[], properties: Record<string, unknown> = {}): FormatNode {
  return { type: "paperclipFormat", children, data: { hName: name, hProperties: properties } };
}

function safeProperties(name: string, attributes: Record<string, string>): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const color = attributes["data-color"];
  if (name === "mark") properties["data-color"] = isOneOf(HIGHLIGHT_COLORS, color) ? color : "yellow";
  if (name === "span" && isOneOf(TEXT_COLORS, color)) properties["data-color"] = color;
  if (name === "td" || name === "th") {
    if (isOneOf(CELL_COLORS, color)) properties["data-color"] = color;
    if (isOneOf(["left", "center", "right"] as const, attributes.align)) properties.align = attributes.align;
    for (const [attribute, property] of [["colspan", "colSpan"], ["rowspan", "rowSpan"]] as const) {
      const span = Number(attributes[attribute]);
      if (Number.isInteger(span) && span > 1 && span <= 1000) properties[property] = span;
    }
  }
  if (name === "a" && attributes.href) properties.href = attributes.href;
  if (name === "img" || name === "video") {
    properties.src = attributes.src;
    if (attributes.title) properties.title = attributes.title;
    if (name === "img") properties.alt = attributes.alt ?? "";
    if (attributes.width && DIMENSION.test(attributes.width)) properties.width = attributes.width;
    if (isOneOf(["left", "center", "right"] as const, attributes["data-align"])) {
      properties["data-align"] = attributes["data-align"];
    }
    if (name === "video") properties.controls = true;
  }
  if (name === "time" && attributes.datetime) properties.dateTime = attributes.datetime;
  return properties;
}

const HIDDEN_TAGS = new Set(["script", "style", "template", "noscript"]);
const TABLE_PARTS = new Set(["TABLE", "TBODY", "THEAD", "TR"]);

function fromDom(parent: Node): FormatNode[] {
  return Array.from(parent.childNodes).flatMap((child): FormatNode[] => {
    if (child.nodeType === Node.TEXT_NODE) {
      const value = child.textContent ?? "";
      return TABLE_PARTS.has(parent.nodeName) && !value.trim() ? [] : [{ type: "text", value }];
    }
    if (child.nodeType !== Node.ELEMENT_NODE) return [];
    const source = child as Element;
    const name = source.tagName.toLowerCase();
    if (HIDDEN_TAGS.has(name)) return [];
    if (!PLAIN_TAGS.has(name)) return fromDom(source);
    const attributes = Object.fromEntries(Array.from(source.attributes, ({ name: key, value }) => [key, value]));
    if (name === "img" && !attributes.src) return [];
    const properties = safeProperties(name, attributes);
    return [element(name, fromDom(source), chipProperties(name, attributes) ?? properties)];
  });
}

function parseHtml(html: string): FormatNode[] {
  const parsed = document.implementation.createHTMLDocument("");
  parsed.body.innerHTML = html;
  return fromDom(parsed.body);
}

function chipProperties(name: string, attributes: Record<string, string>): Record<string, unknown> | null {
  if (name === "span" && attributes["data-dropdown"]) return { className: ["document-chip"] };
  if (name === "time" && attributes.datetime) return { className: ["document-chip"], dateTime: attributes.datetime };
  return null;
}

function inlineElement(tag: HtmlTag, inner: FormatNode[]): FormatNode | null {
  const chip = chipProperties(tag.name, tag.attributes);
  if (chip) return element(tag.name, inner, chip);
  if (tag.name === "u" || tag.name === "sub" || tag.name === "sup" || tag.name === "mark") {
    return element(tag.name, inner, safeProperties(tag.name, tag.attributes));
  }
  if (tag.name === "span" && isOneOf(TEXT_COLORS, tag.attributes["data-color"])) {
    return element("span", inner, safeProperties("span", tag.attributes));
  }
  return null;
}

function mediaElement(tag: HtmlTag | null): FormatNode | null {
  if (!tag || tag.closing || !tag.attributes.src || (tag.name !== "img" && tag.name !== "video")) return null;
  return element(tag.name, [], safeProperties(tag.name, tag.attributes));
}

function headingText(node: FormatNode): string {
  return node.value ?? node.children?.map(headingText).join("") ?? "";
}

function tableOfContents(headings: readonly FormatNode[]): FormatNode {
  const top = Math.min(...headings.map(({ depth }) => depth ?? 1));
  return element("ul", headings.map((heading) =>
    element("li", [{ type: "text", value: headingText(heading) }], {
      "data-indent": (heading.depth ?? 1) > top ? String((heading.depth ?? 1) - top) : undefined,
    })), { className: ["document-contents"] });
}

function readCallout(node: FormatNode) {
  const paragraph = node.children?.[0];
  const text = paragraph?.type === "paragraph" ? paragraph.children?.[0] : undefined;
  const marker = text?.type === "text" ? text.value?.match(CALLOUT) : null;
  const kind = marker?.[1]!.toLowerCase();
  if (!marker || !isOneOf(CALLOUT_KINDS, kind)) return;
  text!.value = text!.value!.slice(marker[0].length);
  if (!text!.value) paragraph!.children!.shift();
  if (paragraph!.children!.length === 0) node.children!.shift();
  node.data = { ...node.data, hProperties: { ...node.data?.hProperties, "data-callout": kind } };
}

function readDetails(nodes: readonly FormatNode[], index: number): { node: FormatNode; last: number } | null {
  const source = nodes[index]!.value!.trim();
  const open = source.match(DETAILS_OPEN);
  if (!open) return null;
  let inner = source.slice(open[0].length);
  let last = index;
  if (/<\/details\s*>$/i.test(inner)) {
    inner = inner.replace(/<\/details\s*>$/i, "");
  } else {
    let depth = 1;
    for (let cursor = index + 1; cursor < nodes.length && depth > 0; cursor += 1) {
      const value = nodes[cursor]!.type === "html" ? nodes[cursor]!.value!.trim() : "";
      if (DETAILS_CLOSE.test(value)) {
        depth -= 1;
        last = cursor;
      } else if (DETAILS_OPEN.test(value) && !/<\/details\s*>$/i.test(value)) {
        depth += 1;
      }
    }
    if (depth > 0) return null;
  }
  if (/<\/?details/i.test(inner)) return null;
  const summary = inner.match(SUMMARY);
  const rest = inner.slice(summary?.[0].length ?? 0).trim();
  return {
    node: element("details", [
      element("summary", parseHtml(summary?.[1]?.trim() ?? "Details")),
      ...(rest ? [element("p", parseHtml(rest))] : []),
      ...nodes.slice(index + 1, Math.max(last, index + 1)),
    ]),
    last,
  };
}

export function remarkDocumentFormat() {
  return (tree: FormatNode) => {
    const headings: FormatNode[] = [];
    const collect = (node: FormatNode) => {
      if (node.type === "heading") headings.push(node);
      node.children?.forEach(collect);
    };
    let hasCollected = false;

    const visit = (parent: FormatNode) => {
      const nodes = parent.children;
      if (!nodes) return;
      if (parent.type === "blockquote") readCallout(parent);
      const output: FormatNode[] = [];
      const children = parent.children!;
      for (let index = 0; index < children.length; index += 1) {
        const node = children[index]!;
        if (node.type !== "html" || !node.value) {
          output.push(node);
          continue;
        }
        const source = node.value.trim();
        const format = parseBlockFormatComment(source);
        const next = children[index + 1];
        if (format && next && (next.type === "paragraph" || next.type === "heading")) {
          next.data = {
            ...next.data,
            hProperties: {
              ...next.data?.hProperties,
              ...(format.align ? { "data-align": format.align } : {}),
              ...(format.lineSpacing ? { "data-line-spacing": format.lineSpacing } : {}),
              ...(format.spaceBefore ? { "data-space-before": "" } : {}),
              ...(format.spaceAfter ? { "data-space-after": "" } : {}),
              ...(format.indent ? { "data-indent": String(format.indent) } : {}),
            },
          };
          continue;
        }
        if (isTableOfContentsComment(source)) {
          if (!hasCollected) collect(tree);
          hasCollected = true;
          if (headings.length > 0) output.push(tableOfContents(headings));
          continue;
        }
        const details = readDetails(children, index);
        if (details) {
          output.push(details.node);
          index = details.last;
          continue;
        }
        if (TABLE.test(source)) {
          output.push(...parseHtml(source));
          continue;
        }
        const tag = parseHtmlTag(source);
        const media = mediaElement(tag);
        if (media) {
          output.push(media);
          const close = next?.type === "html" ? parseHtmlTag(next.value ?? "") : null;
          if (close?.closing && close.name === tag!.name) index += 1;
          continue;
        }
        if (tag?.name === "br") {
          output.push({ type: "break" });
          continue;
        }
        const close = tag && !tag.closing ? findClosingTag(children, index, tag.name) : -1;
        const wrapped = close > index ? inlineElement(tag!, children.slice(index + 1, close)) : null;
        if (wrapped) {
          output.push(wrapped);
          index = close;
          continue;
        }
        output.push(node);
      }
      parent.children = output;
      output.forEach(visit);
    };
    visit(tree);
  };
}
