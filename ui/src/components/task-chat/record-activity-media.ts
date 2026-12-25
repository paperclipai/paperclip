import { fromMarkdown } from "mdast-util-from-markdown";
import type {
  CompanyRecordDetail,
  RecordColumn,
  RecordDatabaseDetail,
  RecordHydratedAttachment,
} from "@paperclipai/shared";
import {
  getRecordAttachmentItems,
  getRecordScalarValue,
} from "@/components/records/record-utils";
import type { ChatRecordMediaPreview } from "./chat-record-card-types";

const THUMBNAIL_KEY_PATTERN =
  /(?:^|[-_\s])(thumb(?:nail)?|cover|poster|preview)(?:[-_\s]?(?:image|img|url))?(?:$|[-_\s])/i;
const IMAGE_KEY_PATTERN =
  /(?:^|[-_\s])(image|img|photo|screenshot|graphic|banner|icon|avatar)(?:[-_\s]?url)?(?:$|[-_\s])/i;
const VIDEO_KEY_PATTERN =
  /(?:^|[-_\s])(video|clip|recording|reel|demo|screencast|mp4|webm)(?:[-_\s]?url)?(?:$|[-_\s])/i;
const THUMBNAIL_FILENAME_PATTERN =
  /(?:^|[-_.\s])(thumb(?:nail)?|poster|cover)(?:$|[-_.\s])/i;

