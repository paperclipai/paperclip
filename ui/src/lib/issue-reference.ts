import { extractCompanyPrefixFromPath, isBoardPathWithoutPrefix } from "./company-routes.js";

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownNode[];
};

const BARE_ISSUE_IDENTIFIER_RE = /^[A-Z][A-Z0-9]*-\d+$/i;
const NON_ISSUE_PATH_SEGMENTS = new Set(["all", "active", "backlog", "done", "recent"]);
const ISSUE_SCHEME_RE = /^issue:\/\/:?([^?#\s]+)([?#].*)?$/i;
const ISSUE_REFERENCE_TOKEN_RE = /issue:\/\/:?[^\s<>()]+|https?:\/\/[^\s<>()]+|\/(?:[^\s<>()/]+\/)*issues\/[A-Z][A-Z0-9]*-\d+(?=$|[\s<>)\],.;!?:])|\b[A-Z][A-Z0-9]*-\d+\b/gi;
const BARE_BOARD_PATH_RE = /(^|[\s(["'“‘—–,;])(\/([A-Za-z][A-Za-z0-9]*)(\/[a-z][^\s<>()"'“”‘’`|]*))/g;

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function parseIssuePathIdFromPath(pathOrUrl: string | null | undefined): string | null {
  if (!pathOrUrl) return null;
  const value = pathOrUrl.trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return null;
  const pathname = value.split(/[?#]/, 1)[0]!;

  const segments = pathname.split("/").filter(Boolean);
  const issueIndex = segments.findIndex((segment) => segment === "issues");
  if (issueIndex === -1 || issueIndex > 1 || segments.length !== issueIndex + 2) return null;
  if (issueIndex === 1 && (segments[0] === "api" || segments[0]!.toLowerCase() === "projects")) return null;
  const issuePathId = safeDecodeURIComponent(segments[issueIndex + 1] ?? "");
  if (!issuePathId || issuePathId.startsWith(":")) return null;
  if (NON_ISSUE_PATH_SEGMENTS.has(issuePathId.toLowerCase())) return null;
  return BARE_ISSUE_IDENTIFIER_RE.test(issuePathId) ? issuePathId.toUpperCase() : issuePathId;
}

export function parseIssueReferenceFromHref(
  href: string | null | undefined,
  knownPrefixes?: Set<string>,
) {
  if (!href) return null;
  const trimmed = href.trim();
  const issueSchemeMatch = trimmed.match(ISSUE_SCHEME_RE);
  if (issueSchemeMatch?.[1]) {
    const issuePathId = safeDecodeURIComponent(issueSchemeMatch[1]);
    if (!issuePathId) return null;
    return {
      issuePathId,
      href: issueHref(issuePathId, issueSchemeMatch[2] ?? "", null, knownPrefixes),
    };
  }

  const pathId = parseIssuePathIdFromPath(href);
  if (pathId) {
    return {
      issuePathId: pathId,
      href: issueHref(
        pathId,
        trimmed.match(/[?#].*$/)?.[0] ?? "",
        extractCompanyPrefixFromPath(trimmed.split(/[?#]/, 1)[0]!),
        knownPrefixes,
      ),
    };
  }

  if (!BARE_ISSUE_IDENTIFIER_RE.test(trimmed)) return null;
  const normalized = trimmed.toUpperCase();
  // Only auto-link a bare IDENT-123 token when its prefix belongs to a known
  // company. An empty or omitted set means "prefixes unknown" -> stay permissive
  // (preserves behavior during initial load and in provider-less render
  // surfaces). The issue:// scheme and /issues/ path forms handled above are
  // never gated -- they are deliberate references, not accidental foreign keys.
  if (knownPrefixes && knownPrefixes.size > 0) {
    const prefix = normalized.split("-")[0];
    if (!prefix || !knownPrefixes.has(prefix)) return null;
  }
  return {
    issuePathId: normalized,
    href: issueHref(normalized, "", null, knownPrefixes),
  };
}

function issueHref(
  issuePathId: string,
  suffix: string,
  pathCompanyPrefix: string | null,
  knownPrefixes?: Set<string>,
): string {
  const identifierPrefix = BARE_ISSUE_IDENTIFIER_RE.test(issuePathId)
    ? issuePathId.split("-")[0]!.toUpperCase()
    : null;
  const companyPrefix =
    pathCompanyPrefix ??
    (identifierPrefix && knownPrefixes?.has(identifierPrefix) ? identifierPrefix : null);
  const path = `/issues/${encodeURIComponent(issuePathId)}${suffix}`;
  return companyPrefix ? `/${companyPrefix}${path}` : path;
}

function splitTrailingPunctuation(token: string) {
  let core = token;
  let trailing = "";

  while (core.length > 0) {
    const lastChar = core.at(-1);
    if (!lastChar || !/[),.;!?:\]]/.test(lastChar)) break;
    if (lastChar === ")") {
      const openCount = (core.match(/\(/g) ?? []).length;
      const closeCount = (core.match(/\)/g) ?? []).length;
      if (closeCount <= openCount) break;
    }
    if (lastChar === "]") {
      const openCount = (core.match(/\[/g) ?? []).length;
      const closeCount = (core.match(/\]/g) ?? []).length;
      if (closeCount <= openCount) break;
    }
    trailing = `${lastChar}${trailing}`;
    core = core.slice(0, -1);
  }

  return { core, trailing };
}

function createIssueLinkNode(value: string, href: string, childType: "text" | "inlineCode" = "text"): MarkdownNode {
  return {
    type: "link",
    url: href,
    children: [{ type: childType, value }],
  };
}

function linkifyIssueReferencesInText(value: string, knownPrefixes?: Set<string>): MarkdownNode[] | null {
  const nodes: MarkdownNode[] = [];
  let cursor = 0;
  let matched = false;

  for (const match of value.matchAll(ISSUE_REFERENCE_TOKEN_RE)) {
    const raw = match[0];
    if (!raw) continue;

    const start = match.index ?? 0;
    const end = start + raw.length;
    const { core, trailing } = splitTrailingPunctuation(raw);
    const issueRef = parseIssueReferenceFromHref(core, knownPrefixes);
    if (!issueRef) continue;

    matched = true;
    if (start > cursor) {
      nodes.push({ type: "text", value: value.slice(cursor, start) });
    }
    nodes.push(createIssueLinkNode(core, issueRef.href));
    if (trailing) {
      nodes.push({ type: "text", value: trailing });
    }
    cursor = end;
  }

  if (!matched) return null;
  if (cursor < value.length) {
    nodes.push({ type: "text", value: value.slice(cursor) });
  }
  return nodes;
}

export function isCompanyBoardPath(href: string | null | undefined, knownPrefixes?: readonly string[]): boolean {
  const match = href?.match(/^\/([A-Za-z][A-Za-z0-9]*)(\/[^?#]+)/);
  return !!match && !!knownPrefixes?.includes(match[1]!.toUpperCase()) && isBoardPathWithoutPrefix(match[2]!);
}

function linkifyBoardPathsInText(value: string, knownPrefixes?: Set<string>): MarkdownNode[] {
  const nodes: MarkdownNode[] = [];
  let cursor = 0;
  if (knownPrefixes) {
    for (const match of value.matchAll(BARE_BOARD_PATH_RE)) {
      if (!knownPrefixes.has(match[3]!.toUpperCase())) continue;
      const { core } = splitTrailingPunctuation(match[2]!);
      if (/[{}*\\]|\/:/.test(core) || !isBoardPathWithoutPrefix(core.slice(match[3]!.length + 1).split(/[?#]/, 1)[0]!)) continue;
      const start = match.index + match[1]!.length;
      if (start > cursor) nodes.push({ type: "text", value: value.slice(cursor, start) });
      nodes.push(createIssueLinkNode(core, core));
      cursor = start + core.length;
    }
  }
  if (cursor < value.length) nodes.push({ type: "text", value: value.slice(cursor) });
  return nodes;
}

function rewriteMarkdownTree(node: MarkdownNode, knownPrefixes?: Set<string>) {
  if (!Array.isArray(node.children) || node.children.length === 0) return;
  if (node.type === "link" || node.type === "linkReference" || node.type === "code" || node.type === "definition" || node.type === "html") {
    return;
  }

  const nextChildren: MarkdownNode[] = [];
  for (const child of node.children) {
    if (child.type === "inlineCode" && typeof child.value === "string") {
      const issueRef = parseIssueReferenceFromHref(child.value, knownPrefixes);
      if (issueRef) {
        nextChildren.push(createIssueLinkNode(child.value, issueRef.href, "inlineCode"));
        continue;
      }
    }

    if (child.type === "text" && typeof child.value === "string") {
      for (const part of linkifyBoardPathsInText(child.value, knownPrefixes)) {
        const linked = part.type === "text" ? linkifyIssueReferencesInText(part.value!, knownPrefixes) : null;
        nextChildren.push(...(linked ?? [part]));
      }
      continue;
    }

    rewriteMarkdownTree(child, knownPrefixes);
    nextChildren.push(child);
  }
  node.children = nextChildren;
}

export interface RemarkLinkIssueReferencesOptions {
  /**
   * Company issue prefixes that are eligible for auto-linking. When provided
   * and non-empty, a bare IDENT-123 token only becomes an issue link if its
   * prefix is in this set -- this keeps foreign tracker keys (e.g. a Jira
   * "TREE-604") from linking to non-existent Paperclip issues. Omit or pass an
   * empty list to keep the legacy permissive behavior (link any IDENT-123).
   */
  knownPrefixes?: string[];
}

export function remarkLinkIssueReferences(options?: RemarkLinkIssueReferencesOptions) {
  const knownPrefixes = options?.knownPrefixes && options.knownPrefixes.length > 0
    ? new Set(options.knownPrefixes.map((prefix) => prefix.toUpperCase()))
    : undefined;
  return (tree: MarkdownNode) => {
    rewriteMarkdownTree(tree, knownPrefixes);
  };
}
