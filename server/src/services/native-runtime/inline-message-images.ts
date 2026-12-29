import { createHash } from "node:crypto";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import { lstat, open as openFile, realpath, stat as statPath } from "node:fs/promises";
import path from "node:path";

import type { Db } from "@paperclipai/db";

import { getStorageService, type StorageService } from "../../storage/index.js";
import { issueService } from "../issues.js";

export const INLINE_IMAGE_MARKER_PREFIX = ".paperclip/inline-images/";

const INLINE_IMAGE_EMBED_RE =
  /!\[((?:\\.|[^\]\\])*)\]\((\.paperclip\/inline-images\/([a-f0-9]{32})\.(png|jpe?g|webp|gif))\)/gi;

const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_INLINE_IMAGES_PER_RUN = 32;
const MAX_INLINE_IMAGE_BYTES_PER_RUN = 64 * 1024 * 1024;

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

function sameFileIdentity(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

async function assertNoSymlinks(root: string, relPath: string): Promise<boolean> {
  let current = root;
  for (const segment of relPath.split("/")) {
    current = path.join(current, segment);
    const entry = await lstat(current);
    if (entry.isSymbolicLink()) return false;
  }
  return true;
}

async function readConfinedLocalInlineImage(
  workspaceRoot: string,
  relPath: string,
  maxBytes: number = MAX_INLINE_IMAGE_BYTES,
): Promise<Buffer | null> {
  try {
    const resolvedRoot = await realpath(workspaceRoot);
    if (!(await statPath(resolvedRoot)).isDirectory()) return null;

    const candidate = path.resolve(resolvedRoot, relPath);
    if (!isWithinRoot(resolvedRoot, candidate)) return null;

    // Walk segments to ensure no symlink is traversed.
    if (!(await assertNoSymlinks(resolvedRoot, relPath))) return null;

    const canonical = await realpath(candidate);
    if (!isWithinRoot(resolvedRoot, canonical)) return null;

    const pathBefore = await lstat(canonical, { bigint: true });
    if (!pathBefore.isFile() || pathBefore.nlink !== 1n) return null;

    const handle = await openFile(
      canonical,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
    try {
      const before = await handle.stat({ bigint: true });
      if (
        !before.isFile() ||
        before.nlink !== 1n ||
        !sameFileIdentity(before, pathBefore)
      ) {
        return null;
      }
      if (process.platform === "linux") {
        const descriptorPath = await realpath(`/proc/self/fd/${handle.fd}`);
        if (!isWithinRoot(resolvedRoot, descriptorPath) || descriptorPath !== canonical) {
          return null;
        }
      }

      const byteSize = Number(before.size);
      if (!Number.isSafeInteger(byteSize) || byteSize <= 0 || byteSize > maxBytes) {
        return null;
      }

      const buffer = Buffer.allocUnsafe(byteSize);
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
      const overflow = await handle.read(Buffer.allocUnsafe(1), 0, 1, byteSize);

      const after = await handle.stat({ bigint: true });
      const pathAfter = await lstat(canonical, { bigint: true });
      const reopened = await realpath(candidate);
      const rootAfter = await realpath(workspaceRoot);
      const segmentsStillSafe = await assertNoSymlinks(resolvedRoot, relPath);
      if (
        !segmentsStillSafe ||
        rootAfter !== resolvedRoot ||
        reopened !== canonical ||
        after.nlink !== 1n ||
        pathAfter.isSymbolicLink() ||
        !sameFileIdentity(before, after) ||
        !sameFileIdentity(before, pathAfter) ||
        offset !== byteSize ||
        overflow.bytesRead > 0
      ) {
        return null;
      }
      return buffer;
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
  readWorkspaceFile?: (relPath: string, maxBytes: number) => Promise<Buffer | null>;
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
  let materializedCount = 0;
  let materializedBytes = 0;

  const loadCurrentAttachmentsByKey = async (): Promise<Map<string, string>> => {
    const byKey = new Map<string, string>();
    if (!input.issueId) return byKey;
    const service = issueService(input.db);
    if (typeof service.listAttachments !== "function") return byKey;
    try {
      const rows = (await service.listAttachments(input.issueId, input.companyId)) ?? [];
      for (const row of rows) {
        if (
          typeof row.sha256 === "string" &&
          typeof row.contentType === "string" &&
          typeof row.id === "string"
        ) {
          const key = `${row.sha256.toLowerCase()}:${row.contentType.toLowerCase()}`;
          if (!byKey.has(key)) {
            byKey.set(key, `/api/attachments/${encodeURIComponent(row.id)}/content`);
          }
        }
      }
    } catch {
      // Best-effort dedup lookup; fall back to uploading if listing fails.
    }
    return byKey;
  };

  const uploadOnce = (
    relPath: string,
    ext: string,
    existingByKey: Promise<Map<string, string>>,
  ): Promise<string | null> => {
    const existing = uploadedByPath.get(relPath);
    if (existing) return existing;

    if (materializedCount >= MAX_INLINE_IMAGES_PER_RUN) {
      return Promise.resolve(null);
    }
    const remainingBytes = MAX_INLINE_IMAGE_BYTES_PER_RUN - materializedBytes;
    if (remainingBytes <= 0) {
      return Promise.resolve(null);
    }
    const readLimit = Math.min(MAX_INLINE_IMAGE_BYTES, remainingBytes);
    materializedCount += 1;

    const task = (async (): Promise<string | null> => {
      if (!input.issueId) return null;
      const contentType = EXT_TO_MIME[ext.toLowerCase()];
      if (!contentType) return null;

      let bytes: Buffer | null = null;
      if (input.readWorkspaceFile) {
        bytes = await input.readWorkspaceFile(relPath, readLimit).catch(() => null);
      } else if (input.workspaceRoot) {
        bytes = await readConfinedLocalInlineImage(input.workspaceRoot, relPath, readLimit);
      }
      if (!bytes || bytes.length === 0 || bytes.length > readLimit) {
        return null;
      }
      materializedBytes += bytes.length;

      const computedSha = createHash("sha256").update(bytes).digest("hex");
      const currentAttachments = await existingByKey;
      const existingUrl = currentAttachments.get(`${computedSha}:${contentType}`);
      if (existingUrl) {
        return existingUrl;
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

    const uniqueByRelPath = new Map<string, string>();
    for (const match of matches) {
      const relPath = match[2]!;
      const ext = match[4]!;
      if (!uniqueByRelPath.has(relPath)) {
        uniqueByRelPath.set(relPath, ext);
      }
    }

    const needsLookup =
      materializedCount < MAX_INLINE_IMAGES_PER_RUN &&
      materializedBytes < MAX_INLINE_IMAGE_BYTES_PER_RUN &&
      Array.from(uniqueByRelPath.keys()).some((relPath) => !uploadedByPath.has(relPath));
    const existingByKey = needsLookup
      ? loadCurrentAttachmentsByKey()
      : Promise.resolve(new Map<string, string>());

    // Process unique embeds sequentially so at most one bounded image buffer is
    // held in memory at a time and cumulative per-run count/byte limits hold.
    const replacements = new Map<string, string>();
    for (const [relPath, ext] of uniqueByRelPath.entries()) {
      const url = await uploadOnce(relPath, ext, existingByKey);
      if (url) replacements.set(relPath, url);
    }

    if (replacements.size === 0) return text;

    return text.replace(INLINE_IMAGE_EMBED_RE, (whole, alt: string, relPath: string) => {
      const url = replacements.get(relPath);
      return url ? `![${alt}](${url})` : whole;
    });
  };
}
