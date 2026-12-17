import type {
  CompanyRecord,
  RecordHydratedAttachment,
} from "@paperclipai/shared";

/**
 * A single image attachment eligible for resolving relative markdown image
 * references inside a Record document body.
 *
 * Security / privacy boundary:
 * - Only attachments from the current record (tier 1) and viewer-authorized,
 *   non-redacted 1-hop related records (tier 2) may be supplied here.
 * - Never populate this from company-wide searches or redacted relation items.
 */
export interface RecordMarkdownImageCandidate {
  attachment: RecordHydratedAttachment;
  /** 1 = direct attachment on this record, 2 = attachment on a visible 1-hop related record. */
  tier: 1 | 2;
  /** Optional context (e.g. related record title) used strictly for tie-breaking. */
  contextText?: string | null;
}

interface IndexedImageCandidate {
  attachment: RecordHydratedAttachment;
  tier: 1 | 2;
  basenameLower: string;
  stemLower: string;
  extLower: string;
  tokens: ReadonlySet<string>;
  createdAtMs: number;
}

export interface RecordMarkdownImageIndex {
  byBasename: ReadonlyMap<string, readonly IndexedImageCandidate[]>;
  byExtension: ReadonlyMap<string, readonly IndexedImageCandidate[]>;
  byContentPath: ReadonlyMap<string, RecordHydratedAttachment>;
}

const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const TRUSTED_ASSET_CONTENT_PATH_RE =
  /^\/api\/(?:assets|attachments)\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+\/content(?:$|\?)/;

function splitFilename(filename: string): {
  basenameLower: string;
  stemLower: string;
  extLower: string;
} {
  const normalized = filename.trim().replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  const base = (lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized).trim();
  const basenameLower = base.toLowerCase();
  const lastDot = basenameLower.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === basenameLower.length - 1) {
    return { basenameLower, stemLower: basenameLower, extLower: "" };
  }
  return {
    basenameLower,
    stemLower: basenameLower.slice(0, lastDot),
    extLower: basenameLower.slice(lastDot + 1),
  };
}

function tokenizeText(input: string): string[] {
  return input
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Returns true when `src` is a relative filesystem/repo-style image path
 * (e.g. `./screenshots/light/hero.png`, `../images/a.png`, `hero.png`) that
 * cannot resolve natively on `/records/item/:id`.
 *
 * Explicitly rejects absolute URLs, protocol-relative URLs (`//...`),
 * root-relative paths (`/api/assets/...`), hash fragments (`#...`),
 * backslash-prefixed paths, empty strings, and control characters.
 */
export function isRelativeMarkdownImagePath(src: string | null | undefined): boolean {
  if (!src) return false;
  if (CONTROL_CHAR_RE.test(src)) return false;
  const trimmed = src.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || trimmed.startsWith("#")) {
    return false;
  }
  if (URI_SCHEME_RE.test(trimmed)) {
    return false;
  }
  return true;
}

/**
 * Only image attachments backed by a same-origin Paperclip `/api/assets/.../content`
 * URL may be resolved from a relative markdown image path.
 */
export function isTrustedRecordImageAttachment(
  attachment: RecordHydratedAttachment | null | undefined,
): attachment is RecordHydratedAttachment {
  if (!attachment) return false;
  if (attachment.mediaKind !== "image") return false;
  if (!attachment.filename?.trim()) return false;
  if (!TRUSTED_ASSET_CONTENT_PATH_RE.test(attachment.contentPath)) return false;
  return true;
}

/**
 * Extracts Tier 2 image candidates from already-loaded, viewer-authorized
 * 1-hop related records, including both page-level (`attachments`) and
 * file-column (`attachmentsByColumnId`) image attachments.
 */
export function extractRelatedRecordImageCandidates(
  records: readonly CompanyRecord[],
): RecordMarkdownImageCandidate[] {
  const candidates: RecordMarkdownImageCandidate[] = [];
  const seenAssetIds = new Set<string>();
  const addAttachment = (att: RecordHydratedAttachment, contextText: string) => {
    if (!isTrustedRecordImageAttachment(att)) return;
    if (seenAssetIds.has(att.assetId)) return;
    seenAssetIds.add(att.assetId);
    candidates.push({
      attachment: att,
      tier: 2,
      contextText,
    });
  };
  for (const rec of records) {
    if (Array.isArray(rec.attachments)) {
      for (const att of rec.attachments) {
        addAttachment(att, rec.title);
      }
    }
    const byCol = rec.attachmentsByColumnId;
    if (!byCol) continue;
    for (const colAttachments of Object.values(byCol)) {
      if (!Array.isArray(colAttachments)) continue;
      for (const att of colAttachments) {
        addAttachment(att, rec.title);
      }
    }
  }
  return candidates;
}