const IMAGE_EXTENSION_PATTERN = /\.(?:png|jpe?g|webp|gif|avif|svg)$/i;
const VIDEO_EXTENSION_PATTERN = /\.(?:mp4|webm|mov|m4v)$/i;
const LOCAL_CONTENT_PATH_PATTERN = /^\/api\/(?:assets|attachments)\/[^/?#\s]+\/content(?:[?#][^\s]*)?$/;

interface MdastWalkNode {
  type?: string;
  url?: string;
  alt?: string;
  identifier?: string;
  children?: MdastWalkNode[];
}

function isThumbnailColumn(col: Pick<RecordColumn, "key" | "name">): boolean {
  return THUMBNAIL_KEY_PATTERN.test(col.key) || THUMBNAIL_KEY_PATTERN.test(col.name);
}

function isSafePreviewUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (LOCAL_CONTENT_PATH_PATTERN.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

function classifyUrlExtension(url: string): "image" | "video" | null {
  try {
    const pathname = url.startsWith("/")
      ? url.split(/[?#]/)[0] ?? ""
      : new URL(url).pathname;
    if (IMAGE_EXTENSION_PATTERN.test(pathname)) return "image";
    if (VIDEO_EXTENSION_PATTERN.test(pathname)) return "video";
  } catch {
    // Ignore malformed URLs.
  }
  return null;
}

function collectHydratedMediaAttachments(
  record: CompanyRecordDetail,
  db: RecordDatabaseDetail | undefined,
): {
  allMedia: RecordHydratedAttachment[];
  thumbnailColImage: RecordHydratedAttachment | null;
} {
  const activeFileCols = (db?.columns ?? []).filter(
    (col) => col.archivedAt == null && col.kind === "files",
  );
  const thumbnailCols = activeFileCols.filter(isThumbnailColumn);
  const otherFileCols = activeFileCols.filter((col) => !isThumbnailColumn(col));

  const seenAssetIds = new Set<string>();
  const allMedia: RecordHydratedAttachment[] = [];
  let thumbnailColImage: RecordHydratedAttachment | null = null;

  const pushAttachment = (
    att: RecordHydratedAttachment,
    fromThumbnailCol: boolean,
  ) => {
    if (att.mediaKind !== "image" && att.mediaKind !== "video") return;
    if (!att.contentPath) return;
    if (fromThumbnailCol && att.mediaKind === "image" && !thumbnailColImage) {
      thumbnailColImage = att;
    }
    if (seenAssetIds.has(att.assetId)) return;
    seenAssetIds.add(att.assetId);
    allMedia.push(att);
  };

  for (const col of thumbnailCols) {
    for (const att of getRecordAttachmentItems(record, col)) {
      pushAttachment(att, true);
    }
  }
  for (const col of otherFileCols) {
    for (const att of getRecordAttachmentItems(record, col)) {
      pushAttachment(att, false);
    }
  }
  if (record.attachmentsByColumnId) {
    for (const items of Object.values(record.attachmentsByColumnId)) {
      for (const att of items) {
        pushAttachment(att, false);
      }
    }
  }
  if (record.attachments) {
    for (const att of record.attachments) {
      pushAttachment(att, false);
    }
  }

  return { allMedia, thumbnailColImage };
}

function orderWithPrimaryFirst(
  attachments: readonly RecordHydratedAttachment[],
  primary: RecordHydratedAttachment,
): RecordHydratedAttachment[] {
  const rest = attachments.filter((att) => att.assetId !== primary.assetId);
  return [primary, ...rest];
}

function extractUrlPropertyMedia(
  record: CompanyRecordDetail,
  db: RecordDatabaseDetail | undefined,
): ChatRecordMediaPreview | undefined {
  const entries: Array<{ key: string; name: string; kind: string; raw: unknown }> = [];
  const activeCols = (db?.columns ?? []).filter((col) => col.archivedAt == null);

  if (activeCols.length > 0) {
    for (const col of activeCols) {
      if (col.kind !== "url" && col.kind !== "text") continue;
      entries.push({
        key: col.key,
        name: col.name,
        kind: col.kind,
        raw: getRecordScalarValue(record, col),
      });
    }
  } else if (record.properties) {
    for (const [key, raw] of Object.entries(record.properties)) {
      entries.push({ key, name: key, kind: "url", raw });
    }
  }

  let thumbnailUrl: string | undefined;
  let imageUrl: string | undefined;
  let videoUrl: string | undefined;

  for (const entry of entries) {
    if (typeof entry.raw !== "string") continue;
    const safeUrl = isSafePreviewUrl(entry.raw);
    if (!safeUrl) continue;

    const extKind = classifyUrlExtension(safeUrl);
    const isThumb =
      THUMBNAIL_KEY_PATTERN.test(entry.key) || THUMBNAIL_KEY_PATTERN.test(entry.name);
    const isVideo =
      VIDEO_KEY_PATTERN.test(entry.key) || VIDEO_KEY_PATTERN.test(entry.name);
    const isImage =
      IMAGE_KEY_PATTERN.test(entry.key) || IMAGE_KEY_PATTERN.test(entry.name);

    if (extKind === "video" || (isVideo && extKind !== "image")) {
      if (!videoUrl) videoUrl = safeUrl;
    } else if (isThumb) {
      if (!thumbnailUrl) thumbnailUrl = safeUrl;
    } else if (extKind === "image" || isImage) {
      if (!imageUrl) imageUrl = safeUrl;
    }
  }

  const resolvedThumb = thumbnailUrl ?? imageUrl;
  if (videoUrl && resolvedThumb) {
    return {
      kind: "video",
      url: videoUrl,
      posterUrl: resolvedThumb,
      label: record.title,
    };
  }
  if (resolvedThumb) {
    return {
      kind: "image",
      url: resolvedThumb,
      label: record.title,
    };
  }
  if (videoUrl) {
    return {
      kind: "video",
      url: videoUrl,
      label: record.title,
    };
  }
  return undefined;
}

function extractBodyLocalImage(record: CompanyRecordDetail): ChatRecordMediaPreview | undefined {
  const body = record.body ?? record.document?.body;
  if (!body) return undefined;

  const tree = fromMarkdown(body) as unknown as MdastWalkNode;
  const definitions = new Map<string, string>();
  const candidates: Array<{ url?: string; refId?: string; alt?: string }> = [];

  const walk = (node: MdastWalkNode) => {
    if (node.type === "definition" && node.identifier && node.url) {
      const key = node.identifier.toLowerCase();
      if (!definitions.has(key)) {
        definitions.set(key, node.url);
      }
    } else if (node.type === "image" && node.url) {
      candidates.push({ url: node.url, alt: node.alt });
    } else if (node.type === "imageReference" && node.identifier) {
      candidates.push({ refId: node.identifier.toLowerCase(), alt: node.alt });
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child);
      }
    }
  };

  walk(tree);

  for (const candidate of candidates) {
    const rawUrl = candidate.url ?? (candidate.refId ? definitions.get(candidate.refId) : undefined);
    if (!rawUrl) continue;
    const trimmed = rawUrl.trim();
    if (!LOCAL_CONTENT_PATH_PATTERN.test(trimmed)) continue;
    return {
      kind: "image",
      url: trimmed,
      label: candidate.alt?.trim() || record.title,
    };
  }
  return undefined;
}

/**
 * Resolves the best image, video, or thumbnail preview for a hydrated record.
 * Priority:
 * 1. Hydrated image/video attachments (preferring explicit thumbnail/cover columns,
 *    pairing thumbnail + video when both exist).
 * 2. Safe URL properties pointing to a thumbnail, image, or video.
 * 3. Local Paperclip image links embedded in the record's markdown body.
 */
export function extractRecordMediaPreview(
  record: CompanyRecordDetail,
  db?: RecordDatabaseDetail,
): ChatRecordMediaPreview | undefined {
  const { allMedia, thumbnailColImage } = collectHydratedMediaAttachments(record, db);

  if (allMedia.length > 0) {
    const firstVideo = allMedia.find((att) => att.mediaKind === "video") ?? null;
    const firstImage = allMedia.find((att) => att.mediaKind === "image") ?? null;
    const explicitThumbnail =
      thumbnailColImage ??
      allMedia.find(
        (att) => att.mediaKind === "image" && THUMBNAIL_FILENAME_PATTERN.test(att.filename),
      ) ??
      null;

    if (firstVideo && explicitThumbnail) {
      return {
        kind: "video",
        url: firstVideo.contentPath,
        posterUrl: explicitThumbnail.contentPath,
        label: firstVideo.filename,
        attachments: orderWithPrimaryFirst(allMedia, firstVideo),
      };
    }

    if (explicitThumbnail) {
      return {
        kind: "image",
        url: explicitThumbnail.contentPath,
        label: explicitThumbnail.filename,
        attachments: orderWithPrimaryFirst(allMedia, explicitThumbnail),
      };
    }

    if (firstImage) {
      return {
        kind: "image",
        url: firstImage.contentPath,
        label: firstImage.filename,
        attachments: orderWithPrimaryFirst(allMedia, firstImage),
      };
    }

    if (firstVideo) {
      return {
        kind: "video",
        url: firstVideo.contentPath,
        label: firstVideo.filename,
        attachments: orderWithPrimaryFirst(allMedia, firstVideo),
      };
    }
  }

  return extractUrlPropertyMedia(record, db) ?? extractBodyLocalImage(record);
}
