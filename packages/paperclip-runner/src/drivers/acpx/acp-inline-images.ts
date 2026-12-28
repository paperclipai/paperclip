import { createHash } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AcpRuntimeEvent } from "acpx/runtime";

/** Workspace-relative directory where Runner materializes base64 inline images. */
export const INLINE_IMAGES_WORKSPACE_DIR = ".paperclip/inline-images";

/** Maximum decoded byte size for a single inline image from an ACP stream (20 MiB). */
export const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;

/** Maximum number of inline images materialized in a single turn. */
export const MAX_INLINE_IMAGES_PER_TURN = 32;

/** Maximum cumulative decoded inline image bytes materialized in a single turn (64 MiB). */
export const MAX_INLINE_IMAGE_BYTES_PER_TURN = 64 * 1024 * 1024;

const ALLOWED_IMAGE_MIME_TO_EXT: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SAFE_IMAGE_URI_RE = /^(?:https?:\/\/[^\s<>()]+|\/api\/(?:attachments|assets)\/[A-Za-z0-9._-]+\/content(?:\?[^\s<>()]*)?)$/i;

type Payload = Record<string, unknown>;

function isRecord(value: unknown): value is Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeImageMimeType(value: unknown): { mimeType: string; ext: string } | null {
  const raw = asTrimmedString(value).toLowerCase().split(";", 1)[0]?.trim() ?? "";
  const ext = ALLOWED_IMAGE_MIME_TO_EXT[raw];
  return ext ? { mimeType: raw, ext } : null;
}

function extractSafeImageUri(value: unknown): string | null {
  const uri = asTrimmedString(value);
  if (!uri || uri.length > 4_096) return null;
  if (!SAFE_IMAGE_URI_RE.test(uri)) return null;
  // Reject control characters or markdown-breaking parens/whitespace.
  if (/[\u0000-\u001f\u007f\s()]/u.test(uri)) return null;
  return uri;
}

function extractOrigin(update: Payload): { messageId?: string; meta?: Record<string, string> } {
  const messageId = asTrimmedString(update.messageId) || undefined;
  const rawMeta = isRecord(update._meta) ? update._meta : null;
  const meta: Record<string, string> = {};
  if (rawMeta) {
    for (const key of ["origin", "kind", "source"] as const) {
      const entry = asTrimmedString(rawMeta[key]);
      if (entry) meta[key] = entry;
    }
  }
  return {
    ...(messageId ? { messageId } : {}),
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  };
}

export type ParsedAcpInlineImage =
  | {
      kind: "base64";
      mimeType: string;
      ext: string;
      bytes: Buffer;
      sha256: string;
      origin: { messageId?: string; meta?: Record<string, string> };
    }
  | {
      kind: "uri";
      uri: string;
      origin: { messageId?: string; meta?: Record<string, string> };
    };

/**
 * Extracts a safe inline image from an ACP `session/update` payload.
 * Supports standard ACP `agent_message_chunk` with `content.type === "image"`
 * (base64 raster data or safe `https?://` / `/api/attachments/...` URI) as well
 * as embedded image `resource` blocks (`content.type === "resource"` with `blob`).
 * Rejects SVG, unsafe schemes, malformed base64, and oversized payloads.
 */
export function parseAcpInlineImageUpdate(update: unknown): ParsedAcpInlineImage | null {
  if (!isRecord(update) || update.sessionUpdate !== "agent_message_chunk") return null;
  const content = isRecord(update.content) ? update.content : null;
  if (!content) return null;
  const contentType = asTrimmedString(content.type);
  const origin = extractOrigin(update);

  let rawData: unknown;
  let rawMimeType: unknown;
  let rawUri: unknown;

  if (contentType === "image") {
    rawData = content.data;
    rawMimeType = content.mimeType;
    rawUri = content.uri;
  } else if (contentType === "resource" && isRecord(content.resource)) {
    rawData = content.resource.blob;
    rawMimeType = content.resource.mimeType;
    rawUri = content.resource.uri;
  } else {
    return null;
  }

  if (typeof rawData === "string" && rawData.length > 0) {
    const normalizedMime = normalizeImageMimeType(rawMimeType);
    if (!normalizedMime) return null;
    const compact = rawData.replace(/\s+/g, "");
    if (!compact || !BASE64_RE.test(compact)) return null;
    // Fast upper-bound check before allocating decoded buffer.
    const estimatedBytes = Math.floor((compact.length * 3) / 4);
    if (estimatedBytes <= 0 || estimatedBytes > MAX_INLINE_IMAGE_BYTES) return null;
    const bytes = Buffer.from(compact, "base64");
    if (bytes.length === 0 || bytes.length > MAX_INLINE_IMAGE_BYTES) return null;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return {
      kind: "base64",
      mimeType: normalizedMime.mimeType,
      ext: normalizedMime.ext,
      bytes,
      sha256,
      origin,
    };
  }

  const safeUri = extractSafeImageUri(rawUri);
  if (safeUri) {
    return { kind: "uri", uri: safeUri, origin };
  }

  return null;
}

/**
 * Writes a decoded inline image into `<cwd>/.paperclip/inline-images/<hash>.<ext>`
 * atomically and returns the workspace-relative markdown image embed, or `null`
 * if the workspace directory cannot be written.
 */
