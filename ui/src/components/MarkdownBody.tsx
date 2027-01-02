import { PatchLines } from "./PatchLines";
import { MermaidDiagramBlock } from "./MermaidDiagramBlock";
import {
  parseJsonSchemaBlock,
  parseSchemaFenceMeta,
  SchemaBlockCard,
  type ParsedFencedSchemaBlock,
} from "./SchemaBlockCard";
import { MarkdownWordStreaming, rehypeStreamingWords } from "./MarkdownWordStreaming";
import { cloneElement, createContext, isValidElement, memo, useContext, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, MessageCircle, WrapText } from "lucide-react";
import { useCoordinatorPresentation } from "./coordinator/CoordinatorPresentation";
import { useCoordinatorChatReference } from "./coordinator/CoordinatorChatReferences";
import { SidebarDocumentLink } from "./SidebarDocumentLink";
import { buildDocumentAnnotationHash, parseDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import Markdown, { defaultUrlTransform, type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "../lib/utils";
import { ANALYTICS_MASK_CLASS, ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { MarkdownUrlLink } from "./MarkdownUrlLink";
import { MarkdownRecordLink } from "./MarkdownRecordLink";
import { parseRecordLinkHref } from "../lib/record-link";
import { recognizeLinkPreview, type LinkPreviewState } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { useTheme } from "../context/ThemeContext";
import { useOptionalCompany } from "../context/CompanyContext";
import { useKnownTaskStatus } from "../context/KnownTasksContext";
import { mentionChipInlineStyle, parseMentionChipHref } from "../lib/mention-chips";
import { issuesApi } from "../api/issues";
import { ApiError } from "../api/client";
import { LockedIssueChip } from "./LockedIssueChip";
import { agentsApi } from "../api/agents";
import { getCachedIssueDetail } from "../lib/issueDetailCache";
import { queryKeys } from "../lib/queryKeys";
import { isCompanyBoardPath, parseIssueReferenceFromHref, remarkLinkIssueReferences } from "../lib/issue-reference";
import {
  createRemarkWorkspaceFileRefs,
  parseWorkspaceFileHref,
  WORKSPACE_FILE_HREF_PREFIX,
  type WorkspaceFileRefResolver,
} from "../lib/remark-workspace-file-refs";
import { remarkDocumentFormat } from "../lib/remark-document-format";
import { remarkSoftBreaks } from "../lib/remark-soft-breaks";
import { remarkGroupConsecutiveImages } from "../lib/remark-group-consecutive-images";
import { StatusIcon } from "./StatusIcon";
import { taskStatusIconProps } from "../lib/task-status-presentation";
import { WorkspaceFileLink } from "./WorkspaceFileLink";
import { ExternalObjectStatusIcon } from "./ExternalObjectStatusIcon";
import {
  externalObjectDisplayStatusLabel,
  externalObjectLivenessLabel,
  externalObjectProviderLabel,
} from "../lib/external-objects";
import { normalizeExternalObjectHref } from "../lib/external-object-href";
import { decodeLocalFilePath, isLocalAbsoluteFilePath } from "../lib/local-file-path";
import { isBoardPathWithoutPrefix } from "../lib/company-routes";
import { safeNavigableUrl } from "../lib/safe-url";
import { copyTextToClipboard } from "../lib/clipboard";
import type {
  Agent,
  ExternalObjectLivenessState,
  ExternalObjectStatusCategory,
} from "@paperclipai/shared";

function MarkdownAgentMention({ agentId, children, style }: {
  agentId: string;
  children: ReactNode;
  style?: React.CSSProperties;
}) {
  const companyId = useOptionalCompany()?.selectedCompanyId;
  // All mentions share the company list cache; never fetch one agent per chip.
  const { data: agents } = useQuery<Agent[]>({
    queryKey: queryKeys.agents.list(companyId ?? "__none__"),
    queryFn: () => agentsApi.list(companyId!),
    enabled: Boolean(companyId),
    staleTime: 60_000,
  });
  const appearance = agents?.find((agent) => agent.id === agentId)?.appearance;
  return (
    <a
      href={`/agents/${agentId}`}
      className="paperclip-mention-chip paperclip-mention-chip--agent"
      data-mention-kind="agent"
      style={{ ...mergeWrapStyle(style), ...mentionChipInlineStyle({ kind: "agent", agentId, icon: null, appearance }) }}
    >
      {children}
    </a>
  );
}

/**
 * Host-resolved external-object metadata for inline markdown decoration.
 * The renderer only consumes the host normalized fields here — plugin React
 * is never mounted inline (Phase 1B security review).
 */
export interface MarkdownExternalReference {
  providerKey: string | null;
  objectType: string | null;
  displayKey?: string | null;
  iconKey?: string | null;
  statusCategory: ExternalObjectStatusCategory;
  liveness: ExternalObjectLivenessState;
  statusLabel?: string | null;
  statusIconKey?: string | null;
  displayTitle?: string | null;
}

export type MarkdownExternalReferenceMap = Record<string, MarkdownExternalReference>;

interface MarkdownBodyProps {
  children: string;
  className?: string;
  style?: React.CSSProperties;
  softBreaks?: boolean;
  linkIssueReferences?: boolean;
  /** Opt into Obsidian-style [[target]] / [[target|label]] wikilinks. */
  enableWikiLinks?: boolean;
  /** Base href used for wikilinks when no resolver is supplied. */
  wikiLinkRoot?: string;
  /** Optional href resolver for wikilinks. Return null to leave a token as plain text. */
  resolveWikiLinkHref?: (target: string, label: string) => string | null | undefined;
  /**
   * Optional map of `normalizeExternalObjectHref(href)` → host-resolved metadata.
   * Hrefs in the markdown that resolve to one of these keys get the inline
   * status icon prefix used by §2 of the UX spec.
   */
  externalReferences?: MarkdownExternalReferenceMap;
  /** Optional resolver for relative image paths (e.g. within export packages or records) */
  resolveImageSrc?: (src: string) => string | null;
  /**
   * Optional fallback renderer when `resolveImageSrc` returns `null` for a
   * non-empty `src` (e.g. an unresolved relative path that must not fire a
   * same-origin `<img>` request). Returning `null` falls back to rendering `<img>`.
   */
  renderUnresolvedImage?: (info: { src: string; alt: string; title?: string }) => ReactNode | null;
  /** Resolve file links to app routes; null leaves the label without a link. */
  resolveLinkHref?: (href: string) => string | null;
  documentIssueId?: string;
  /** Called when a user clicks an inline image */
  onImageClick?: (src: string, image: HTMLImageElement) => void;
  /** Keep media inert as references, or omit images in compact text previews. */
  mediaMode?: "render" | "reference" | "omit";
  /**
   * Inline image sizing and grouping behavior:
   * - `"default"`: standard prose image rendering.
   * - `"thread"`: caps inline image height (<= 1/3 vh) and groups consecutive
   *   images into responsive wrapping rows for chat/comment threads.
   */
  inlineImageLayout?: "default" | "thread";
  /**
   * Resolver that decides which inline-code workspace file paths may be linked
   * to the issue file viewer. Omitting it (or returning null) leaves every
   * path-shaped code span as ordinary inline code — the fail-closed default.
   *
   * Its identity must change when previously-pending references become
   * openable, so the markdown re-parses with the new answers.
   */
  resolveWorkspaceFileRef?: WorkspaceFileRefResolver;
  /**
   * How session replay treats this text. `customer` (default) always masks.
   * `work` is for task descriptions, document bodies, artifact contents and
   * whole chat text (`chatReplayContent`):
   * it shows only when the company holds no Google or Slack data
   * (`ANALYTICS_WORK_CONTENT_CLASS`).
   */
  replayContent?: "customer" | "work";
}

const INLINE_FORMAT_TAGS = new Set(["strong", "b", "em", "i", "del", "s", "span"]);
const graphemeSegmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function splitFirstGrapheme(text: string): [string, string] {
  if (graphemeSegmenter) {
    const first = graphemeSegmenter.segment(text)[Symbol.iterator]().next().value?.segment;
    if (first) return [first, text.slice(first.length)];
  }
  const first = Array.from(text)[0] ?? text[0] ?? "";
  return [first, text.slice(first.length)];
}

function isShortAtomicLabel(children: ReactNode): boolean {
  return typeof children === "string" && children.length > 0 && children.length <= 20 && !/\s/.test(children);
}

function renderLeadingIconLabel(
  leadingIcon: ReactNode,
  children: ReactNode,
  wrapShortAtomic = false,
): ReactNode {
  if (!leadingIcon) return children;
  if (isShortAtomicLabel(children)) {
    return wrapShortAtomic
      ? <span style={{ whiteSpace: "nowrap" }}>{leadingIcon}{children}</span>
      : <>{leadingIcon}{children}</>;
  }
  if (typeof children === "string" && children.length > 0) {
    const [first, rest] = splitFirstGrapheme(children);
    return (
      <>
        <span style={{ whiteSpace: "nowrap" }}>{leadingIcon}{first}</span>
        {rest}
      </>
    );
  }
  if (
    isValidElement<{ children?: ReactNode }>(children) &&
    typeof children.type === "string" &&
    INLINE_FORMAT_TAGS.has(children.type) &&
    children.props.children != null
  ) {
    return cloneElement(
      children,
      undefined,
      renderLeadingIconLabel(leadingIcon, children.props.children, true),
    );
  }
  if (Array.isArray(children) && children.length > 0) {
    const first = children[0];
    if (
      (typeof first === "string" && first.length > 0) ||
      (isValidElement<{ children?: ReactNode }>(first) &&
        typeof first.type === "string" &&
        INLINE_FORMAT_TAGS.has(first.type) &&
        first.props.children != null)
    ) {
      return (
        <>
          {renderLeadingIconLabel(leadingIcon, first, true)}
          {children.slice(1)}
        </>
      );
    }
  }
  return <>{leadingIcon}{children}</>;
}

function inlineRefWrapStyle(
  style: React.CSSProperties | undefined,
  hasLeadingIcon: boolean,
  children: ReactNode,
): React.CSSProperties {
  return hasLeadingIcon && isShortAtomicLabel(children)
    ? { ...mergeWrapStyle(style), whiteSpace: "nowrap" }
    : mergeWrapStyle(style);
}

function MarkdownIssueLink({
  issuePathId,
  href,
  children,
  documentLink = false,
  style,
}: {
  issuePathId: string;
  href: string;
  children: ReactNode;
  documentLink?: boolean;
  style?: React.CSSProperties;
}) {
  const queryClient = useQueryClient();
  const chatReference = useCoordinatorChatReference(issuePathId);
  const knownStatus = useKnownTaskStatus(issuePathId);
  const [engaged, setEngaged] = useState(false);
  const { data, error } = useQuery({
    queryKey: queryKeys.issues.detail(issuePathId),
    // A transcript can mention dozens of tasks. Their full detail projections
    // are hover information, not prerequisites for reading this conversation.
    enabled: engaged && (!chatReference || documentLink),
    placeholderData: getCachedIssueDetail(queryClient, issuePathId),
    queryFn: () => issuesApi.get(issuePathId),
    staleTime: 60_000,
    // A private issue 404s on direct fetch (indistinguishable from deleted, by
    // design). Don't burn retries on it — settle straight to the locked chip.
    retry: (failureCount, err) =>
      !(err instanceof ApiError && err.status === 404) && failureCount < 3,
  });

  if (chatReference && !documentLink) {
    const suffix = href.match(/[?#].*$/)?.[0] ?? "";
    return <Link to={`${chatReference.href}${suffix}`} disableIssueQuicklook
      className="font-normal underline" data-mention-kind="chat" aria-label={chatReference.label}
      style={inlineRefWrapStyle(style, true, chatReference.label)}>
      {renderLeadingIconLabel(
        <MessageCircle aria-hidden className="relative -top-px mr-1 inline-block size-4 align-middle" />,
        chatReference.label,
      )}
    </Link>;
  }
  // Mention of an issue this viewer can't read → existence-only locked chip
  // (never a title or a link), matching the locked-stub treatment on edges.
  if (error instanceof ApiError && error.status === 404) {
    return <LockedIssueChip identifier={issuePathId} unavailable />;
  }

  if (documentLink) {
    return <SidebarDocumentLink href={href} variant="inline" onPointerEnter={() => setEngaged(true)} onFocus={() => setEngaged(true)}>
      <span className="underline underline-offset-4">{children}</span>
    </SidebarDocumentLink>;
  }

  const identifier = data?.identifier ?? issuePathId;
  const title = data?.title ?? identifier;
  const status = data?.status;
  // Same presentation inputs as every task view, so a covered blocked task is
  // the blue in-queue glyph here too, not the red blocked one (BUG-07).
  const statusIconProps = data && status ? taskStatusIconProps({ ...data, status })
    : knownStatus;
  const issueLabel = title !== identifier ? `Issue ${identifier}: ${title}` : `Issue ${identifier}`;

  // Until the fetch settles we don't yet know whether this viewer can read the
  // issue. Keep the mention a plain link (clickable, styled as today) but hold
  // off mounting the IssueLinkQuicklook hover preview — a Radix Popover portal —
  // until `data` confirms the issue is readable.
  //   - Correctness (PAP-16070): a private mention 404s straight to the locked
  //     chip. Mounting the quicklook popover during the loading `<Link>` only to
  //     tear the portal down and swap in a plain `<span>` chip on the 404 is the
  //     element churn that crashed the chat transcript's primary renderer (it
  //     fell through to the safe fallback). Loading link → chip stays portal-free.
  //   - Privacy: don't prefetch / hover-preview an issue of unconfirmed
  //     readability. `data-mention-pending` marks the transient state for tests.
  const pending = !data;

  return (
    <Link
      to={href}
      data-mention-kind="issue"
      disableIssueQuicklook={pending}
      data-mention-pending={pending ? "true" : undefined}
      onPointerEnter={() => setEngaged(true)}
      onFocus={() => setEngaged(true)}
      // Boxless inline mention: the unified status glyph + a regular-weight
      // underlined link, optically centered with the body text.
      className={cn("paperclip-markdown-issue-ref", "font-normal underline")}
      style={inlineRefWrapStyle(style, Boolean(statusIconProps), children)}
      title={title}
      aria-label={issueLabel}
    >
      {renderLeadingIconLabel(
        statusIconProps ? (
          <StatusIcon {...statusIconProps} size="md" className="relative -top-px mr-1 inline-block h-4 w-4 align-middle" />
        ) : null,
        children,
      )}
    </Link>
  );
}

function MarkdownExternalLink({
  href,
  reference,
  children,
  style,
}: {
  href: string;
  reference: MarkdownExternalReference;
  children: ReactNode;
  style?: React.CSSProperties;
}) {
  const provider = externalObjectProviderLabel(reference.providerKey);
  const displayKey = reference.displayKey?.trim() || provider;
  const statusLabel = externalObjectDisplayStatusLabel(reference);
  const livenessLabel = externalObjectLivenessLabel(reference.liveness);
  const livenessSuffix = reference.liveness === "fresh" || reference.liveness === "unknown"
    || livenessLabel.toLowerCase() === statusLabel.toLowerCase()
    ? ""
    : ` (${livenessLabel})`;
  const titleParts = [
    reference.displayTitle ?? `${displayKey} ${statusLabel}`,
    `${displayKey} — ${statusLabel}${livenessSuffix}`,
  ];
  const title = titleParts.filter(Boolean).join(" · ");
  if (recognizeLinkPreview(href)) {
    const knownState: LinkPreviewState = reference.statusIconKey === "git-merge" || reference.statusLabel === "Merged" ? "merged"
      : reference.statusIconKey === "git-merge-queue" || reference.statusLabel === "Queued" ? "queued"
      : reference.statusLabel === "Merge conflicts" ? "conflicts"
      : reference.statusLabel === "Draft" ? "draft"
      : reference.statusCategory === "open" ? "open"
      : reference.statusCategory === "closed" ? "closed" : "unknown";
    return <MarkdownUrlLink href={href} title={title} style={mergeWrapStyle(style)} knownState={knownState}
      externalStatus={{ category: reference.statusCategory, liveness: reference.liveness,
        ariaLabel: `${displayKey} ${statusLabel}${livenessSuffix}: ${reference.displayTitle ?? href}` }}>
      {children}
    </MarkdownUrlLink>;
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-external-link="resolved"
      data-external-status={reference.statusCategory}
      data-external-liveness={reference.liveness}
      title={title}
      aria-label={`${displayKey} ${statusLabel}${livenessSuffix}: ${reference.displayTitle ?? href}`}
      className="paperclip-markdown-external-ref"
      style={inlineRefWrapStyle(style, true, children)}
    >
      {renderLeadingIconLabel(
        <ExternalObjectStatusIcon
          category={reference.statusCategory}
          liveness={reference.liveness}
          statusIconKey={reference.statusIconKey}
          label={`${displayKey}: ${statusLabel}`}
          inline
        />,
        children,
      )}
    </a>
  );
}

const wrapAnywhereStyle: React.CSSProperties = {
  overflowWrap: "anywhere",
  wordBreak: "break-word",
};

const scrollableBlockStyle: React.CSSProperties = {
  maxWidth: "100%",
  overflowX: "auto",
};

const codeBlockActionsStyle: React.CSSProperties = {
  position: "absolute",
  top: "0.4rem",
  right: "0.4rem",
  display: "inline-flex",
  alignItems: "center",
  gap: "0.25rem",
};

export const codeBlockActionStyle: React.CSSProperties = {
  position: "static",
  opacity: 1,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "0.25rem",
  minHeight: "1.55rem",
  padding: "0.2rem 0.4rem",
  borderRadius: "calc(var(--radius) - 4px)",
  border: "1px solid color-mix(in oklab, var(--foreground) 14%, transparent)",
  backgroundColor: "var(--background)",
  color: "var(--muted-foreground)",
  fontSize: "var(--text-micro)",
  lineHeight: 1,
  cursor: "pointer",
};

const codeBlockWrapActionStyle: React.CSSProperties = {
  ...codeBlockActionStyle,
  width: "1.55rem",
  paddingInline: 0,
};

const tableCellWrapStyle: React.CSSProperties = {
  overflowWrap: "anywhere",
  wordBreak: "normal",
};

function isHtmlCommentNode(node: MarkdownAstNode) {
  return node.type === "html" && typeof node.value === "string" && /^<!--[\s\S]*-->$/.test(node.value.trim());
}

function isEscapedHtmlCommentPlaceholder(node: MarkdownAstNode) {
  if (node.type !== "text" || typeof node.value !== "string") return false;
  const value = node.value.trim();
  return /^\\?<!--(?:\s*-{0,2}>?)?$/.test(value) || /^&lt;!--(?:\s*-{0,2}(?:&gt;)?)?$/.test(value);
}

function remarkDropHtmlComments() {
  return (tree: MarkdownAstNode) => {
    const visit = (node: MarkdownAstNode) => {
      const children = node.children;
      if (!children) return;
      node.children = children.filter((child) => !isHtmlCommentNode(child) && !isEscapedHtmlCommentPlaceholder(child));
      for (const child of node.children) {
        visit(child);
      }
    };
    visit(tree);
  };
}

function mergeWrapStyle(style?: React.CSSProperties): React.CSSProperties {
  return {
    ...wrapAnywhereStyle,
    ...style,
  };
}

function mergeTableCellStyle(style?: React.CSSProperties): React.CSSProperties {
  return {
    ...tableCellWrapStyle,
    ...style,
  };
}

function mergeScrollableBlockStyle(style?: React.CSSProperties): React.CSSProperties {
  return {
    ...scrollableBlockStyle,
    ...style,
  };
}

function flattenText(value: ReactNode): string {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map((item) => flattenText(item)).join("");
  if (isValidElement<{ children?: ReactNode }>(value)) {
    return flattenText(value.props.children);
  }
  return "";
}

function extractMermaidSource(children: ReactNode): string | null {
  if (!isValidElement(children)) return null;
  const childProps = children.props as { className?: unknown; children?: ReactNode };
  if (typeof childProps.className !== "string") return null;
  if (!/\blanguage-mermaid\b/i.test(childProps.className)) return null;
  return flattenText(childProps.children).replace(/\n$/, "");
}

function extractSchemaBlockSource(children: ReactNode): ParsedFencedSchemaBlock | null {
  const code = Array.isArray(children) ? children.find(isValidElement) : children;
  if (!isValidElement(code)) return null;
  const childProps = code.props as {
    className?: unknown;
    children?: ReactNode;
    "data-paperclip-schema-ref"?: unknown;
  };
  if (typeof childProps.className !== "string") return null;
  if (!/\blanguage-json\b/i.test(childProps.className)) return null;
  const explicitRef =
    typeof childProps["data-paperclip-schema-ref"] === "string"
      ? childProps["data-paperclip-schema-ref"]
      : null;
  const rawCode = flattenText(childProps.children).replace(/\n$/, "");
  return parseJsonSchemaBlock(rawCode, explicitRef);
}

function remarkSchemaCodeBlocks() {
  return (tree: MarkdownAstNode) => {
    const visit = (node: MarkdownAstNode) => {
      if (
        node.type === "code" &&
        typeof node.lang === "string" &&
        node.lang.toLowerCase() === "json"
      ) {
        const parsedMeta = parseSchemaFenceMeta(node.meta);
        if (parsedMeta) {
          node.data = {
            ...node.data,
            hProperties: {
              ...node.data?.hProperties,
              "data-paperclip-schema-ref": parsedMeta.ref,
            },
          };
        }
      }
      if (!node.children) return;
      for (const child of node.children) {
        visit(child);
      }
    };
    visit(tree);
  };
}

function safeMarkdownUrlTransform(url: string): string {
  if (url.startsWith(WORKSPACE_FILE_HREF_PREFIX)) return url;
  if (isLocalAbsoluteFilePath(url)) return url;
  const mention = parseMentionChipHref(url);
  if (!mention) return defaultUrlTransform(url);
  if (mention.kind === "issue") return safeNavigableUrl(url) ?? "";
  return url;
}

type MarkdownAstNode = {
  type?: string;
  value?: string;
  lang?: string | null;
  meta?: string | null;
  children?: MarkdownAstNode[];
  url?: string;
  title?: string | null;
  data?: {
    hProperties?: Record<string, string>;
  };
};

type ParsedWikiLink = {
  target: string;
  label: string;
};

const WIKI_LINK_PATTERN = /\[\[([^\]\r\n]+)\]\]/g;
const WIKI_LINK_SKIP_PARENT_TYPES = new Set([
  "definition",
  "image",
  "imageReference",
  "link",
  "linkReference",
]);

function parseWikiLinkBody(body: string): ParsedWikiLink | null {
  const [rawTarget, ...rawLabelParts] = body.split("|");
  const target = rawTarget?.trim() ?? "";
  const label = rawLabelParts.length > 0 ? rawLabelParts.join("|").trim() : target;
  if (!target || target.includes("[") || target.includes("]")) return null;
  return {
    target,
    label: label || target,
  };
}

/**
 * Agents sometimes write a company link as `//PAP/agents/...`. A browser reads
 * that as a protocol-relative URL for a host named after the company prefix,
 * which leaves the app. When the "host" is exactly a known company prefix, the
 * link can only mean the company path, so render it as `/PAP/agents/...`.
 */
export function companyPathFromProtocolRelativeHref(href: string | undefined, knownPrefixes?: readonly string[]): string | undefined {
  if (!href || !knownPrefixes?.length) return href;
  const match = /^\/\/([^/?#]+)((?:[/?#].*)?)$/.exec(href.trim());
  if (!match || !knownPrefixes.includes(match[1]!)) return href;
  return `/${match[1]}${match[2] || ""}`;
}

function isCompanyIssueRoute(href: string | undefined): boolean {
  const match = /^\/([^/?#]+)\/issues\/([A-Za-z][A-Za-z0-9]*)-\d+(?:[/?#]|$)/.exec((href ?? "").trim());
  return Boolean(match && match[1]!.toLowerCase() === match[2]!.toLowerCase());
}

function isCompanyPluginRoute(pathRest: string): boolean {
  return /^\/plugins\/[^/?#]+/.test(pathRest);
}

function encodeWikiLinkTarget(target: string): string | null {
  const trimmed = target.trim();
  if (!trimmed || /^[a-z][a-z\d+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) return null;

  const hashIndex = trimmed.indexOf("#");
  const rawPath = (hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed)
    .trim()
    .replace(/^\/+/, "");
  if (
    !rawPath ||
    rawPath.includes("\\") ||
    rawPath.split("/").some((segment) => !segment || segment === "." || segment === "..")
  ) {
    return null;
  }

  const encodedPath = rawPath.split("/").map((segment) => encodeURIComponent(segment)).join("/");
  const rawHash = hashIndex >= 0 ? trimmed.slice(hashIndex + 1).trim() : "";
  return rawHash ? `${encodedPath}#${encodeURIComponent(rawHash)}` : encodedPath;
}

function defaultWikiLinkHref(target: string, wikiLinkRoot?: string): string | null {
  const encodedTarget = encodeWikiLinkTarget(target);
  if (!encodedTarget) return null;
  const root = wikiLinkRoot?.trim().replace(/\/+$/, "") ?? "";
  return root ? `${root}/${encodedTarget}` : encodedTarget;
}

function createWikiLinkNode(href: string, wikiLink: ParsedWikiLink): MarkdownAstNode {
  return {
    type: "link",
    url: href,
    title: null,
    data: {
      hProperties: {
        "data-paperclip-wiki-link": "true",
        "data-paperclip-wiki-target": wikiLink.target,
      },
    },
    children: [{ type: "text", value: wikiLink.label }],
  };
}

function splitTextByWikiLinks(
  value: string,
  options: {
    wikiLinkRoot?: string;
    resolveWikiLinkHref?: (target: string, label: string) => string | null | undefined;
  },
): MarkdownAstNode[] {
  const nodes: MarkdownAstNode[] = [];
  let lastIndex = 0;

  for (const match of value.matchAll(WIKI_LINK_PATTERN)) {
    const raw = match[0] ?? "";
    const body = match[1] ?? "";
    const start = match.index ?? 0;
    if (start > lastIndex) {
      nodes.push({ type: "text", value: value.slice(lastIndex, start) });
    }

    const wikiLink = parseWikiLinkBody(body);
    let resolvedHref: string | null = null;
    if (wikiLink) {
      if (options.resolveWikiLinkHref) {
        const customHref = options.resolveWikiLinkHref(wikiLink.target, wikiLink.label);
        resolvedHref = customHref === undefined
          ? defaultWikiLinkHref(wikiLink.target, options.wikiLinkRoot)
          : customHref;
      } else {
        resolvedHref = defaultWikiLinkHref(wikiLink.target, options.wikiLinkRoot);
      }
    }

    if (wikiLink && resolvedHref) {
      nodes.push(createWikiLinkNode(resolvedHref, wikiLink));
    } else {
      nodes.push({ type: "text", value: raw });
    }
    lastIndex = start + raw.length;
  }

  if (lastIndex < value.length) {
    nodes.push({ type: "text", value: value.slice(lastIndex) });
  }

  return nodes;
}

function transformWikiLinkChildren(
  node: MarkdownAstNode,
  options: {
    wikiLinkRoot?: string;
    resolveWikiLinkHref?: (target: string, label: string) => string | null | undefined;
  },
) {
  if (!node.children || WIKI_LINK_SKIP_PARENT_TYPES.has(node.type ?? "")) return;

  node.children = node.children.flatMap((child) => {
    if (child.type === "text" && typeof child.value === "string" && child.value.includes("[[")) {
      return splitTextByWikiLinks(child.value, options);
    }
    transformWikiLinkChildren(child, options);
    return child;
  });
}

function createRemarkWikiLinks(options: {
  wikiLinkRoot?: string;
  resolveWikiLinkHref?: (target: string, label: string) => string | null | undefined;
}) {
  return function remarkWikiLinks() {
    return (tree: MarkdownAstNode) => {
      transformWikiLinkChildren(tree, options);
    };
  };
}

function CodeBlock({
  children,
  preProps,
}: {
  children: ReactNode;
  preProps: React.HTMLAttributes<HTMLPreElement>;
}) {
  const code = Array.isArray(children) ? children.find(isValidElement) : children;
  const patchCode = isValidElement<{ className?: string; children?: ReactNode }>(code)
    && /\blanguage-(diff|patch)\b/i.test(code.props.className ?? "");
  const patchText = patchCode ? flattenText(code.props.children) : null;
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const [wrapLines, setWrapLines] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  const handleCopy = useCallback(async () => {
    const text = patchText ?? preRef.current?.innerText ?? flattenText(children);
    try {
      await copyTextToClipboard(text);
      setFailed(false);
      setCopied(true);
    } catch {
      setFailed(true);
      setCopied(true);
    }
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setCopied(false);
      setFailed(false);
    }, 1500);
  }, [children, patchText]);

  const copyLabel = failed ? "Copy failed" : copied ? "Copied!" : "Copy";
  const wrapLabel = wrapLines ? "Unwrap lines" : "Wrap lines";

  return (
    <div className="paperclip-markdown-codeblock" data-wrap-lines={wrapLines || undefined}>
      <pre
        {...preProps}
        ref={preRef}
        style={{
          ...mergeScrollableBlockStyle(preProps.style as React.CSSProperties | undefined),
          ...(wrapLines
            ? {
                overflowX: "hidden",
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
                wordBreak: "break-word",
              }
            : null),
        }}
      >
        {patchText !== null ? <code className="language-diff"><PatchLines text={patchText} /></code> : children}
      </pre>
      <div
        className="paperclip-markdown-codeblock-actions"
        style={codeBlockActionsStyle}
        data-active={copied || failed || wrapLines || undefined}
      >
        <button
          type="button"
          onClick={() => setWrapLines((value) => !value)}
          aria-label={wrapLabel}
          title={wrapLabel}
          className="paperclip-markdown-codeblock-action paperclip-markdown-codeblock-wrap"
          style={wrapLines
            ? {
                ...codeBlockWrapActionStyle,
                borderColor: "color-mix(in oklab, var(--primary) 38%, transparent)",
                color: "var(--primary)",
              }
            : codeBlockWrapActionStyle}
          aria-pressed={wrapLines}
          data-active={wrapLines || undefined}
        >
          <WrapText aria-hidden="true" className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={handleCopy}
          aria-label="Copy code"
          title={copyLabel}
          className="paperclip-markdown-codeblock-action paperclip-markdown-codeblock-copy"
          style={codeBlockActionStyle}
          data-copied={copied || undefined}
          data-failed={failed || undefined}
        >
          {copied && !failed ? (
            <Check aria-hidden="true" className="h-3.5 w-3.5" />
          ) : (
            <Copy aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          <span className="paperclip-markdown-codeblock-action-label">{copyLabel}</span>
        </button>
      </div>
    </div>
  );
}

interface MarkdownRenderContextValue {
  theme: string;
  coordinator: boolean;
  linkIssueReferences: boolean;
  externalReferenceLookup: MarkdownExternalReferenceMap | null;
  resolveImageSrc?: (src: string) => string | null;
  renderUnresolvedImage?: (info: { src: string; alt: string; title?: string }) => ReactNode | null;
  resolveLinkHref?: (href: string) => string | null;
  onImageClick?: (src: string, image: HTMLImageElement) => void;
  mediaMode: "render" | "reference" | "omit";
  replayContent: "customer" | "work";
  knownPrefixes?: string[];
  knownPrefixSet?: Set<string>;
}

const DEFAULT_MARKDOWN_RENDER_CONTEXT: MarkdownRenderContextValue = {
  theme: "light",
  coordinator: false,
  linkIssueReferences: true,
  externalReferenceLookup: null,
  mediaMode: "render",
  replayContent: "customer",
};

const MarkdownRenderContext = createContext<MarkdownRenderContextValue>(DEFAULT_MARKDOWN_RENDER_CONTEXT);

const MarkdownParagraph: NonNullable<Components["p"]> = ({
  node: _node,
  style: paragraphStyle,
  children: paragraphChildren,
  ...paragraphProps
}) => (
  <p {...paragraphProps} style={mergeWrapStyle(paragraphStyle as React.CSSProperties | undefined)}>
    {paragraphChildren}
  </p>
);

const MarkdownListItem: NonNullable<Components["li"]> = ({
  node: _node,
  style: listItemStyle,
  children: listItemChildren,
  ...listItemProps
}) => (
  <li {...listItemProps} style={mergeWrapStyle(listItemStyle as React.CSSProperties | undefined)}>
    {listItemChildren}
  </li>
);

const MarkdownBlockquote: NonNullable<Components["blockquote"]> = ({
  node: _node,
  style: blockquoteStyle,
  children: blockquoteChildren,
  ...blockquoteProps
}) => (
  <blockquote {...blockquoteProps} style={mergeWrapStyle(blockquoteStyle as React.CSSProperties | undefined)}>
    {blockquoteChildren}
  </blockquote>
);

const MarkdownTable: NonNullable<Components["table"]> = ({
  node: _node,
  style: tableStyle,
  children: tableChildren,
  ...tableProps
}) => (
  <div
    className="paperclip-markdown-table-scroll max-w-full overflow-x-auto"
    role="region"
    aria-label="Scrollable table"
    tabIndex={0}
  >
    <table {...tableProps} style={tableStyle as React.CSSProperties | undefined}>
      {tableChildren}
    </table>
  </div>
);

const MarkdownTd: NonNullable<Components["td"]> = ({
  node: _node,
  style: tableCellStyle,
  children: tableCellChildren,
  ...tableCellProps
}) => (
  <td {...tableCellProps} style={mergeTableCellStyle(tableCellStyle as React.CSSProperties | undefined)}>
    {tableCellChildren}
  </td>
);

const MarkdownTh: NonNullable<Components["th"]> = ({
  node: _node,
  style: tableHeaderStyle,
  children: tableHeaderChildren,
  ...tableHeaderProps
}) => (
  <th {...tableHeaderProps} style={mergeTableCellStyle(tableHeaderStyle as React.CSSProperties | undefined)}>
    {tableHeaderChildren}
  </th>
);

const MarkdownPre: NonNullable<Components["pre"]> = ({ node: _node, children: preChildren, ...preProps }) => {
  const { mediaMode, theme, replayContent } = useContext(MarkdownRenderContext);
  const mermaidSource = extractMermaidSource(preChildren);
  if (mermaidSource && mediaMode === "render") {
    return <MermaidDiagramBlock source={mermaidSource} darkMode={theme === "dark"} replayContent={replayContent} />;
  }
  const schemaBlock = mediaMode === "render" ? extractSchemaBlockSource(preChildren) : null;
  if (schemaBlock) {
    return <SchemaBlockCard block={schemaBlock.block} rawJson={schemaBlock.rawJson} />;
  }
  return <CodeBlock preProps={preProps}>{preChildren}</CodeBlock>;
};

const MarkdownCode: NonNullable<Components["code"]> = ({
  node: _node,
  style: codeStyle,
  children: codeChildren,
  ...codeProps
}) => (
  <code {...codeProps} style={mergeWrapStyle(codeStyle as React.CSSProperties | undefined)}>
    {codeChildren}
  </code>
);

const MarkdownAnchor: NonNullable<Components["a"]> = ({
  node: _node,
  href: rawHref,
  style: linkStyle,
  children: linkChildren,
  ...anchorProps
}) => {
  const {
    coordinator,
    linkIssueReferences,
    externalReferenceLookup,
    resolveLinkHref,
    knownPrefixes,
    knownPrefixSet,
  } = useContext(MarkdownRenderContext);
  const href = companyPathFromProtocolRelativeHref(rawHref, knownPrefixes);
  const issueRef = linkIssueReferences ? parseIssueReferenceFromHref(href, knownPrefixSet) : null;
  const companyPath = (href ?? "").replace(/^\/+/, "");
  const firstSegment = companyPath.split(/[/?#]/, 1)[0]?.toUpperCase() ?? "";
  const companyPathRest = companyPath.slice(firstSegment.length).split(/[?#]/, 1)[0] ?? "";
  const companyRoute = Boolean(
    firstSegment
      && knownPrefixSet?.has(firstSegment)
      && (isBoardPathWithoutPrefix(companyPathRest) || isCompanyPluginRoute(companyPathRest)),
  );
  if (isLocalAbsoluteFilePath(href) && !companyRoute && !isCompanyIssueRoute(href)) {
    return (
      <span title="Local file path. It cannot be opened from the browser; attach the file to the task to share it with reviewers.">
        {linkChildren} <code>{decodeLocalFilePath(href ?? "")}</code>
      </span>
    );
  }
  const workspaceFileRef = parseWorkspaceFileHref(href);
  if (workspaceFileRef) {
    return (
      <WorkspaceFileLink
        workspaceFileRef={workspaceFileRef}
        label={linkChildren}
        className={typeof anchorProps.className === "string" ? anchorProps.className : undefined}
      />
    );
  }

  const dataProps = anchorProps as Record<string, unknown>;
  const isWikiLink = dataProps["data-paperclip-wiki-link"] === "true";
  if (isWikiLink && href && !/^[a-z][a-z\d+.-]*:/i.test(href) && !href.startsWith("//")) {
    return (
      <Link
        to={href}
        {...anchorProps}
        rel="noreferrer"
        style={mergeWrapStyle(linkStyle as React.CSSProperties | undefined)}
      >
        {linkChildren}
      </Link>
    );
  }

  const documentHash = href?.includes("#") ? href.slice(href.indexOf("#")) : null;
  const documentLink = Boolean(coordinator && documentHash && parseDocumentAnnotationHash(documentHash));
  if (documentLink && href?.startsWith("#")) {
    return (
      <SidebarDocumentLink href={href} variant="inline">
        <span className="underline underline-offset-4">{linkChildren}</span>
      </SidebarDocumentLink>
    );
  }
  if (issueRef) {
    return (
      <MarkdownIssueLink
        issuePathId={issueRef.issuePathId}
        href={issueRef.href}
        documentLink={documentLink}
        style={linkStyle as React.CSSProperties | undefined}
      >
        {linkChildren}
      </MarkdownIssueLink>
    );
  }

  const recordRef = parseRecordLinkHref(href);
  if (recordRef) {
    return (
      <MarkdownRecordLink
        parsed={recordRef}
        title={anchorProps.title}
        style={mergeWrapStyle(linkStyle as React.CSSProperties | undefined)}
      >
        {linkChildren}
      </MarkdownRecordLink>
    );
  }

  const parsed = href ? parseMentionChipHref(href) : null;
  if (parsed) {
    if (parsed.kind === "agent") {
      return (
        <MarkdownAgentMention agentId={parsed.agentId} style={linkStyle as React.CSSProperties | undefined}>
          {linkChildren}
        </MarkdownAgentMention>
      );
    }
    const targetHref = parsed.kind === "project"
      ? `/projects/${parsed.projectId}`
      : parsed.kind === "issue"
        ? `/issues/${parsed.identifier}`
        : parsed.kind === "skill"
          ? `/skills/${parsed.skillId}`
          : parsed.kind === "routine"
            ? `/routines/${parsed.routineId}`
            : "/company/settings/access";
    const chipClassName = cn(
      "paperclip-mention-chip",
      `paperclip-mention-chip--${parsed.kind}`,
      parsed.kind === "project" && "paperclip-project-mention-chip",
    );
    const chipStyle = { ...mergeWrapStyle(linkStyle as React.CSSProperties | undefined), ...mentionChipInlineStyle(parsed) };
    if (parsed.kind === "issue") {
      return (
        <Link
          to={targetHref}
          className={chipClassName}
          data-mention-kind={parsed.kind}
          style={chipStyle}
        >
          {linkChildren}
        </Link>
      );
    }
    return (
      <a
        href={targetHref}
        className={chipClassName}
        data-mention-kind={parsed.kind}
        style={chipStyle}
      >
        {linkChildren}
      </a>
    );
  }
  const externalReference = href && externalReferenceLookup
    ? externalReferenceLookup[normalizeExternalObjectHref(href) ?? ""] ?? null
    : null;
  if (externalReference && href) {
    return (
      <MarkdownExternalLink
        href={href}
        reference={externalReference}
        style={linkStyle as React.CSSProperties | undefined}
      >
        {linkChildren}
      </MarkdownExternalLink>
    );
  }

  const resolvedHref = href && resolveLinkHref ? resolveLinkHref(href) : href;
  if (resolveLinkHref && resolvedHref !== href) {
    return resolvedHref ? (
      <Link to={resolvedHref} style={mergeWrapStyle(linkStyle as React.CSSProperties | undefined)}>
        {linkChildren}
      </Link>
    ) : <>{linkChildren}</>;
  }
  if (href && isCompanyBoardPath(href, knownPrefixes)) {
    return (
      <Link to={href} title={anchorProps.title} style={mergeWrapStyle(linkStyle as React.CSSProperties | undefined)}>
        {linkChildren}
      </Link>
    );
  }
  return (
    <MarkdownUrlLink href={href} title={anchorProps.title} style={mergeWrapStyle(linkStyle as React.CSSProperties | undefined)}>
      {linkChildren}
    </MarkdownUrlLink>
  );
};

const MarkdownOmitImg: NonNullable<Components["img"]> = () => null;

const MarkdownReferenceImg: NonNullable<Components["img"]> = ({ src, alt, title }) => (
  <span data-markdown-image-reference title={title}>
    Image: {alt || "Untitled image"}{src ? ` (${src})` : ""}
  </span>
);

const MarkdownCustomImg: NonNullable<Components["img"]> = ({
  node: _node,
  src,
  alt,
  title,
  loading,
  decoding,
  ...imgProps
}) => {
  const { resolveImageSrc, renderUnresolvedImage, onImageClick } = useContext(MarkdownRenderContext);
  const resolved = resolveImageSrc && src ? resolveImageSrc(src) : null;
  if (resolved === null && src && renderUnresolvedImage) {
    const fallback = renderUnresolvedImage({ src, alt: alt ?? "", title });
    if (fallback !== null) {
      return <>{fallback}</>;
    }
  }
  const finalSrc = resolved ?? src;
  const clickSrc = onImageClick ? safeNavigableUrl(finalSrc) : null;
  return (
    <img
      {...imgProps}
      src={finalSrc}
      alt={alt ?? ""}
      title={title}
      loading={loading ?? "lazy"}
      decoding={decoding ?? "async"}
      data-markdown-image="true"
      role={clickSrc ? "button" : undefined}
      tabIndex={clickSrc ? 0 : undefined}
      aria-label={clickSrc ? `Open image: ${alt || "Untitled image"}` : undefined}
      onClick={onImageClick && clickSrc ? (e) => {
        e.preventDefault();
        e.stopPropagation();
        onImageClick(clickSrc, e.currentTarget);
      } : undefined}
      onKeyDown={onImageClick && clickSrc ? (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        e.stopPropagation();
        onImageClick(clickSrc, e.currentTarget);
      } : undefined}
      className={cn(imgProps.className, clickSrc && "cursor-pointer")}
    />
  );
};

const BASE_MARKDOWN_COMPONENTS: Components = {
  p: MarkdownParagraph,
  li: MarkdownListItem,
  blockquote: MarkdownBlockquote,
  table: MarkdownTable,
  td: MarkdownTd,
  th: MarkdownTh,
  pre: MarkdownPre,
  code: MarkdownCode,
  a: MarkdownAnchor,
};

const MARKDOWN_COMPONENTS_OMIT_IMG: Components = {
  ...BASE_MARKDOWN_COMPONENTS,
  img: MarkdownOmitImg,
};

const MARKDOWN_COMPONENTS_REFERENCE_IMG: Components = {
  ...BASE_MARKDOWN_COMPONENTS,
  img: MarkdownReferenceImg,
};

const MARKDOWN_COMPONENTS_CUSTOM_IMG: Components = {
  ...BASE_MARKDOWN_COMPONENTS,
  img: MarkdownCustomImg,
};

function MarkdownBodyImpl({
  children,
  className,
  style,
  softBreaks = true,
  linkIssueReferences = true,
  enableWikiLinks = false,
  wikiLinkRoot,
  resolveWikiLinkHref,
  externalReferences,
  resolveImageSrc,
  renderUnresolvedImage,
  resolveLinkHref,
  documentIssueId,
  onImageClick,
  mediaMode = "render",
  inlineImageLayout = "default",
  resolveWorkspaceFileRef,
  replayContent = "customer",
}: MarkdownBodyProps) {
  const { theme } = useTheme();
  const coordinator = useCoordinatorPresentation();
  const streamWords = useContext(MarkdownWordStreaming);
  const scopedUrlTransform = useCallback((url: string, key: string) => {
    const safeUrl = safeMarkdownUrlTransform(url);
    const target = key === "href" && documentIssueId ? parseDocumentAnnotationHash(safeUrl) : null;
    return target && !target.documentIssueId ? buildDocumentAnnotationHash({ ...target, documentIssueId }) : safeUrl;
  }, [documentIssueId]);
  // Read company prefixes non-throwingly: MarkdownBody renders in surfaces that
  // may lack a CompanyProvider. A null context (or no companies yet) leaves
  // knownPrefixes undefined, which keeps issue auto-linking permissive.
  const company = useOptionalCompany();
  const companies = company?.companies;
  const knownPrefixesKey = companies?.length
    ? companies.map((c) => c.issuePrefix).join("\0")
    : "";
  const knownPrefixes = useMemo(
    () => (knownPrefixesKey ? knownPrefixesKey.split("\0") : undefined),
    [knownPrefixesKey],
  );
  const knownPrefixSet = useMemo(
    () => (knownPrefixes ? new Set(knownPrefixes.map((prefix) => prefix.toUpperCase())) : undefined),
    [knownPrefixes],
  );
  const externalReferenceLookup = useMemo<MarkdownExternalReferenceMap | null>(() => {
    if (!externalReferences) return null;
    const lookup: MarkdownExternalReferenceMap = {};
    for (const [key, value] of Object.entries(externalReferences)) {
      const normalized = normalizeExternalObjectHref(key) ?? key;
      lookup[normalized] = value;
    }
    return lookup;
  }, [externalReferences]);
  const remarkPlugins = useMemo<NonNullable<Options["remarkPlugins"]>>(() => {
    const plugins: NonNullable<Options["remarkPlugins"]> = [
      remarkGfm,
      remarkDocumentFormat,
      remarkDropHtmlComments,
      remarkSchemaCodeBlocks,
    ];
    if (enableWikiLinks) {
      plugins.push(createRemarkWikiLinks({ wikiLinkRoot, resolveWikiLinkHref }));
    }
    if (resolveWorkspaceFileRef) {
      plugins.push(createRemarkWorkspaceFileRefs(resolveWorkspaceFileRef));
    }
    if (linkIssueReferences) {
      plugins.push([remarkLinkIssueReferences, { knownPrefixes }]);
    }
    if (softBreaks) {
      plugins.push(remarkSoftBreaks);
    }
    if (inlineImageLayout === "thread" && mediaMode === "render") {
      plugins.push(remarkGroupConsecutiveImages);
    }
    return plugins;
  }, [enableWikiLinks, wikiLinkRoot, resolveWikiLinkHref, resolveWorkspaceFileRef, linkIssueReferences, knownPrefixes, softBreaks, inlineImageLayout, mediaMode]);
  const renderContext = useMemo<MarkdownRenderContextValue>(
    () => ({
      theme,
      coordinator,
      linkIssueReferences,
      externalReferenceLookup,
      resolveImageSrc,
      renderUnresolvedImage,
      resolveLinkHref,
      onImageClick,
      mediaMode,
      replayContent,
      knownPrefixes,
      knownPrefixSet,
    }),
    [
      theme,
      coordinator,
      linkIssueReferences,
      externalReferenceLookup,
      resolveImageSrc,
      renderUnresolvedImage,
      resolveLinkHref,
      onImageClick,
      mediaMode,
      replayContent,
      knownPrefixes,
      knownPrefixSet,
    ],
  );
  const components =
    mediaMode === "omit"
      ? MARKDOWN_COMPONENTS_OMIT_IMG
      : mediaMode === "reference"
        ? MARKDOWN_COMPONENTS_REFERENCE_IMG
        : resolveImageSrc || renderUnresolvedImage || onImageClick
          ? MARKDOWN_COMPONENTS_CUSTOM_IMG
          : BASE_MARKDOWN_COMPONENTS;

  return (
    <div
      className={cn(
        "paperclip-markdown prose prose-sm min-w-0 max-w-full break-words overflow-hidden",
        inlineImageLayout === "thread" && "paperclip-markdown-thread-images",
        theme === "dark" && "prose-invert",
        // Customer content always masks in session replay; work content masks
        // unless the company holds no Google or Slack data. Autocapture skips both.
        replayContent === "work" ? ANALYTICS_WORK_CONTENT_CLASS : ANALYTICS_MASK_CLASS,
        className,
      )}
      style={mergeWrapStyle(style)}
    >
      <MarkdownRenderContext.Provider value={renderContext}>
        <Markdown
          remarkPlugins={remarkPlugins}
          rehypePlugins={streamWords ? [rehypeStreamingWords] : undefined}
          components={components}
          urlTransform={documentIssueId ? scopedUrlTransform : safeMarkdownUrlTransform}
        >
          {children}
        </Markdown>
      </MarkdownRenderContext.Provider>
    </div>
  );
}

export const MarkdownBody = memo(MarkdownBodyImpl);
