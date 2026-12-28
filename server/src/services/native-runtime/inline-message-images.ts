import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open as openFile, realpath } from "node:fs/promises";
import path from "node:path";

import type { Db } from "@paperclipai/db";

import { getStorageService, type StorageService } from "../../storage/index.js";
import { issueService } from "../issues.js";

export const INLINE_IMAGE_MARKER_PREFIX = ".paperclip/inline-images/";

const INLINE_IMAGE_EMBED_RE =
  /!\[((?:\\.|[^\]\\])*)\]\((\.paperclip\/inline-images\/([a-f0-9]{32})\.(png|jpe?g|webp|gif))\)/gi;

const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function readConfinedLocalInlineImage(
  workspaceRoot: string,
  relPath: string,
): Promise<Buffer | null> {
  try {
    const resolvedRoot = await realpath(workspaceRoot);
    const candidate = path.resolve(resolvedRoot, relPath);
    if (!isWithinRoot(resolvedRoot, candidate)) return null;

    // Walk segments to ensure no symlink is traversed.
    let current = resolvedRoot;
    for (const segment of relPath.split("/")) {
      current = path.join(current, segment);
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) return null;
    }

    const canonical = await realpath(candidate);
    if (!isWithinRoot(resolvedRoot, canonical)) return null;

    const handle = await openFile(
      canonical,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_INLINE_IMAGE_BYTES) {
        return null;
      }
      const buffer = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          buffer.length - offset,
          offset,
        );
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      return offset === stat.size ? buffer : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export interface InlineMessageImageMaterializerInput {
  db: Db;
  companyId: string;
  issueId: string | null | undefined;
  runId: string;
  agentId: string;
  workspaceRoot: string | null | undefined;
  storage?: StorageService;
  readWorkspaceFile?: (relPath: string) => Promise<Buffer | null>;
}

/**
 * Creates a per-run materializer that uploads Runner-staged inline images
 * (`.paperclip/inline-images/<hash>.<ext>`) into Paperclip attachment storage
 * once per unique file and rewrites their markdown embeds to
 * `/api/attachments/<attachmentId>/content` while preserving exact inline
 * placement between text.
 */
export function createInlineMessageImageMaterializer(
  input: InlineMessageImageMaterializerInput,
): (text: string) => Promise<string> {
  const uploadedByPath = new Map<string, Promise<string | null>>();

  const uploadOnce = (relPath: string, ext: string): Promise<string | null> => {
    const existing = uploadedByPath.get(relPath);
    if (existing) return existing;

    const task = (async (): Promise<string | null> => {
      if (!input.issueId) return null;
      const contentType = EXT_TO_MIME[ext.toLowerCase()];
      if (!contentType) return null;

      let bytes: Buffer | null = null;
      if (input.readWorkspaceFile) {
        bytes = await input.readWorkspaceFile(relPath).catch(() => null);
      } else if (input.workspaceRoot) {
        bytes = await readConfinedLocalInlineImage(input.workspaceRoot, relPath);
      }
      if (!bytes || bytes.length === 0 || bytes.length > MAX_INLINE_IMAGE_BYTES) {
        return null;
      }

      const filename = path.posix.basename(relPath);
      const storage = input.storage ?? getStorageService();
      const stored = await storage.putFile({
        companyId: input.companyId,
        namespace: `issues/${input.issueId}`,
        originalFilename: filename,
        contentType,
        body: bytes,
      });

      const computedSha = createHash("sha256").update(bytes).digest("hex");
      if (stored.byteSize !== bytes.length || stored.sha256.toLowerCase() !== computedSha) {
        return null;
      }

      const attachment = await issueService(input.db).createAttachment({
        issueId: input.issueId,
        provider: stored.provider,
        objectKey: stored.objectKey,
        contentType: stored.contentType,
        byteSize: stored.byteSize,
        sha256: stored.sha256,
        originalFilename: stored.originalFilename,
        createdByAgentId: input.agentId,
        createdByRunId: input.runId,
      });

      return `/api/attachments/${encodeURIComponent(attachment.id)}/content`;
    })().catch(() => null);

    uploadedByPath.set(relPath, task);
    return task;
  };

  return async (text: string): Promise<string> => {
    if (!text.includes(INLINE_IMAGE_MARKER_PREFIX)) return text;

    const matches = Array.from(text.matchAll(INLINE_IMAGE_EMBED_RE));
    if (matches.length === 0) return text;

    const replacements = new Map<string, string>();
    await Promise.all(
      matches.map(async (match) => {
        const relPath = match[2]!;
        const ext = match[4]!;
        if (replacements.has(relPath)) return;
        const url = await uploadOnce(relPath, ext);
        if (url) replacements.set(relPath, url);
      }),
    );

    if (replacements.size === 0) return text;

    return text.replace(INLINE_IMAGE_EMBED_RE, (whole, alt: string, relPath: string) => {
      const url = replacements.get(relPath);
      return url ? `![${alt}](${url})` : whole;
    });
  };
}
