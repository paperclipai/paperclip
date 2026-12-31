import { DOMParser as ProseMirrorDOMParser, type Mark, type Node as ProseMirrorNode, type Schema } from "@tiptap/pm/model";
import type { AlignType, BlockContent, List, ListItem, PhrasingContent, RootContent, Table } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { parseMentionChipHref } from "@/lib/mention-chips";
import { CALLOUT_KINDS, HIGHLIGHT_COLORS, TEXT_COLORS, isOneOf, type PageSettings } from "../schema/format-options";
import { isTableOfContentsComment, parseBlockFormatComment, parsePageComment } from "./format-comments";
import { decodeHtmlText, findClosingTag, parseHtmlTag } from "./html-tags";

export interface MarkdownBlock {
  node: ProseMirrorNode;
  start: number;
  end: number;
}

export interface ParsedMarkdown {
  blocks: MarkdownBlock[];
  page: PageSettings | null;
  pageRange: { start: number; end: number } | null;
}

interface BlockGroup {
  nodes: ProseMirrorNode[];
  start: number;
  end: number;
}

const FRONT_MATTER = /^---[ \t]*\n(?:[A-Za-z_][\w.-]*:[^\n]*\n|[ \t]+[^\n]*\n|-[ \t][^\n]*\n|#[^\n]*\n)+---[ \t]*(?=\n|$)/;
const DETAILS_OPEN = /^<details(?:\s+open(?:="[^"]*")?)?\s*>/i;
const DETAILS_CLOSE = /^<\/details\s*>$/i;
const SUMMARY = /^\s*<summary\s*>([\s\S]*?)<\/summary\s*>\s*/i;
const CALLOUT = /^\[!([a-z]+)\][ \t]*(?:\n|$)/i;
const INLINE_MARK_TAGS: Record<string, string> = { u: "underline", sub: "subscript", sup: "superscript", del: "strike", s: "strike" };

function parseTree(markdown: string) {
  return fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
}

class MarkdownReader {
  private definitions = new Map<string, { url: string; title: string | null }>();

  constructor(
    private readonly schema: Schema,
    private readonly markdown: string,
  ) {}

  read(): ParsedMarkdown {
    const frontMatter = this.markdown.match(FRONT_MATTER)?.[0] ?? "";
    const tree = parseTree(frontMatter ? " ".repeat(frontMatter.length) + this.markdown.slice(frontMatter.length) : this.markdown);
    this.collectDefinitions(tree.children);
    const groups: BlockGroup[] = [];
    if (frontMatter) {
      groups.push({ nodes: [this.raw(frontMatter, "frontmatter")], start: 0, end: frontMatter.length });
    }
    let page: PageSettings | null = null;
    let pageRange: ParsedMarkdown["pageRange"] = null;
    const last = tree.children.at(-1);
    let children = tree.children;
    if (last?.type === "html") {
      page = parsePageComment(last.value);
      if (page) {
        pageRange = this.range(last);
        children = children.slice(0, -1);
      }
    }
    groups.push(...this.readGroups(children));
    return {
      blocks: groups.flatMap(({ nodes, start, end }) => nodes.map((node) => ({ node, start, end }))),
      page,
      pageRange,
    };
  }

  readBlocks(nodes: readonly RootContent[]): ProseMirrorNode[] {
    return this.readGroups(nodes).flatMap((group) => group.nodes);
  }

  private get types() {
    return this.schema.nodes;
  }

  private range(node: { position?: { start: { offset?: number }; end: { offset?: number } } }) {
    return { start: node.position?.start.offset ?? 0, end: node.position?.end.offset ?? 0 };
  }

  private collectDefinitions(nodes: readonly RootContent[]) {
    for (const node of nodes) {
      if (node.type === "definition") {
        if (!this.definitions.has(node.identifier)) {
          this.definitions.set(node.identifier, { url: node.url, title: node.title ?? null });
        }
      } else if ("children" in node) {
        this.collectDefinitions(node.children as RootContent[]);
      }
    }
  }

  private raw(source: string, kind = "html"): ProseMirrorNode {
    return this.types.rawBlock!.create({ source, kind });
  }

  private paragraph(content: ProseMirrorNode[] = [], attrs: Record<string, unknown> | null = null) {
    return this.types.paragraph!.create(attrs, content);
  }

  private container(nodes: ProseMirrorNode[]): ProseMirrorNode[] {
    return nodes.length > 0 ? nodes : [this.paragraph()];
  }

  private readGroups(nodes: readonly RootContent[]): BlockGroup[] {
    const groups: BlockGroup[] = [];
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index]!;
      const { start, end } = this.range(node);
      if (node.type === "html") {
        const format = parseBlockFormatComment(node.value);
        const next = nodes[index + 1];
        if (format && next && (next.type === "paragraph" || next.type === "heading")) {
          const [block] = this.readBlock(next);
          if (block && (block.type.name === "paragraph" || block.type.name === "heading")) {
            const formatted = block.type.create({ ...block.attrs, ...format }, block.content, block.marks);
            groups.push({ nodes: [formatted], start, end: this.range(next).end });
            index += 1;
            continue;
          }
        }
        const toggle = this.readToggle(nodes, index);
        if (toggle) {
          groups.push({ nodes: [toggle.node], start, end: this.range(nodes[toggle.lastIndex]!).end });
          index = toggle.lastIndex;
          continue;
        }
      }
      groups.push({ nodes: this.readBlock(node), start, end });
    }
    return groups;
  }

  private readToggle(nodes: readonly RootContent[], index: number) {
    const first = nodes[index]!;
    if (first.type !== "html") return null;
    const source = first.value.trim();
    const open = source.match(DETAILS_OPEN);
    if (!open) return null;
    let inner = source.slice(open[0].length);
    let lastIndex = index;
    const closesInside = /<\/details\s*>$/i.test(inner);
    if (closesInside) {
      inner = inner.replace(/<\/details\s*>$/i, "");
      if (/<\/?details/i.test(inner)) return null;
    } else {
      if (/<\/?details/i.test(inner)) return null;
      let depth = 1;
      for (let cursor = index + 1; cursor < nodes.length && depth > 0; cursor += 1) {
        const candidate = nodes[cursor]!;
        if (candidate.type !== "html") continue;
        const value = candidate.value.trim();
        if (DETAILS_CLOSE.test(value)) {
          depth -= 1;
          lastIndex = cursor;
        } else if (DETAILS_OPEN.test(value) && !/<\/details\s*>$/i.test(value)) {
          depth += 1;
        }
      }
      if (depth > 0) return null;
    }
    const summary = inner.match(SUMMARY);
    const rest = inner.slice(summary?.[0].length ?? 0).trim();
    const body = [
      ...(rest ? new MarkdownReader(this.schema, rest).readBlocks(parseTree(rest).children) : []),
      ...this.readBlocks(nodes.slice(index + 1, closesInside ? index + 1 : lastIndex)),
    ];
    return {
      node: this.types.toggle!.create(null, [
        this.types.toggleSummary!.create(null, this.readInlineHtml(summary?.[1]?.trim() ?? "")),
        ...this.container(body),
      ]),
      lastIndex,
    };
  }

  private readInlineHtml(html: string) {
    const element = document.implementation.createHTMLDocument("").createElement("summary");
    element.innerHTML = html;
    return ProseMirrorDOMParser.fromSchema(this.schema).parse(element, { topNode: this.types.toggleSummary!.create() })
      .content;
  }

  private readBlock(node: RootContent): ProseMirrorNode[] {
    switch (node.type) {
      case "paragraph": {
        const video = this.readVideo(node.children);
        return [video ?? this.paragraph(this.readInline(node.children))];
      }
      case "heading":
        return [this.types.heading!.create({ level: node.depth }, this.readInline(node.children))];
      case "thematicBreak":
        return [this.types.horizontalRule!.create()];
      case "blockquote":
        return [this.readBlockquote(node.children)];
      case "code":
        return [
          this.types.codeBlock!.create(
            { language: node.lang ?? null, meta: node.meta ?? null },
            node.value ? this.schema.text(node.value) : null,
          ),
        ];
      case "list":
        return [this.readList(node)];
      case "table":
        return [this.readTable(node)];
      case "footnoteDefinition":
        return [
          this.types.footnoteDefinition!.create(
            { identifier: node.label ?? node.identifier },
            this.container(this.readBlocks(node.children)),
          ),
        ];
      case "html":
        return [this.readHtmlBlock(node.value)];
      case "definition": {
        const { start, end } = this.range(node);
        return [this.raw(this.markdown.slice(start, end), "definition")];
      }
      default: {
        const { start, end } = this.range(node);
        return [this.raw(this.markdown.slice(start, end))];
      }
    }
  }

  private readHtmlBlock(value: string): ProseMirrorNode {
    const source = value.trim();
    if (isTableOfContentsComment(source)) return this.types.tableOfContents!.create();
    if (/^<!--[\s\S]*-->$/.test(source)) return this.raw(value, "comment");
    if (/^<table[\s>][\s\S]*<\/table\s*>$/i.test(source)) {
      const table = this.readHtmlTable(source);
      if (table) return table;
    }
    const tag = parseHtmlTag(source);
    if (tag?.name === "img" && tag.attributes.src) return this.paragraph([this.image(tag.attributes)]);
    if (tag?.name === "video" && tag.attributes.src) return this.video(tag.attributes);
    return this.raw(value);
  }

  private readHtmlTable(source: string): ProseMirrorNode | null {
    const parsed = document.implementation.createHTMLDocument("");
    parsed.body.innerHTML = source;
    if (parsed.body.children.length !== 1 || parsed.body.querySelector("table table")) return null;
    const content = ProseMirrorDOMParser.fromSchema(this.schema).parse(parsed.body).content;
    return content.childCount === 1 && content.firstChild?.type.name === "table" ? content.firstChild : null;
  }

  private image(attributes: Record<string, string>): ProseMirrorNode {
    return this.types.image!.create({
      src: attributes.src,
      alt: attributes.alt ?? "",
      title: attributes.title ?? null,
      width: attributes.width ?? null,
      align: attributes["data-align"] ?? null,
    });
  }

  private video(attributes: Record<string, string>): ProseMirrorNode {
    return this.types.video!.create({
      src: attributes.src,
      title: attributes.title ?? null,
      width: attributes.width ?? null,
      align: attributes["data-align"] ?? null,
    });
  }

  private readVideo(children: readonly PhrasingContent[]): ProseMirrorNode | null {
    const [open, close, ...rest] = children;
    if (open?.type !== "html" || close?.type !== "html" || rest.length > 0) return null;
    const tag = parseHtmlTag(open.value);
    if (tag?.name !== "video" || !tag.attributes.src) return null;
    return parseHtmlTag(close.value)?.closing ? this.video(tag.attributes) : null;
  }

  private readBlockquote(children: readonly RootContent[]): ProseMirrorNode {
    const [first, ...rest] = children;
    const marker = first?.type === "paragraph" && first.children[0]?.type === "text"
      ? first.children[0].value.match(CALLOUT)
      : null;
    const callout = marker?.[1]!.toLowerCase();
    if (first?.type !== "paragraph" || !marker || !isOneOf(CALLOUT_KINDS, callout)) {
      return this.types.blockquote!.create(null, this.container(this.readBlocks(children)));
    }
    const [text, ...inline] = first.children;
    const remaining = text?.type === "text" ? text.value.slice(marker[0].length) : "";
    const body = [...(remaining ? [{ type: "text" as const, value: remaining }] : []), ...inline];
    return this.types.blockquote!.create(
      { callout },
      this.container([...(body.length > 0 ? [this.paragraph(this.readInline(body))] : []), ...this.readBlocks(rest)]),
    );
  }

  private readList(node: List): ProseMirrorNode {
    const { start } = this.range(node);
    const marker = node.ordered
      ? this.markdown.slice(start).match(/^\d+([.)])/)?.[1] ?? "."
      : this.markdown[start] ?? "-";
    const spread = Boolean(node.spread) || node.children.some((item) => item.spread);
    const children = node.children.map((item) => this.readEmptyTask(item));
    const isTaskList = !node.ordered && children.every((item) => typeof item.checked === "boolean");
    const items = children.map((item) => this.readListItem(item, isTaskList));
    if (isTaskList) return this.types.taskList!.create({ marker, spread }, items);
    if (node.ordered) return this.types.orderedList!.create({ marker, spread, start: node.start ?? 1 }, items);
    return this.types.bulletList!.create({ marker, spread }, items);
  }

  private readEmptyTask(item: ListItem): ListItem {
    const [first, ...rest] = item.children;
    if (typeof item.checked === "boolean" || first?.type !== "paragraph") return item;
    const { start, end } = this.range(first);
    const box = this.markdown.slice(start, end).match(/^\[([ xX])\]$/)?.[1];
    return box ? { ...item, checked: box !== " ", children: rest } : item;
  }

  private readListItem(item: ListItem, isTask: boolean): ProseMirrorNode {
    const blocks = this.container(this.readBlocks(item.children as BlockContent[]));
    if (blocks[0]!.type.name !== "paragraph") blocks.unshift(this.paragraph());
    return isTask
      ? this.types.taskItem!.create({ checked: item.checked }, blocks)
      : this.types.listItem!.create({ checked: item.checked ?? null }, blocks);
  }

  private readTable(node: Table): ProseMirrorNode {
    const width = Math.max(...node.children.map((row) => row.children.length));
    const align = (index: number): AlignType => node.align?.[index] ?? null;
    return this.types.table!.create(
      null,
      node.children.map((row, rowIndex) =>
        this.types.tableRow!.create(
          null,
          Array.from({ length: width }, (_, column) =>
            this.types[rowIndex === 0 ? "tableHeader" : "tableCell"]!.create(
              { align: align(column) },
              this.paragraph(this.readInline(row.children[column]?.children ?? [])),
            ),
          ),
        ),
      ),
    );
  }

  private readInline(children: readonly PhrasingContent[], marks: readonly Mark[] = []): ProseMirrorNode[] {
    const output: ProseMirrorNode[] = [];
    for (let index = 0; index < children.length; index += 1) {
      let node = children[index]!;
      const previous = children[index - 1];
      if (node.type === "text" && previous?.type === "html" && /^<br\s*\/?>$/i.test(previous.value)) {
        node = { ...node, value: node.value.replace(/^\n/, "") };
      }
      if (node.type === "html") {
        const read = this.readInlineTag(children, index, marks);
        output.push(...read.nodes);
        index = read.lastIndex;
        continue;
      }
      output.push(...this.readPhrasing(node, marks));
    }
    return output;
  }

  private withMark(marks: readonly Mark[], name: string, attrs?: Record<string, unknown>): readonly Mark[] {
    return this.schema.marks[name]!.create(attrs).addToSet(marks);
  }

  private text(value: string, marks: readonly Mark[]): ProseMirrorNode[] {
    return value
      .split("\n")
      .flatMap((line, index) => [
        ...(index > 0 ? [this.types.hardBreak!.create({ soft: true })] : []),
        ...(line ? [this.schema.text(line, marks)] : []),
      ]);
  }

  private link(
    children: readonly PhrasingContent[],
    url: string,
    title: string | null | undefined,
    marks: readonly Mark[],
  ): ProseMirrorNode[] {
    const only = children[0];
    if (children.length === 1 && only?.type === "text" && !title && parseMentionChipHref(url)) {
      return [this.types.mentionChip!.create({ href: url, label: only.value }, null, marks)];
    }
    return this.readInline(children, this.withMark(marks, "link", { href: url, title: title ?? null }));
  }

  private readPhrasing(node: PhrasingContent, marks: readonly Mark[]): ProseMirrorNode[] {
    switch (node.type) {
      case "text":
        return this.text(node.value, marks);
      case "strong":
        return this.readInline(node.children, this.withMark(marks, "bold"));
      case "emphasis":
        return this.readInline(node.children, this.withMark(marks, "italic"));
      case "delete":
        return this.readInline(node.children, this.withMark(marks, "strike"));
      case "inlineCode":
        return [this.schema.text(node.value, this.withMark(marks, "code"))];
      case "break":
        return [this.types.hardBreak!.create()];
      case "link":
        return this.link(node.children, node.url, node.title, marks);
      case "linkReference": {
        const definition = this.definitions.get(node.identifier);
        return definition ? this.link(node.children, definition.url, definition.title, marks) : this.rawInline(node, marks);
      }
      case "image":
        return [this.types.image!.create({ src: node.url, alt: node.alt ?? "", title: node.title ?? null }, null, marks)];
      case "imageReference": {
        const definition = this.definitions.get(node.identifier);
        return definition
          ? [this.types.image!.create({ src: definition.url, alt: node.alt ?? "", title: definition.title }, null, marks)]
          : this.rawInline(node, marks);
      }
      case "footnoteReference":
        return [this.types.footnoteReference!.create({ identifier: node.label ?? node.identifier }, null, marks)];
      default:
        return this.rawInline(node, marks);
    }
  }

  private rawInline(node: PhrasingContent, marks: readonly Mark[]): ProseMirrorNode[] {
    const { start, end } = this.range(node);
    const source = node.type === "html" ? node.value : this.markdown.slice(start, end);
    return source ? [this.types.rawInline!.create({ source }, null, marks)] : [];
  }

  private readInlineTag(children: readonly PhrasingContent[], index: number, marks: readonly Mark[]) {
    const node = children[index]!;
    const fallback = { nodes: this.rawInline(node, marks), lastIndex: index };
    const tag = node.type === "html" ? parseHtmlTag(node.value) : null;
    if (!tag || tag.closing) return fallback;
    if (tag.name === "br") return { nodes: [this.types.hardBreak!.create()], lastIndex: index };
    if (tag.name === "img" && tag.attributes.src) return { nodes: [this.image(tag.attributes)], lastIndex: index };
    const close = findClosingTag(children, index, tag.name);
    if (close === -1) return fallback;
    const inner = children.slice(index + 1, close);
    const only = inner[0];
    const label = inner.length === 1 && only?.type === "text" ? only.value : null;
    const wrap = (name: string, attrs?: Record<string, unknown>) => ({
      nodes: this.readInline(inner, this.withMark(marks, name, attrs)),
      lastIndex: close,
    });
    const color = tag.attributes["data-color"];
    if (INLINE_MARK_TAGS[tag.name]) return wrap(INLINE_MARK_TAGS[tag.name]!);
    if (tag.name === "mark") return wrap("highlight", { color: isOneOf(HIGHLIGHT_COLORS, color) ? color : "yellow" });
    if (tag.name === "span" && isOneOf(TEXT_COLORS, color)) return wrap("textColor", { color });
    if (tag.name === "span" && tag.attributes["data-dropdown"] && label !== null) {
      const options = tag.attributes["data-dropdown"].split("|").map(decodeHtmlText).filter(Boolean);
      return {
        nodes: [this.types.dropdownChip!.create({ options, value: label }, null, marks)],
        lastIndex: close,
      };
    }
    if (tag.name === "time" && tag.attributes.datetime && label !== null) {
      return {
        nodes: [this.types.dateChip!.create({ date: tag.attributes.datetime, label }, null, marks)],
        lastIndex: close,
      };
    }
    return fallback;
  }
}

export function parseMarkdownBlocks(schema: Schema, markdown: string): ParsedMarkdown {
  return new MarkdownReader(schema, markdown).read();
}
