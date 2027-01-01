export interface HtmlTag {
  name: string;
  closing: boolean;
  selfClosing: boolean;
  attributes: Record<string, string>;
}

const TAG = /^<(\/)?([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[a-zA-Z_:][\w:.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/)?>$/;
const ATTRIBUTE = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };

export function decodeHtmlText(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|#39);/g, (_, name: string) => ENTITIES[name]!);
}

export function encodeHtmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function encodeHtmlAttribute(value: string): string {
  return encodeHtmlText(value).replace(/"/g, "&quot;");
}

export function parseHtmlTag(html: string): HtmlTag | null {
  const match = html.trim().match(TAG);
  if (!match) return null;
  const attributes: Record<string, string> = {};
  for (const [, name, double, single, bare] of match[3]!.matchAll(ATTRIBUTE)) {
    attributes[name!.toLowerCase()] = decodeHtmlText(double ?? single ?? bare ?? "");
  }
  return {
    name: match[2]!.toLowerCase(),
    closing: Boolean(match[1]),
    selfClosing: Boolean(match[4]),
    attributes,
  };
}

export function findClosingTag(
  nodes: readonly { type: string; value?: string }[],
  openIndex: number,
  name: string,
): number {
  let depth = 0;
  for (let index = openIndex; index < nodes.length; index += 1) {
    const node = nodes[index]!;
    if (node.type !== "html") continue;
    const tag = parseHtmlTag(node.value ?? "");
    if (tag?.name !== name || tag.selfClosing) continue;
    depth += tag.closing ? -1 : 1;
    if (depth === 0) return index;
  }
  return -1;
}