export function buildRecordMarkdownImageIndex(
  directAttachments: readonly RecordHydratedAttachment[],
  relatedCandidates: readonly RecordMarkdownImageCandidate[] = [],
): RecordMarkdownImageIndex {
  const byBasename = new Map<string, IndexedImageCandidate[]>();
  const byExtension = new Map<string, IndexedImageCandidate[]>();
  const byContentPath = new Map<string, RecordHydratedAttachment>();
  const seenKey = new Set<string>();

  const addCandidate = (candidate: RecordMarkdownImageCandidate) => {
    const { attachment, tier, contextText } = candidate;
    if (!isTrustedRecordImageAttachment(attachment)) return;

    const dedupeKey = `${tier}:${attachment.assetId}`;
    if (seenKey.has(dedupeKey)) return;
    seenKey.add(dedupeKey);

    if (!byContentPath.has(attachment.contentPath)) {
      byContentPath.set(attachment.contentPath, attachment);
    }

    const { basenameLower, stemLower, extLower } = splitFilename(attachment.filename);
    if (!basenameLower) return;

    const tokens = new Set<string>([
      ...tokenizeText(attachment.filename),
      ...(contextText ? tokenizeText(contextText) : []),
    ]);
    const parsedTime = Date.parse(attachment.createdAt);
    const indexed: IndexedImageCandidate = {
      attachment,
      tier,
      basenameLower,
      stemLower,
      extLower,
      tokens,
      createdAtMs: Number.isFinite(parsedTime) ? parsedTime : 0,
    };

    const existingBase = byBasename.get(basenameLower);
    if (existingBase) {
      existingBase.push(indexed);
    } else {
      byBasename.set(basenameLower, [indexed]);
    }

    if (extLower) {
      const existingExt = byExtension.get(extLower);
      if (existingExt) {
        existingExt.push(indexed);
      } else {
        byExtension.set(extLower, [indexed]);
      }
    }
  };

  for (const att of directAttachments) {
    addCandidate({ attachment: att, tier: 1 });
  }
  for (const candidate of relatedCandidates) {
    addCandidate(candidate);
  }

  return { byBasename, byExtension, byContentPath };
}

