import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import type { PageSettings } from "../schema/format-options";
import { formatPageComment } from "./format-comments";
import { parseMarkdownBlocks } from "./parse-markdown";
import { serializeBlock } from "./serialize-markdown";

interface BlockSource {
  text: string;
  start: number;
  end: number;
}

export interface SerializedBlock {
  index: number;
  start: number;
  end: number;
}

const FRESH_BLOCKS = new WeakMap<ProseMirrorNode, string>();

function freshBlock(node: ProseMirrorNode): string {
  const known = FRESH_BLOCKS.get(node);
  if (known !== undefined) return known;
  const text = serializeBlock(node);
  FRESH_BLOCKS.set(node, text);
  return text;
}

function normalizeLabel(text: string): string {
  return text.replace(/\s+/g, " ").toLowerCase();
}

function samePage(left: PageSettings | null, right: PageSettings | null): boolean {
  return (formatPageComment(left) ?? "") === (formatPageComment(right) ?? "");
}

export class DocumentSource {
  readonly doc: ProseMirrorNode;
  private readonly byNode = new WeakMap<ProseMirrorNode, BlockSource>();
  private byContent: Map<string, BlockSource> | null = null;
  private readonly blocks: { node: ProseMirrorNode; source: BlockSource }[];
  private readonly page: PageSettings | null;
  private readonly contentEnd: number;
  private readonly contentStart: number;

  constructor(
    schema: Schema,
    readonly markdown: string,
  ) {
    const parsed = parseMarkdownBlocks(schema, markdown);
    this.page = parsed.page;
    this.blocks = parsed.blocks.map(({ node, start, end }) => ({
      node,
      source: { text: markdown.slice(start, end), start, end },
    }));
    for (const { node, source } of this.blocks) this.byNode.set(node, source);
    this.contentStart = this.blocks[0]?.source.start ?? 0;
    this.contentEnd = this.blocks.at(-1)?.source.end ?? 0;
    const paragraph = schema.nodes.paragraph!;
    this.doc = schema.topNodeType.create(
      { page: parsed.page },
      this.blocks.length > 0 ? this.blocks.map(({ node }) => node) : paragraph.create(),
    );
  }

  private find(node: ProseMirrorNode): BlockSource | null {
    const direct = this.byNode.get(node);
    if (direct) return direct;
    this.byContent ??= new Map(this.blocks.map(({ node: block, source }) => [JSON.stringify(block.toJSON()), source]));
    const matched = this.byContent.get(JSON.stringify(node.toJSON())) ?? null;
    if (matched) this.byNode.set(node, matched);
    return matched;
  }

  serialize(doc: ProseMirrorNode): string {
    return this.serializeWithBlocks(doc).markdown;
  }

  serializeWithBlocks(doc: ProseMirrorNode): { markdown: string; blocks: SerializedBlock[] } {
    const ranges: SerializedBlock[] = [];
    const missingLinks = this.missingLinkLabels(doc);
    let output = "";
    let previous: BlockSource | null = null;
    let first = true;
    doc.forEach((node, _offset, index) => {
      const known = this.find(node);
      const source = known && missingLinks.some((label) => normalizeLabel(known.text).includes(label)) ? null : known;
      const text = source?.text ?? freshBlock(node);
      if (!text) return;
      if (first) {
        if (source && source.start === this.contentStart) output += this.markdown.slice(0, this.contentStart);
      } else if (previous && source && this.follows(previous, source)) {
        output += this.markdown.slice(previous.end, source.start);
      } else {
        output += "\n\n";
      }
      const start = output.length;
      output += text;
      ranges.push({ index, start, end: output.length });
      previous = source;
      first = false;
    });
    const page = doc.attrs.page as PageSettings | null;
    if (samePage(page, this.page)) {
      if (this.blocks.length > 0 || first) output += this.markdown.slice(this.contentEnd);
      else if (this.markdown.trim()) output += `\n\n${this.markdown.trimStart()}`;
    } else {
      const comment = formatPageComment(page);
      const ending = this.markdown.endsWith("\n") ? "\n" : "";
      output += comment ? `${output ? "\n\n" : ""}${comment}${ending}` : ending;
    }
    return { markdown: output, blocks: ranges };
  }

  private missingLinkLabels(doc: ProseMirrorNode): string[] {
    const isDefinition = (node: ProseMirrorNode) => node.type.name === "rawBlock" && node.attrs.kind === "definition";
    const defined = this.blocks.filter(({ node }) => isDefinition(node));
    if (defined.length === 0) return [];
    const kept = new Set<string>();
    doc.forEach((node) => {
      if (isDefinition(node)) kept.add(node.attrs.source);
    });
    return defined
      .filter(({ node }) => !kept.has(node.attrs.source))
      .flatMap(({ node }) => (node.attrs.source as string).match(/^\[(?:\\.|[^\]\\])+\]/)?.[0] ?? [])
      .map(normalizeLabel);
  }

  private follows(previous: BlockSource, next: BlockSource): boolean {
    if (next.start < previous.end) return false;
    return /^\s*$/.test(this.markdown.slice(previous.end, next.start));
  }
}
