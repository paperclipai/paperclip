import type { CompanyRecordDetail, RecordHydratedAttachment } from "@paperclipai/shared";
import { extractCompanyPrefixFromPath } from "./company-routes.js";

export interface ParsedRecordLink {
  recordId: string;
  databasePath: string | null;
  companyPrefix: string | null;
  /** App-relative navigation path for `<Link to={...}>`. */
  href: string;
}

export interface RecordPreviewPropertyChip {
  key: string;
  label: string;
  value: string;
  isStatus: boolean;
}

const PRIORITY_PROPERTY_KEYS = [
  "status",
  "state",
  "stage",
  "channel",
  "type",
  "category",
  "wave",
  "tier",
  "priority",
  "owner_decision",
  "decision",
] as const;

const SKIPPED_PROPERTY_KEY_RE = /(?:^|_)(?:id|url|href|link|slug|hash|token|secret|key)$/i;

function safeDecodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function isValidRecordId(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed.startsWith(":") || trimmed === "." || trimmed === "..") return false;
  return !/[\s/?#\\]/.test(trimmed);
}

/**
 * Recognizes internal Paperclip Record URLs (both app-relative paths and
 * same-origin HTTP(S) URLs), including both canonical `/databases/*` paths and
 * legacy `/records/*` paths (which redirect to `/databases/*`):
 * - `/databases/item/:recordId` (or `/records/item/:recordId`)
 * - `/:companyPrefix/databases/item/:recordId` (or `/:companyPrefix/records/item/:recordId`)
 * - `/databases/:databasePath?record=:recordId` (or `/records/:databasePath?record=:recordId`)
 * - `/:companyPrefix/databases/:databasePath?record=:recordId` (or `/:companyPrefix/records/:databasePath?record=:recordId`)
 *
 * Third-party origins always return `null`.
 */
export function parseRecordLinkHref(
  href: string | null | undefined,
  currentOrigin?: string | null,
): ParsedRecordLink | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed.length > 2048) return null;

  let pathname: string;
  let search: string;
  let hash: string;

  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    const origin =
      currentOrigin !== undefined
        ? currentOrigin
        : typeof window !== "undefined"
          ? window.location.origin
          : null;
    if (!origin || url.origin !== origin) return null;
    pathname = url.pathname;
    search = url.search;
    hash = url.hash;
  } else if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    let url: URL;
    try {
      url = new URL(trimmed, "https://paperclip.local");
    } catch {
      return null;
    }
    pathname = url.pathname;
    search = url.search;
    hash = url.hash;
  } else {
    return null;
  }

  const segments = pathname.split("/").filter(Boolean);
  if (segments.length < 2) return null;

  const companyPrefix = extractCompanyPrefixFromPath(pathname);
  const startIndex = companyPrefix ? 1 : 0;
  const rootSegment = segments[startIndex]?.toLowerCase();
  if (rootSegment !== "databases" && rootSegment !== "records") return null;

  const rest = segments.slice(startIndex + 1);
  const appRelativeHref = `${pathname}${search}${hash}`;

  // Pattern 1: /(:prefix/)?(databases|records)/item/:recordId
  if (rest[0]?.toLowerCase() === "item" && rest.length === 2) {
    const decoded = safeDecodeSegment(rest[1]!);
    if (!decoded || !isValidRecordId(decoded)) return null;
    return {
      recordId: decoded,
      databasePath: null,
      companyPrefix,
      href: appRelativeHref,
    };
  }

  // Pattern 2: /(:prefix/)?(databases|records)/:databasePath?record=:recordId
  if (rest.length >= 1 && search) {
    const params = new URLSearchParams(search);
    const queryRecordId = params.get("record");
    if (queryRecordId && isValidRecordId(queryRecordId)) {
      const decodedSegments = rest.map(safeDecodeSegment);
      if (decodedSegments.some((seg) => !seg)) return null;
      return {
        recordId: queryRecordId.trim(),
        databasePath: (decodedSegments as string[]).join("/"),
        companyPrefix,
        href: appRelativeHref,
      };
    }
  }

  return null;
}

