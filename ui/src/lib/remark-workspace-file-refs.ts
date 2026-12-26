import type { WorkspaceFileSelector } from "@paperclipai/shared";
import { parseWorkspaceFileRef, type ParsedWorkspaceFileRef } from "./workspace-file-parser";
import type { WorkspaceFileAvailabilityTarget } from "./workspace-file-availability";

const WORKSPACE_FILE_HREF_SCHEME = "workspace-file:";

/**
 * Decides whether a syntactically path-shaped reference may be promoted to a
 * workspace-file link. Returning null keeps the original markdown node, which
 * is the fail-closed default for pending, unavailable, and errored references.
 */
export type WorkspaceFileRefResolver = (
  ref: ParsedWorkspaceFileRef,
) => WorkspaceFileAvailabilityTarget | null;

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  identifier?: string;
  children?: MarkdownNode[];
};

export function buildWorkspaceFileHref(ref: ParsedWorkspaceFileRef): string {
  const params = new URLSearchParams();
  if (ref.projectId) params.set("projectId", ref.projectId);
  if (ref.workspaceId) params.set("workspaceId", ref.workspaceId);
  if (ref.workspace && ref.workspace !== "auto") params.set("workspace", ref.workspace);
  if (ref.resourceKind === "directory") params.set("kind", "directory");
  params.set("path", ref.path);
  if (ref.line !== null) params.set("line", String(ref.line));
  if (ref.column !== null) params.set("column", String(ref.column));
  if (ref.projectName) params.set("projectName", ref.projectName);
  return `${WORKSPACE_FILE_HREF_SCHEME}?${params.toString()}`;
}

export function parseWorkspaceFileHref(href: string | null | undefined): ParsedWorkspaceFileRef | null {
  if (!href || typeof href !== "string") return null;
  if (!href.startsWith(WORKSPACE_FILE_HREF_SCHEME)) return null;
  const rest = href.slice(WORKSPACE_FILE_HREF_SCHEME.length);
  const withoutLeadingQuestion = rest.startsWith("?") ? rest.slice(1) : rest;
  const params = new URLSearchParams(withoutLeadingQuestion);
  const path = params.get("path");
  if (!path) return null;
  const projectIdRaw = params.get("projectId");
  const workspaceIdRaw = params.get("workspaceId");
  const hasExplicitTarget = Boolean(projectIdRaw && workspaceIdRaw);
  const projectName = params.get("projectName");
  const workspaceRaw = params.get("workspace");
  const workspace: WorkspaceFileSelector = workspaceRaw === "execution" || workspaceRaw === "project"
    ? workspaceRaw
    : "auto";
  const kindRaw = params.get("kind");
  const lineRaw = params.get("line");
  const columnRaw = params.get("column");
  const line = lineRaw ? Number.parseInt(lineRaw, 10) : NaN;
  const column = columnRaw ? Number.parseInt(columnRaw, 10) : NaN;
  return {
    path,
    resourceKind: kindRaw === "directory" || path.endsWith("/") ? "directory" : "file",
    line: Number.isFinite(line) && line > 0 ? line : null,
    column: Number.isFinite(column) && column > 0 ? column : null,
    projectId: hasExplicitTarget ? projectIdRaw : null,
    workspaceId: hasExplicitTarget ? workspaceIdRaw : null,
    projectName: projectName || null,
    workspace,
    raw: path,
  };
}

function createWorkspaceFileLinkNode(ref: ParsedWorkspaceFileRef): MarkdownNode {
  return {
    type: "link",
    url: buildWorkspaceFileHref(ref),
    children: [{ type: "inlineCode", value: ref.raw }],
  };
}

const WINDOWS_ABSOLUTE_PATH_RE = /^[A-Za-z]:[\\/]/;
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const POSIX_FILESYSTEM_ROOT_RE =
  /^\/(?:Applications|Library|Network|System|Users|Volumes|boot|cores|dev|etc|home|media|mnt|net|opt|private|root|srv|tmp|usr|var)(?:\/|$)/;

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function localFilesystemPathFromHref(href: string | null | undefined): string | null {
  if (typeof href !== "string") return null;
  const trimmed = href.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase().startsWith("file://")) {
    try {
      const parsed = new URL(trimmed);
      const pathname = safeDecodeURIComponent(parsed.pathname);
      const display = parsed.hostname ? `//${parsed.hostname}${pathname}` : pathname;
      return display.length > 1 ? display : null;
    } catch {
      return null;
    }
  }
  const decoded = safeDecodeURIComponent(trimmed);
  if (WINDOWS_ABSOLUTE_PATH_RE.test(decoded) || decoded.startsWith("\\\\")) return decoded;
  if (decoded === "~" || decoded.startsWith("~/")) return decoded;
  if (URI_SCHEME_RE.test(decoded)) return null;
  return POSIX_FILESYSTEM_ROOT_RE.test(decoded) ? decoded : null;
}