export async function materializeAcpInlineImage(
  parsed: ParsedAcpInlineImage,
  cwd: string,
): Promise<AcpRuntimeEvent | null> {
  if (parsed.kind === "uri") {
    return {
      type: "text_delta",
      text: `\n\n![image](${parsed.uri})\n\n`,
      stream: "output",
      tag: "agent_message_chunk",
      ...parsed.origin,
    } as AcpRuntimeEvent;
  }

  const filename = `${parsed.sha256.slice(0, 32)}.${parsed.ext}`;
  const relPath = `${INLINE_IMAGES_WORKSPACE_DIR}/${filename}`;
  const dirPath = join(cwd, INLINE_IMAGES_WORKSPACE_DIR);
  const filePath = join(dirPath, filename);
  const tmpPath = join(dirPath, `.${filename}.${process.pid}.${Date.now()}.tmp`);
  try {
    await mkdir(dirPath, { recursive: true });
    await writeFile(tmpPath, parsed.bytes);
    await rename(tmpPath, filePath);
  } catch {
    return null;
  }

  return {
    type: "text_delta",
    text: `\n\n![inline-image.${parsed.ext}](${relPath})\n\n`,
    stream: "output",
    tag: "agent_message_chunk",
    ...parsed.origin,
  } as AcpRuntimeEvent;
}

interface QueuedInlineImage {
  afterEventCount: number;
  promise: Promise<AcpRuntimeEvent | null>;
}

/**
 * Tracks inline image `agent_message_chunk` frames on an ACPX stream and
 * interleaves their materialized `text_delta` events back into the turn stream
 * at the exact position between surrounding `text_delta` chunks.
 *
 * Works identically across every ACPX harness (Claude Code, Codex ACP,
 * Antigravity, Cursor, Gemini, Grok, Kimi, Pi, Copilot).
 */
export interface AcpxInlineImageTracker {
  begin(sessionId: string): void;
  observe(direction: "inbound" | "outbound", message: unknown): void;
  drainReady(yieldedEventCount: number): Promise<AcpRuntimeEvent[]>;
  drainRemaining(): Promise<AcpRuntimeEvent[]>;
}

export interface AcpInlineImageGuard {
  accept(parsed: ParsedAcpInlineImage): boolean;
}

/**
 * Per-turn guard enforcing the inline image count cap, cumulative decoded byte
 * budget, and `messageId`-scoped deduplication across both foreground ACPX
 * turns and provider-started Claude turns.
 */
export function createAcpInlineImageGuard(): AcpInlineImageGuard {
  let turnImageCount = 0;
  let turnImageBytes = 0;
  const seenMessageImages = new Set<string>();

  return {
    accept(parsed: ParsedAcpInlineImage): boolean {
      if (turnImageCount >= MAX_INLINE_IMAGES_PER_TURN) return false;
      const bytes = parsed.kind === "base64" ? parsed.bytes.length : 0;
      if (turnImageBytes + bytes > MAX_INLINE_IMAGE_BYTES_PER_TURN) return false;
      // Claude's ACP adapter streams image blocks on `content_block_start` and
      // replays non-text blocks from the consolidated `assistant` message with
      // the same `messageId`. Deduplicate identical images within one messageId.
      const msgId = parsed.origin.messageId;
      if (msgId) {
        const dedupeKey = `${msgId}:${parsed.kind === "base64" ? parsed.sha256 : parsed.uri}`;
        if (seenMessageImages.has(dedupeKey)) return false;
        seenMessageImages.add(dedupeKey);
      }
      turnImageCount += 1;
      turnImageBytes += bytes;
      return true;
    },
  };
}

export function createAcpxInlineImageTracker(cwd: string): AcpxInlineImageTracker {
  let activeSessionId: string | null = null;
  let observedTextChunkCount = 0;
  let guard = createAcpInlineImageGuard();
  let queue: QueuedInlineImage[] = [];

  return {
    begin(sessionId: string): void {
      activeSessionId = sessionId;
      observedTextChunkCount = 0;
      guard = createAcpInlineImageGuard();
      queue = [];
    },
    observe(direction: "inbound" | "outbound", message: unknown): void {
      if (direction !== "inbound" || !activeSessionId || !isRecord(message)) return;
      if (message.method !== "session/update") return;
      const params = isRecord(message.params) ? message.params : null;
      if (!params || params.sessionId !== activeSessionId) return;
      const update = params.update;
      if (!isRecord(update)) return;

      const parsedImage = parseAcpInlineImageUpdate(update);
      if (parsedImage) {
        if (!guard.accept(parsedImage)) return;
        queue.push({
          afterEventCount: observedTextChunkCount,
          promise: materializeAcpInlineImage(parsedImage, cwd),
        });
        return;
      }

      // Count output text chunks emitted by `acpx` so inline images interleave
      // at the exact position between surrounding `text_delta` events, immune
      // to unrelated status/usage/tool updates.
      if (update.sessionUpdate === "agent_message_chunk") {
        const content = isRecord(update.content) ? update.content : null;
        const contentType = content ? asTrimmedString(content.type) : "";
        const text = content && (!contentType || contentType === "text")
          ? (typeof content.text === "string" ? content.text : undefined)
          : (typeof update.text === "string" ? update.text : undefined);
        const hasMessageId = asTrimmedString(update.messageId).length > 0;
        if (typeof text === "string" && (text.length > 0 || hasMessageId)) {
          observedTextChunkCount += 1;
        }
      }
    },
    async drainReady(yieldedTextChunkCount: number): Promise<AcpRuntimeEvent[]> {
      const ready: AcpRuntimeEvent[] = [];
      while (queue.length > 0 && queue[0]!.afterEventCount <= yieldedTextChunkCount) {
        const entry = queue.shift()!;
        const event = await entry.promise;
        if (event) ready.push(event);
      }
      return ready;
    },
    async drainRemaining(): Promise<AcpRuntimeEvent[]> {
      const remaining: AcpRuntimeEvent[] = [];
      while (queue.length > 0) {
        const entry = queue.shift()!;
        const event = await entry.promise;
        if (event) remaining.push(event);
      }
      return remaining;
    },
  };
}