function parseRelativeImagePath(src: string): {
  basenameLower: string;
  stemLower: string;
  extLower: string;
  dirTokens: readonly string[];
} | null {
  const withoutHashOrQuery = src.trim().split(/[?#]/, 1)[0] ?? "";
  const normalized = withoutHashOrQuery.replace(/\\/g, "/");
  const rawSegments = normalized
    .split("/")
    .map((segment) => safeDecodeSegment(segment).trim())
    .filter((segment) => segment.length > 0 && segment !== "." && segment !== "..");

  if (rawSegments.length === 0) return null;

  const rawBasename = rawSegments[rawSegments.length - 1]!;
  const { basenameLower, stemLower, extLower } = splitFilename(rawBasename);
  if (!basenameLower) return null;

  const dirTokenSet = new Set<string>();
  for (let i = 0; i < rawSegments.length - 1; i += 1) {
    for (const token of tokenizeText(rawSegments[i]!)) {
      dirTokenSet.add(token);
    }
  }

  return {
    basenameLower,
    stemLower,
    extLower,
    dirTokens: Array.from(dirTokenSet),
  };
}

function isStemVariantMatch(
  candidateStem: string,
  targetStem: string,
  dirTokens: readonly string[],
): boolean {
  if (!targetStem || dirTokens.length === 0) return false;
  for (const token of dirTokens) {
    if (
      candidateStem === `${targetStem}-${token}` ||
      candidateStem === `${targetStem}_${token}` ||
      candidateStem === `${token}-${targetStem}` ||
      candidateStem === `${token}_${targetStem}`
    ) {
      return true;
    }
  }
  return false;
}

function compareMatches(
  a: { candidate: IndexedImageCandidate; exact: boolean; dirScore: number; themeBonus: number },
  b: { candidate: IndexedImageCandidate; exact: boolean; dirScore: number; themeBonus: number },
): number {
  // 1. Direct record attachments always beat 1-hop related record attachments.
  if (a.candidate.tier !== b.candidate.tier) {
    return a.candidate.tier - b.candidate.tier;
  }
  // 2. Exact basename match beats directory-token variant stem match.
  if (a.exact !== b.exact) {
    return a.exact ? -1 : 1;
  }
  // 3. Higher overlap between relative directory tokens and attachment/record tokens wins.
  if (a.dirScore !== b.dirScore) {
    return b.dirScore - a.dirScore;
  }
  // 4. Optional theme match when path didn't specify light/dark.
  if (a.themeBonus !== b.themeBonus) {
    return b.themeBonus - a.themeBonus;
  }
  // 5. Newest attachment first, then deterministic assetId order.
  if (a.candidate.createdAtMs !== b.candidate.createdAtMs) {
    return b.candidate.createdAtMs - a.candidate.createdAtMs;
  }
  return a.candidate.attachment.assetId.localeCompare(b.candidate.attachment.assetId);
}

/**
 * Resolves a relative markdown image path against a pre-built, viewer-scoped
 * attachment index. Returns `null` if `src` is not a relative path or no
 * trusted image attachment matches.
 */
export function resolveRelativeRecordImage(
  src: string,
  index: RecordMarkdownImageIndex,
  options?: { theme?: "light" | "dark" },
): RecordHydratedAttachment | null {
  if (!isRelativeMarkdownImagePath(src)) return null;
  const parsed = parseRelativeImagePath(src);
  if (!parsed) return null;

  const matches: Array<{
    candidate: IndexedImageCandidate;
    exact: boolean;
    dirScore: number;
    themeBonus: number;
  }> = [];

  const pathSpecifiesTheme =
    parsed.dirTokens.includes("light") || parsed.dirTokens.includes("dark");
  const preferredTheme = !pathSpecifiesTheme ? options?.theme : undefined;

  const seenMatchKeys = new Set<string>();
  const scoreCandidate = (candidate: IndexedImageCandidate, exact: boolean) => {
    const key = `${candidate.tier}:${candidate.attachment.assetId}`;
    if (seenMatchKeys.has(key)) return;
    seenMatchKeys.add(key);
    let dirScore = 0;
    for (const token of parsed.dirTokens) {
      if (candidate.tokens.has(token)) dirScore += 1;
    }
    const themeBonus =
      preferredTheme && candidate.tokens.has(preferredTheme) ? 1 : 0;
    matches.push({ candidate, exact, dirScore, themeBonus });
  };

  const exactList = index.byBasename.get(parsed.basenameLower);
  if (exactList && exactList.length > 0) {
    for (const candidate of exactList) {
      scoreCandidate(candidate, true);
    }
  }

  // Always check conservative directory-token variant stems alongside exact
  // matches so a Tier 1 direct variant (e.g. `hero-light.png`) still beats a
  // Tier 2 exact basename (`hero.png`) per `compareMatches`.
  if (parsed.extLower && parsed.dirTokens.length > 0) {
    const sameExt = index.byExtension.get(parsed.extLower);
    if (sameExt) {
      for (const candidate of sameExt) {
        if (isStemVariantMatch(candidate.stemLower, parsed.stemLower, parsed.dirTokens)) {
          scoreCandidate(candidate, false);
        }
      }
    }
  }

  if (matches.length === 0) return null;
  matches.sort(compareMatches);
  return matches[0]!.candidate.attachment;
}

const MARKDOWN_IMAGE_TARGET_RE = /!\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\s*\)/g;

/**
 * Strips fenced code blocks (backticks or tildes) and inline code spans so
 * markdown image examples inside code do not suppress real page attachments.
 */
function stripMarkdownCode(markdown: string): string {
  const lines = markdown.split("\n");
  const nonFencedLines: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const trimmedStart = line.replace(/^ {0,3}/, "");
    if (fenceChar === null) {
      const openMatch = /^(`{3,}|~{3,})/.exec(trimmedStart);
      if (openMatch) {
        const marker = openMatch[1]!;
        const ch = marker[0] as "`" | "~";
        // Backtick info strings cannot contain backticks per CommonMark.
        if (ch === "~" || !trimmedStart.slice(marker.length).includes("`")) {
          fenceChar = ch;
          fenceLen = marker.length;
          continue;
        }
      }
      nonFencedLines.push(line);
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(trimmedStart)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  const text = nonFencedLines.join("\n");
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === "`") {
        tickLen += 1;
      }
      const closer = "`".repeat(tickLen);
      let searchFrom = i + tickLen;
      let closeIdx = -1;
      while (searchFrom < text.length) {
        const candidate = text.indexOf(closer, searchFrom);
        if (candidate === -1) break;
        const beforeOk = candidate === 0 || text[candidate - 1] !== "`";
        const afterOk =
          candidate + tickLen >= text.length || text[candidate + tickLen] !== "`";
        if (beforeOk && afterOk) {
          closeIdx = candidate;
          break;
        }
        searchFrom = candidate + 1;
      }
      if (closeIdx !== -1) {
        i = closeIdx + tickLen;
        continue;
      }
      out += text.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }
    out += text[i]!;
    i += 1;
  }
  return out;
}

/**
 * Returns the set of attachment `assetId`s that are resolved inline by
 * relative markdown image syntax in `markdown`, so page-level attachments
 * rendered inline in prose are not duplicated in the attachment gallery below.
 */
export function extractResolvedMarkdownImageAssetIds(
  markdown: string,
  index: RecordMarkdownImageIndex,
  options?: { theme?: "light" | "dark" },
): Set<string> {
  const resolvedIds = new Set<string>();
  if (!markdown) return resolvedIds;
  const proseOnly = stripMarkdownCode(markdown);
  for (const match of proseOnly.matchAll(MARKDOWN_IMAGE_TARGET_RE)) {
    const rawTarget = (match[1] ?? match[2] ?? "").trim();
    if (!rawTarget || !isRelativeMarkdownImagePath(rawTarget)) continue;
    const matched = resolveRelativeRecordImage(rawTarget, index, options);
    if (matched) {
      resolvedIds.add(matched.assetId);
    }
  }
  return resolvedIds;
}
