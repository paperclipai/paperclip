type MarkdownNode = {
  type?: unknown;
  value?: unknown;
  identifier?: unknown;
  children?: unknown;
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
  };
};

type MarkdownParentNode = MarkdownNode & {
  children: MarkdownNode[];
};

function isParentNode(value: unknown): value is MarkdownParentNode {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as MarkdownNode).children)
  );
}

function isWhitespaceTextNode(node: MarkdownNode): boolean {
  return (
    node.type === "text" &&
    typeof node.value === "string" &&
    node.value.trim().length === 0
  );
}

function normalizedIdentifier(node: MarkdownNode): string | null {
  if (typeof node.identifier !== "string") return null;
  const normalized = node.identifier.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function collectDefinedIdentifiers(node: MarkdownNode, defined: Set<string>) {
  if (node.type === "definition") {
    const id = normalizedIdentifier(node);
    if (id) defined.add(id);
  }
  if (!isParentNode(node)) return;
  for (const child of node.children) {
    collectDefinedIdentifiers(child, defined);
  }
}

function isImageNode(node: MarkdownNode, definedIdentifiers: ReadonlySet<string>): boolean {
  if (node.type === "image") return true;
  if (node.type === "imageReference") {
    const id = normalizedIdentifier(node);
    return id !== null && definedIdentifiers.has(id);
  }
  return false;
}

function isImageOnlyLinkNode(
  node: MarkdownNode,
  definedIdentifiers: ReadonlySet<string>,
): boolean {
  const isResolvedLink =
    node.type === "link" ||
    (node.type === "linkReference" &&
      (() => {
        const id = normalizedIdentifier(node);
        return id !== null && definedIdentifiers.has(id);
      })());
  if (!isResolvedLink || !isParentNode(node)) return false;
  let imageCount = 0;
  for (const child of node.children) {
    if (isImageNode(child, definedIdentifiers)) {
      imageCount += 1;
    } else if (!isWhitespaceTextNode(child)) {
      return false;
    }
  }
  return imageCount > 0;
}

function isImageItemNode(
  node: MarkdownNode,
  definedIdentifiers: ReadonlySet<string>,
): boolean {
  return isImageNode(node, definedIdentifiers) || isImageOnlyLinkNode(node, definedIdentifiers);
}

type ParagraphSegment =
  | { kind: "images"; images: MarkdownNode[] }
  | { kind: "other"; nodes: MarkdownNode[] };

function extractImageItemsFromLine(
  nodes: MarkdownNode[],
  definedIdentifiers: ReadonlySet<string>,
): MarkdownNode[] | null {
  const images: MarkdownNode[] = [];
  for (const node of nodes) {
    if (isImageItemNode(node, definedIdentifiers)) {
      images.push(node);
    } else if (!isWhitespaceTextNode(node)) {
      return null;
    }
  }
  return images.length > 0 ? images : null;
}

/**
 * Splits a paragraph along hard/soft `break` boundaries into image-only lines
 * and non-image lines so consecutive images immediately following prose without
 * a blank line can still be grouped into a responsive row.
 */
function segmentParagraph(
  paragraph: MarkdownParentNode,
  definedIdentifiers: ReadonlySet<string>,
): ParagraphSegment[] {
  const lines: MarkdownNode[][] = [[]];
  for (const child of paragraph.children) {
    if (child.type === "break") {
      lines.push([]);
    } else {
      lines[lines.length - 1]!.push(child);
    }
  }

  const segments: ParagraphSegment[] = [];
  for (const line of lines) {
    if (line.length === 0) continue;
    const images = extractImageItemsFromLine(line, definedIdentifiers);
    if (images) {
      const prev = segments[segments.length - 1];
      if (prev?.kind === "images") {
        prev.images.push(...images);
      } else {
        segments.push({ kind: "images", images: [...images] });
      }
      continue;
    }

    const prev = segments[segments.length - 1];
    if (prev?.kind === "other") {
      prev.nodes.push({ type: "break" }, ...line);
    } else {
      segments.push({ kind: "other", nodes: [...line] });
    }
  }

  return segments;
}

function buildImageRowNode(images: MarkdownNode[]): MarkdownParentNode {
  return {
    type: "paperclipImageRow",
    data: {
      hName: "div",
      hProperties: {
        className: ["paperclip-markdown-image-row"],
        "data-markdown-image-row": "true",
        "data-image-count": String(images.length),
      },
    },
    children: images,
  };
}

function buildParagraphNode(children: MarkdownNode[]): MarkdownParentNode {
  return {
    type: "paragraph",
    children,
  };
}

type ChildAnalysis =
  | { kind: "image_paragraph"; node: MarkdownParentNode; images: MarkdownNode[] }
  | { kind: "mixed_paragraph"; node: MarkdownParentNode; segments: ParagraphSegment[] }
  | { kind: "node"; node: MarkdownNode };

type BlockEntry =
  | { kind: "images"; images: MarkdownNode[]; sourceNodes: MarkdownNode[] }
  | { kind: "node"; node: MarkdownNode };

function startsWithImages(analysis: ChildAnalysis | undefined): boolean {
  if (!analysis) return false;
  if (analysis.kind === "image_paragraph") return true;
  if (analysis.kind === "mixed_paragraph") {
    return analysis.segments[0]?.kind === "images";
  }
  return false;
}

function endsWithImages(analysis: ChildAnalysis | undefined): boolean {
  if (!analysis) return false;
  if (analysis.kind === "image_paragraph") return true;
  if (analysis.kind === "mixed_paragraph") {
    return analysis.segments[analysis.segments.length - 1]?.kind === "images";
  }
  return false;
}

function transformParent(
  parent: MarkdownParentNode,
  definedIdentifiers: ReadonlySet<string>,
) {
  const analyzed: ChildAnalysis[] = [];

  for (const child of parent.children) {
    if (child.type === "paragraph" && isParentNode(child)) {
      const segments = segmentParagraph(child, definedIdentifiers);
      if (segments.length === 1 && segments[0]!.kind === "images") {
        analyzed.push({
          kind: "image_paragraph",
          node: child,
          images: segments[0]!.images,
        });
        continue;
      }

      if (segments.some((segment) => segment.kind === "images")) {
        analyzed.push({
          kind: "mixed_paragraph",
          node: child,
          segments,
        });
        continue;
      }

      analyzed.push({ kind: "node", node: child });
      continue;
    }

    if (isParentNode(child)) {
      transformParent(child, definedIdentifiers);
    }
    analyzed.push({ kind: "node", node: child });
  }

  const entries: BlockEntry[] = [];
  for (let index = 0; index < analyzed.length; index += 1) {
    const item = analyzed[index]!;
    if (item.kind === "node") {
      entries.push({ kind: "node", node: item.node });
      continue;
    }

    if (item.kind === "image_paragraph") {
      entries.push({
        kind: "images",
        images: item.images,
        sourceNodes: [item.node],
      });
      continue;
    }

    const hasInternalMultiImageSegment = item.segments.some(
      (segment) => segment.kind === "images" && segment.images.length >= 2,
    );
    const joinsPrevious =
      item.segments[0]?.kind === "images" && endsWithImages(analyzed[index - 1]);
    const joinsNext =
      item.segments[item.segments.length - 1]?.kind === "images" &&
      startsWithImages(analyzed[index + 1]);

    if (!hasInternalMultiImageSegment && !joinsPrevious && !joinsNext) {
      entries.push({ kind: "node", node: item.node });
      continue;
    }

    for (const segment of item.segments) {
      if (segment.kind === "images") {
        entries.push({
          kind: "images",
          images: segment.images,
          sourceNodes: [buildParagraphNode(segment.images)],
        });
      } else {
        entries.push({
          kind: "node",
          node: buildParagraphNode(segment.nodes),
        });
      }
    }
  }

  const nextChildren: MarkdownNode[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.kind === "node") {
      nextChildren.push(entry.node);
      continue;
    }

    const collectedImages = [...entry.images];
    const sourceNodes = [...entry.sourceNodes];
    while (index + 1 < entries.length && entries[index + 1]!.kind === "images") {
      const next = entries[index + 1] as Extract<BlockEntry, { kind: "images" }>;
      collectedImages.push(...next.images);
      sourceNodes.push(...next.sourceNodes);
      index += 1;
    }

    if (collectedImages.length >= 2) {
      nextChildren.push(buildImageRowNode(collectedImages));
    } else {
      nextChildren.push(...sourceNodes);
    }
  }

  parent.children = nextChildren;
}

/**
 * Groups consecutive inline images (within the same paragraph, across soft
 * breaks, or across consecutive image-only paragraphs) into a wrapping row
 * container while leaving single standalone images in their paragraph.
 */
export function remarkGroupConsecutiveImages() {
  return (tree: MarkdownNode) => {
    if (isParentNode(tree)) {
      const definedIdentifiers = new Set<string>();
      collectDefinedIdentifiers(tree, definedIdentifiers);
      transformParent(tree, definedIdentifiers);
    }
  };
}