function parseSingleInlineCodeFileRef(node: MarkdownNode): ParsedWorkspaceFileRef | null {
  if (!Array.isArray(node.children) || node.children.length !== 1) return null;
  const [child] = node.children;
  if (child?.type !== "inlineCode" || typeof child.value !== "string") return null;
  return parseWorkspaceFileRef(child.value);
}

/**
 * Bind a parsed reference to the workspace that passed preflight so the click
 * reuses that exact target instead of re-running auto discovery.
 */
function applyResolvedTarget(
  ref: ParsedWorkspaceFileRef,
  target: WorkspaceFileAvailabilityTarget,
): ParsedWorkspaceFileRef {
  return {
    ...ref,
    workspace: target.workspace,
    projectId: target.projectId ?? ref.projectId ?? null,
    workspaceId: target.workspaceId ?? ref.workspaceId ?? null,
    projectName: ref.projectName ?? null,
  };
}

/** Returns the target-bound ref when the resolver confirms it is openable. */
function openableRef(
  ref: ParsedWorkspaceFileRef,
  resolve: WorkspaceFileRefResolver,
): ParsedWorkspaceFileRef | null {
  const target = resolve(ref);
  return target ? applyResolvedTarget(ref, target) : null;
}

function rewriteMarkdownTree(node: MarkdownNode, resolve: WorkspaceFileRefResolver) {
  if (!Array.isArray(node.children) || node.children.length === 0) return;
  // Existing links whose whole label is a workspace-file code span become
  // file-viewer links instead of issue/external links — but only when the
  // viewer can actually open them. Otherwise the ordinary link is preserved.
  if (node.type === "link") {
    if (!localFilesystemPathFromHref(node.url)) {
      const ref = parseSingleInlineCodeFileRef(node);
      const resolved = ref ? openableRef(ref, resolve) : null;
      if (resolved) {
        node.url = buildWorkspaceFileHref(resolved);
      }
    }
    return;
  }
  // Don't descend into other link-like or code blocks; only rewrite inlineCode within flowing text.
  if (node.type === "linkReference" || node.type === "code" || node.type === "definition" || node.type === "html") {
    return;
  }

  const nextChildren: MarkdownNode[] = [];
  for (const child of node.children) {
    if (child.type === "link" && typeof child.url === "string" && !localFilesystemPathFromHref(child.url)) {
      const destRef = parseWorkspaceFileRef(safeDecodeURIComponent(child.url));
      const resolvedDest = destRef ? openableRef(destRef, resolve) : null;
      if (resolvedDest) child.url = buildWorkspaceFileHref(resolvedDest);
    }
    if (child.type === "inlineCode" && typeof child.value === "string") {
      const ref = parseWorkspaceFileRef(child.value);
      const resolved = ref ? openableRef(ref, resolve) : null;
      if (resolved) {
        nextChildren.push(createWorkspaceFileLinkNode(resolved));
        continue;
      }
    }
    rewriteMarkdownTree(child, resolve);
    nextChildren.push(child);
  }
  node.children = nextChildren;
}

/**
 * Promote path-shaped inline code to workspace-file links, gated on `resolve`.
 *
 * The resolver doubles as the registration point: it is called exactly once per
 * candidate reference per parse, which is the set the availability registry
 * needs to check.
 */
export function createRemarkWorkspaceFileRefs(resolve: WorkspaceFileRefResolver) {
  return function remarkWorkspaceFileRefs() {
    return (tree: MarkdownNode) => {
      rewriteMarkdownTree(tree, resolve);
    };
  };
}

function collectLinkDefinitions(node: MarkdownNode, out: Map<string, string>) {
  if (node.type === "definition" && typeof node.identifier === "string" && typeof node.url === "string") {
    const key = node.identifier.toLowerCase();
    if (!out.has(key)) out.set(key, node.url);
  }
  node.children?.forEach((child) => collectLinkDefinitions(child, out));
}

function demoteLocalFileLinkChildren(node: MarkdownNode, definitions: Map<string, string>) {
  if (!Array.isArray(node.children) || node.children.length === 0) return;
  const nextChildren: MarkdownNode[] = [];
  for (const child of node.children) {
    const destination = child.type === "link" && typeof child.url === "string"
      ? child.url
      : child.type === "linkReference" && typeof child.identifier === "string"
        ? definitions.get(child.identifier.toLowerCase())
        : undefined;
    const localPath = destination === undefined ? null : localFilesystemPathFromHref(destination);
    if (localPath) {
      nextChildren.push(
        ...(child.children ?? []),
        { type: "text", value: " (" },
        { type: "inlineCode", value: localPath },
        { type: "text", value: ")" },
      );
      continue;
    }
    demoteLocalFileLinkChildren(child, definitions);
    nextChildren.push(child);
  }
  node.children = nextChildren;
}

export function createRemarkLocalFileLinkDemotion() {
  return function remarkLocalFileLinkDemotion() {
    return (tree: MarkdownNode) => {
      const definitions = new Map<string, string>();
      collectLinkDefinitions(tree, definitions);
      demoteLocalFileLinkChildren(tree, definitions);
    };
  };
}

export const WORKSPACE_FILE_HREF_PREFIX = WORKSPACE_FILE_HREF_SCHEME;
