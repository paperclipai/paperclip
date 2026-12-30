type MarkdownNode = {
  type?: unknown;
  value?: unknown;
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

function isImageOnlyLinkNode(node: MarkdownNode): boolean {
  if (node.type !== "link" || !isParentNode(node)) return false;
  let imageCount = 0;
  for (const child of node.children) {
    if (child.type === "image") {
      imageCount += 1;
    } else if (!isWhitespaceTextNode(child)) {
      return false;
    }
  }
  return imageCount > 0;
}

function isImageItemNode(node: MarkdownNode): boolean {
  return node.type === "image" || isImageOnlyLinkNode(node);
}

type ParagraphSegment =
  | { kind: "images"; images: MarkdownNode[] }
  | { kind: "other"; nodes: MarkdownNode[] };

function extractImageItemsFromLine(nodes: MarkdownNode[]): MarkdownNode[] | null {
  const images: MarkdownNode[] = [];
  for (const node of nodes) {
    if (isImageItemNode(node)) {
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
function segmentParagraph(paragraph: MarkdownParentNode): ParagraphSegment[] {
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
    const images = extractImageItemsFromLine(line);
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

type BlockEntry =
  | { kind: "images"; images: MarkdownNode[]; sourceNodes: MarkdownNode[] }
  | { kind: "node"; node: MarkdownNode };

function transformParent(parent: MarkdownParentNode) {
  const entries: BlockEntry[] = [];

  for (const child of parent.children) {
    if (child.type === "paragraph" && isParentNode(child)) {
      const segments = segmentParagraph(child);
      if (segments.length === 1 && segments[0]!.kind === "images") {
        entries.push({
          kind: "images",
          images: segments[0]!.images,
          sourceNodes: [child],
        });
        continue;
      }

      const hasMultiImageSegment = segments.some(
        (segment) => segment.kind === "images" && segment.images.length >= 2,
      );
      if (!hasMultiImageSegment) {
        entries.push({ kind: "node", node: child });
        continue;
      }

      for (const segment of segments) {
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
      continue;
    }

    if (isParentNode(child)) {
      transformParent(child);
    }
    entries.push({ kind: "node", node: child });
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
      transformParent(tree);
    }
  };
}
