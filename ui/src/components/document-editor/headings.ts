import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

export interface DocumentHeading {
  position: number;
  level: number;
  text: string;
  slug: string;
}

export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

export function readHeadings(doc: ProseMirrorNode): DocumentHeading[] {
  const headings: DocumentHeading[] = [];
  const used = new Map<string, number>();
  doc.forEach((node, position) => {
    if (node.type.name !== "heading") return;
    const text = node.textBetween(0, node.content.size, " ", (leaf) => leaf.attrs.label ?? leaf.attrs.value ?? "").trim();
    if (!text) return;
    const base = slugifyHeading(text) || "section";
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    headings.push({ position, level: node.attrs.level, text, slug: count === 0 ? base : `${base}-${count + 1}` });
  });
  return headings;
}

export function sameHeadings(left: readonly DocumentHeading[], right: readonly DocumentHeading[]): boolean {
  return left.length === right.length && left.every((heading, index) => {
    const other = right[index]!;
    return heading.position === other.position && heading.level === other.level && heading.text === other.text;
  });
}

export function countWords(text: string): number {
  return text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)?.length ?? 0;
}