function humanizePropertyKey(key: string): string {
  return key
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function formatScalarPropertyValue(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 48) return null;
    if (/^https?:\/\//i.test(trimmed)) return null;
    return trimmed;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === "boolean") {
    return value ? "Yes" : "No";
  }
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")) {
    const joined = value.map((item) => item.trim()).filter(Boolean).slice(0, 3).join(", ");
    if (!joined || joined.length > 48) return null;
    return joined;
  }
  return null;
}

/**
 * Picks up to `maxChips` concise scalar properties from a record for hover
 * preview display, prioritizing status/stage/channel/type fields.
 */
export function extractRecordPreviewProperties(
  record: Pick<CompanyRecordDetail, "properties">,
  maxChips = 3,
): RecordPreviewPropertyChip[] {
  const entries = Object.entries(record.properties ?? {});
  if (entries.length === 0) return [];

  const scored: Array<{ chip: RecordPreviewPropertyChip; rank: number }> = [];
  for (const [key, rawValue] of entries) {
    if (SKIPPED_PROPERTY_KEY_RE.test(key)) continue;
    const formatted = formatScalarPropertyValue(rawValue);
    if (!formatted) continue;
    const lowerKey = key.toLowerCase();
    const priorityIndex = PRIORITY_PROPERTY_KEYS.indexOf(
      lowerKey as (typeof PRIORITY_PROPERTY_KEYS)[number],
    );
    const isStatus = lowerKey === "status" || lowerKey === "state" || lowerKey === "stage";
    scored.push({
      chip: {
        key,
        label: humanizePropertyKey(key),
        value: formatted,
        isStatus,
      },
      rank: priorityIndex >= 0 ? priorityIndex : PRIORITY_PROPERTY_KEYS.length,
    });
  }

  scored.sort((a, b) => a.rank - b.rank);
  return scored.slice(0, maxChips).map((entry) => entry.chip);
}

/**
 * Strips Markdown syntax from a record's page body into a clean plain-text
 * excerpt suitable for a compact hover preview card.
 */
export function extractRecordPreviewSnippet(
  body: string | null | undefined,
  maxLength = 180,
): string | null {
  if (!body) return null;
  const plain = body
    // Remove fenced code blocks' fence lines, keep inner text minimal
    .replace(/```[^\n]*\n([\s\S]*?)```/g, "$1")
    // Remove images ![alt](url)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    // Convert links [label](url) -> label
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    // Strip ATX heading markers
    .replace(/^#{1,6}\s+/gm, "")
    // Strip blockquote & list markers
    .replace(/^\s*(?:>\s*|[-*+]\s+|\d+\.\s+)/gm, "")
    // Strip inline formatting (**bold**, *italic*, `code`, ~~strike~~)
    .replace(/(\*\*|__|~~|`|\*|_)/g, "")
    // Strip horizontal rules
    .replace(/^\s*(?:---+|\*\*\*+|___+)\s*$/gm, " ")
    // Collapse whitespace
    .replace(/\s+/g, " ")
    .trim();

  if (!plain) return null;
  if (plain.length <= maxLength) return plain;

  const sliced = plain.slice(0, maxLength);
  const lastSpace = sliced.lastIndexOf(" ");
  const boundary = lastSpace >= Math.floor(maxLength * 0.6) ? sliced.slice(0, lastSpace) : sliced;
  return `${boundary.trimEnd()}…`;
}

function isImageAttachment(att: RecordHydratedAttachment): boolean {
  if (!att.contentPath) return false;
  return att.mediaKind === "image" || att.contentType.toLowerCase().startsWith("image/");
}

/**
 * Finds the first image attachment on a record (checking both top-level
 * `attachments` and `attachmentsByColumnId`) for hover preview thumbnail display.
 */
export function extractRecordPreviewThumbnail(
  record: Pick<CompanyRecordDetail, "attachments" | "attachmentsByColumnId">,
): RecordHydratedAttachment | null {
  if (Array.isArray(record.attachments)) {
    const found = record.attachments.find(isImageAttachment);
    if (found) return found;
  }
  if (record.attachmentsByColumnId) {
    for (const list of Object.values(record.attachmentsByColumnId)) {
      if (!Array.isArray(list)) continue;
      const found = list.find(isImageAttachment);
      if (found) return found;
    }
  }
  return null;
}
