import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, promises as fs, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type {
  PluginEnvironmentSyncResult,
  PluginSyncFileMapping,
  PluginSyncOperation,
} from "@paperclipai/plugin-sdk";
import type { FoundryClient } from "./foundry-client.js";

const execFileAsync = promisify(execFile);

const PUBLISHED_DIGEST_FILE = ".paperclip-published";
/**
 * Maximum raw single-file or compressed-tar payload size (32 MiB) so base64
 * encoding (~42.7 MiB) plus JSON envelope fits cleanly below the launcher's
 * 64 MiB request/response limit.
 */
export const MAX_SYNC_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_SYNC_BASE64_CHARS = Math.ceil((MAX_SYNC_ARCHIVE_BYTES * 4) / 3) + 16;
export const MAX_SYNC_EXTRACT_BYTES = 64 * 1024 * 1024;
const MAX_TAR_METADATA_HEADER_BYTES = 1024 * 1024;
const MAX_TAR_ENTRIES = 100_000;
const MAX_TAR_EXEC_BUFFER_BYTES = 32 * 1024 * 1024;

/**
 * Host-side lexical confinement for sandbox POSIX paths (defense-in-depth per
 * SANDBOX-REQUIREMENTS.md Surface 1).
 */
export function assertConfinedSandboxPath(allowedRoot: string, candidate: string, label: string): void {
  if (candidate.includes("\0")) {
    throw new Error(`Azure Foundry sync ${label} path contains NUL byte.`);
  }
  const normalizedRoot = path.posix.normalize(allowedRoot);
  const normalized = path.posix.normalize(candidate);
  if (
    !path.posix.isAbsolute(normalized) ||
    normalized === ".." ||
    normalized.includes("/../") ||
    normalized.endsWith("/..")
  ) {
    throw new Error(`Azure Foundry sync ${label} path is not a confined absolute path: ${candidate}`);
  }
  const prefix = normalizedRoot.endsWith("/") ? normalizedRoot : `${normalizedRoot}/`;
  if (normalized !== normalizedRoot && !normalized.startsWith(prefix)) {
    throw new Error(`Azure Foundry sync ${label} path escapes sandbox root ${normalizedRoot}: ${candidate}`);
  }
}

async function canonicalizeWithMissingTail(targetPath: string, depth = 0): Promise<string> {
  if (depth > 40) {
    throw new Error(`Too many levels of symbolic links while resolving host path: ${targetPath}`);
  }
  let probe = path.resolve(targetPath);
  const trailing: string[] = [];
  let probeStat: Stats | null = null;
  while (true) {
    try {
      probeStat = await fs.lstat(probe);
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      trailing.unshift(path.basename(probe));
      probe = parent;
    }
  }
  try {
    const realProbe = await fs.realpath(probe);
    return path.join(realProbe, ...trailing);
  } catch {
    if (probeStat?.isSymbolicLink()) {
      const linkTarget = await fs.readlink(probe);
      const resolvedLink = path.resolve(path.dirname(probe), linkTarget);
      const realLink = await canonicalizeWithMissingTail(resolvedLink, depth + 1);
      return path.join(realLink, ...trailing);
    }
    return path.join(probe, ...trailing);
  }
}

/**
 * Host-side destination confinement against an explicit authorized host root
 * (enforced outside the sandbox before writing any bytes returned by sync_out).
 */
export async function assertConfinedHostPath(rootDir: string, candidate: string, label: string): Promise<string> {
  if (candidate.includes("\0")) {
    throw new Error(`Azure Foundry sync ${label} host path contains NUL byte.`);
  }
  if (!path.isAbsolute(candidate) || candidate.split(/[\\/]+/).includes("..")) {
    throw new Error(`Azure Foundry sync ${label} host path must be a normalized absolute path without "..": ${candidate}`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolved = path.resolve(candidate);
  const rel = path.relative(resolvedRoot, resolved);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Azure Foundry sync ${label} host path escapes root ${resolvedRoot}: ${candidate}`);
  }
  const realRoot = await canonicalizeWithMissingTail(resolvedRoot);
  const finalResolved = await canonicalizeWithMissingTail(resolved);
  const realRel = path.relative(realRoot, finalResolved);
  if (realRel === ".." || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
    throw new Error(`Azure Foundry sync ${label} host symlink escapes root ${resolvedRoot}: ${candidate}`);
  }
  return resolved;
}

/**
 * Validates an orchestrator-supplied host destination path on `sync_out`.
 * Rejects NUL bytes, non-absolute paths, any `..` traversal segments, any
 * pre-existing leaf symlink, and any symlinked ancestor directory inside the
 * workspace/temp tree (plus enforces `allowedHostRoot` confinement when supplied).
 */
async function validateSyncOutHostTarget(targetPath: string, allowedHostRoot?: string): Promise<string> {
  if (targetPath.includes("\0")) {
    throw new Error("Azure Foundry syncOut target host path contains NUL byte.");
  }
  if (!path.isAbsolute(targetPath) || targetPath.split(/[\\/]+/).includes("..")) {
    throw new Error(`Azure Foundry syncOut target host path must be an absolute path without "..": ${targetPath}`);
  }
  const resolved = allowedHostRoot
    ? await assertConfinedHostPath(allowedHostRoot, targetPath, "syncOut target")
    : path.resolve(targetPath);

  const existing = await fs.lstat(resolved).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new Error(`Azure Foundry syncOut target host path cannot be a symbolic link: ${targetPath}`);
  }

  // Reject symlinked ancestor directories even when called over plugin RPC without
  // an explicit allowedHostRoot, stopping before top-level OS aliases (/tmp, /var, /private).
  const rawTmpRoot = path.resolve(os.tmpdir());
  const realTmpRoot = await fs.realpath(rawTmpRoot).catch(() => rawTmpRoot);
  const systemRootAliases = new Set(["/", "/tmp", "/var", "/etc", "/private", rawTmpRoot, realTmpRoot]);
  let dir = path.dirname(resolved);
  while (true) {
    const parent = path.dirname(dir);
    if (parent === dir || systemRootAliases.has(dir)) break;
    const dirStat = await fs.lstat(dir).catch(() => null);
    if (dirStat?.isSymbolicLink()) {
      throw new Error(`Azure Foundry syncOut target host ancestor cannot be a symbolic link: ${dir}`);
    }
    dir = parent;
  }

  return resolved;
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 512; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

function readTarString(buf: Buffer, start: number, length: number): string {
  const endLimit = start + length;
  let end = start;
  while (end < endLimit && buf[end] !== 0) {
    end += 1;
  }
  return buf.subarray(start, end).toString("utf8");
}

function parseTarNumericField(field: Buffer): number | null {
  if (field.length === 0) return null;
  // Base-256 binary encoding (GNU/STAR extension when high bit 0x80 is set).
  if ((field[0]! & 0x80) !== 0) {
    if ((field[0]! & 0x40) !== 0) {
      return null;
    }
    let value = field[0]! & 0x3f;
    for (let i = 1; i < field.length; i += 1) {
      value = value * 256 + field[i]!;
      if (!Number.isSafeInteger(value)) return null;
    }
    return value;
  }

  const raw = readTarString(field, 0, field.length).trim();
  if (raw.length === 0) return 0;
  if (!/^[0-7]+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 8);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function verifyTarHeaderChecksum(buf: Buffer, offset: number): boolean {
  const expected = parseTarNumericField(buf.subarray(offset + 148, offset + 156));
  if (expected === null) return false;

  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    const byte = i >= 148 && i < 156 ? 0x20 : buf[offset + i]!;
    unsignedSum += byte;
    signedSum += byte > 127 ? byte - 256 : byte;
  }
  return expected === unsignedSum || expected === signedSum;
}

function parsePaxRecords(payload: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  let pos = 0;
  while (pos < payload.length) {
    let spaceIdx = -1;
    for (let i = pos; i < payload.length; i += 1) {
      if (payload[i] === 0x20) {
        spaceIdx = i;
        break;
      }
    }
    if (spaceIdx <= pos) {
      throw new Error("Malformed PAX extended header length in sandbox tar archive.");
    }
    const lenStr = payload.subarray(pos, spaceIdx).toString("ascii");
    if (!/^\d+$/.test(lenStr)) {
      throw new Error("Invalid PAX extended header record length in sandbox tar archive.");
    }
    const recordLen = Number.parseInt(lenStr, 10);
    if (!Number.isSafeInteger(recordLen) || recordLen < 5 || pos + recordLen > payload.length) {
      throw new Error("Out-of-bounds PAX extended header record in sandbox tar archive.");
    }
    const recordEnd = pos + recordLen;
    if (payload[recordEnd - 1] !== 0x0a) {
      throw new Error("PAX extended header record missing trailing newline in sandbox tar archive.");
    }
    const body = payload.subarray(spaceIdx + 1, recordEnd - 1).toString("utf8");
    const eqIdx = body.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error("PAX extended header record missing key=value separator in sandbox tar archive.");
    }
    const key = body.slice(0, eqIdx);
    const val = body.slice(eqIdx + 1);
    records[key] = val;
    pos = recordEnd;
  }
  return records;
}

/**
 * Stream-decompresses a gzipped archive to a temporary `.tar` file on disk while
 * enforcing `maxExtractedBytes` chunk-by-chunk (`O(1)` memory, zero `Buffer.concat`).
 * If the input file is already an uncompressed `.tar`, returns its path directly.
 */
async function materializeBoundedRawTarOnDisk(
  archivePath: string,
  scratchDir: string,
  maxExtractedBytes: number,
): Promise<{ rawTarPath: string; totalBytes: number }> {
  const stat = await fs.stat(archivePath);
  if (stat.size > maxExtractedBytes) {
    throw new Error(`Sandbox archive (${stat.size} bytes) exceeds maximum limit (${maxExtractedBytes} bytes).`);
  }

  const headHandle = await fs.open(archivePath, "r");
  const magic = Buffer.alloc(2);
  let bytesRead = 0;
  try {
    const res = await headHandle.read(magic, 0, 2, 0);
    bytesRead = res.bytesRead;
  } finally {
    await headHandle.close();
  }

  const isGzip = bytesRead === 2 && magic[0] === 0x1f && magic[1] === 0x8b;
  if (!isGzip) {
    return { rawTarPath: archivePath, totalBytes: stat.size };
  }

  const rawTarPath = path.join(scratchDir, "decompressed.tar");
  const totalBytes = await new Promise<number>((resolve, reject) => {
    const source = createReadStream(archivePath);
    const gunzip = zlib.createGunzip();
    const sink = createWriteStream(rawTarPath, { mode: 0o600, flags: "wx" });
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      source.destroy();
      gunzip.destroy();
      sink.destroy();
      reject(err);
    };

    source.on("error", fail);
    gunzip.on("error", (err) => fail(new Error(`Invalid gzip tar archive: ${err.message}`)));
    sink.on("error", fail);

    gunzip.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxExtractedBytes) {
        fail(new Error(`Decompressed sandbox tar archive exceeds ${maxExtractedBytes}-byte limit.`));
        return;
      }
      if (!sink.write(chunk)) {
        gunzip.pause();
      }
    });
    sink.on("drain", () => {
      gunzip.resume();
    });
    gunzip.on("end", () => {
      sink.end();
    });
    sink.on("finish", () => {
      if (settled) return;
      settled = true;
      resolve(total);
    });

    source.pipe(gunzip);
  });

  return { rawTarPath, totalBytes };
}

async function readExactFromFile(
  handle: fs.FileHandle,
  target: Buffer,
  length: number,
  position: number,
): Promise<void> {
  let readTotal = 0;
  while (readTotal < length) {
    const { bytesRead } = await handle.read(target, readTotal, length - readTotal, position + readTotal);
    if (bytesRead === 0) {
      throw new Error("Malformed sandbox tar archive: unexpected EOF.");
    }
    readTotal += bytesRead;
  }
}

function verifyTransitiveArchiveSymlinks(
  symlinks: Map<string, string>,
  resolvedDest: string,
): void {
  for (const [startLink, initialTarget] of symlinks.entries()) {
    let currentDirPosix = path.posix.dirname(startLink);
    let pendingTarget = initialTarget;
    let hops = 0;

    while (true) {
      hops += 1;
      if (hops > 40) {
        throw new Error(`Sandbox archive contains symlink cycle or excessive chain starting at: ${startLink}`);
      }
      if (path.posix.isAbsolute(pendingTarget) || path.isAbsolute(pendingTarget)) {
        throw new Error(`Sandbox archive symlink uses forbidden absolute target: ${startLink} -> ${pendingTarget}`);
      }
      const joinedHost = path.resolve(resolvedDest, currentDirPosix === "." ? "" : currentDirPosix, pendingTarget);
      const hostRel = path.relative(resolvedDest, joinedHost);
      if (hostRel === ".." || hostRel.startsWith(`..${path.sep}`) || path.isAbsolute(hostRel)) {
        throw new Error(`Sandbox archive symlink escapes destination: ${startLink} -> ${initialTarget}`);
      }

      const joinedPosix = path.posix.normalize(
        currentDirPosix === "." ? pendingTarget : `${currentDirPosix}/${pendingTarget}`,
      );
      if (joinedPosix === ".." || joinedPosix.startsWith("../") || path.posix.isAbsolute(joinedPosix)) {
        throw new Error(`Sandbox archive symlink escapes destination: ${startLink} -> ${initialTarget}`);
      }

      const segments = joinedPosix === "." ? [] : joinedPosix.split("/").filter(Boolean);
      let matchedPrefixLink: { prefix: string; target: string; remainder: string } | null = null;
      let prefix = "";
      for (let idx = 0; idx < segments.length; idx += 1) {
        prefix = prefix ? `${prefix}/${segments[idx]!}` : segments[idx]!;
        const target = symlinks.get(prefix);
        if (target !== undefined) {
          const remainder = segments.slice(idx + 1).join("/");
          matchedPrefixLink = { prefix, target, remainder };
          break;
        }
      }

      if (!matchedPrefixLink) {
        break;
      }
      currentDirPosix = path.posix.dirname(matchedPrefixLink.prefix);
      pendingTarget = matchedPrefixLink.remainder
        ? `${matchedPrefixLink.target}/${matchedPrefixLink.remainder}`
        : matchedPrefixLink.target;
    }
  }
}

async function validateRawTarFileOnDisk(
  rawTarPath: string,
  totalArchiveBytes: number,
  destDir: string,
): Promise<void> {
  if (totalArchiveBytes === 0 || totalArchiveBytes % 512 !== 0) {
    throw new Error("Malformed sandbox tar archive: byte length is empty or not a 512-byte multiple.");
  }

  const resolvedDest = path.resolve(destDir);
  const globalPax: Record<string, string> = {};
  let pendingPax: Record<string, string> | null = null;
  let pendingGnuPath: string | null = null;
  let pendingGnuLinkpath: string | null = null;

  const seenSymlinks = new Map<string, string>();
  const seenDirectories = new Set<string>();
  const headerBuf = Buffer.alloc(512);
  let entryCount = 0;
  let totalPayloadBytes = 0;
  let offset = 0;

  const handle = await fs.open(rawTarPath, "r");
  try {
    while (offset < totalArchiveBytes) {
      await readExactFromFile(handle, headerBuf, 512, offset);
      if (isZeroBlock(headerBuf, 0)) {
        if (pendingPax !== null || pendingGnuPath !== null || pendingGnuLinkpath !== null) {
          throw new Error("Malformed sandbox tar archive: dangling extended metadata header at EOF.");
        }
        break;
      }

      if (!verifyTarHeaderChecksum(headerBuf, 0)) {
        throw new Error("Malformed sandbox tar archive: invalid USTAR header checksum.");
      }

      const rawName = readTarString(headerBuf, 0, 100);
      const mode = parseTarNumericField(headerBuf.subarray(100, 108));
      const headerSize = parseTarNumericField(headerBuf.subarray(124, 136));
      if (mode === null || headerSize === null || headerSize < 0) {
        throw new Error("Malformed sandbox tar archive: invalid numeric mode or size field.");
      }

      const typeByte = headerBuf[156]!;
      const typeChar = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
      const rawLinkname = readTarString(headerBuf, 157, 100);
      const magic = readTarString(headerBuf, 257, 6);
      const rawPrefix = magic.startsWith("ustar") ? readTarString(headerBuf, 345, 155) : "";

      const isMetadataHeader =
        typeChar === "x" || typeChar === "g" || typeChar === "L" || typeChar === "K";
      let effectiveSize = headerSize;
      if (!isMetadataHeader) {
        const paxSizeStr = pendingPax?.size ?? globalPax.size;
        if (paxSizeStr !== undefined) {
          if (!/^\d+$/.test(paxSizeStr)) {
            throw new Error("Malformed PAX size override in sandbox tar archive.");
          }
          const parsedPaxSize = Number.parseInt(paxSizeStr, 10);
          if (!Number.isSafeInteger(parsedPaxSize) || parsedPaxSize < 0) {
            throw new Error("Out-of-range PAX size override in sandbox tar archive.");
          }
          effectiveSize = parsedPaxSize;
        }
      }

      const dataStart = offset + 512;
      const paddedSize = Math.ceil(effectiveSize / 512) * 512;
      if (dataStart + paddedSize > totalArchiveBytes) {
        throw new Error("Malformed sandbox tar archive: member payload truncated.");
      }
      offset = dataStart + paddedSize;

      // Read small PAX/GNU extended metadata payloads; seek past regular file data in O(1) RAM!
      if (isMetadataHeader) {
        if (effectiveSize > MAX_TAR_METADATA_HEADER_BYTES) {
          throw new Error(`Tar extended metadata header (${effectiveSize} bytes) exceeds 1 MiB limit.`);
        }
        const payloadBuf = Buffer.alloc(effectiveSize);
        if (effectiveSize > 0) {
          await readExactFromFile(handle, payloadBuf, effectiveSize, dataStart);
        }
        if (typeChar === "x") {
          pendingPax = { ...(pendingPax ?? {}), ...parsePaxRecords(payloadBuf) };
        } else if (typeChar === "g") {
          Object.assign(globalPax, parsePaxRecords(payloadBuf));
        } else if (typeChar === "L") {
          const str = payloadBuf.toString("utf8").replace(/\0+$/, "");
          if (str.includes("\0")) {
            throw new Error("GNU LongName tar header contains embedded NUL byte.");
          }
          pendingGnuPath = str;
        } else if (typeChar === "K") {
          const str = payloadBuf.toString("utf8").replace(/\0+$/, "");
          if (str.includes("\0")) {
            throw new Error("GNU LongLink tar header contains embedded NUL byte.");
          }
          pendingGnuLinkpath = str;
        }
        continue;
      }

      entryCount += 1;
      if (entryCount > MAX_TAR_ENTRIES) {
        throw new Error(`Sandbox tar archive exceeds maximum entry count (${MAX_TAR_ENTRIES}).`);
      }

      const ustarName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
      const entryPath = pendingPax?.path ?? pendingGnuPath ?? globalPax.path ?? ustarName;
      const linkTarget = pendingPax?.linkpath ?? pendingGnuLinkpath ?? globalPax.linkpath ?? rawLinkname;

      pendingPax = null;
      pendingGnuPath = null;
      pendingGnuLinkpath = null;

      // Strict allowlist of entry types: regular file ('0'), directory ('5'), symlink ('2').
      if (typeChar !== "0" && typeChar !== "5" && typeChar !== "2") {
        throw new Error(`Refusing unsafe tar member type (${typeChar}) from sandbox archive.`);
      }

      if ((mode & 0o6000) !== 0) {
        throw new Error(`Refusing tar member with special setuid/setgid mode bits: ${entryPath}`);
      }

      totalPayloadBytes += effectiveSize;
      if (totalPayloadBytes > MAX_SYNC_EXTRACT_BYTES) {
        throw new Error(`Sandbox tar archive payload exceeds ${MAX_SYNC_EXTRACT_BYTES}-byte limit.`);
      }

      if (entryPath.includes("\0") || entryPath.includes("\\") || /^[A-Za-z]:/.test(entryPath)) {
        throw new Error(`Sandbox archive member escapes destination: ${entryPath}`);
      }

      const trimmedSlashes = entryPath.replace(/\/+$/, "");
      if (trimmedSlashes === "" || trimmedSlashes === "." || trimmedSlashes === "./") {
        if (typeChar === "5") {
          continue;
        }
        throw new Error(`Sandbox archive non-directory member targets archive root: ${entryPath}`);
      }

      if (entryPath.startsWith("/") || entryPath.split("/").includes("..")) {
        throw new Error(`Sandbox archive member escapes destination: ${entryPath}`);
      }

      const cleanEntry = path.posix.normalize(trimmedSlashes);
      if (
        cleanEntry === "" ||
        cleanEntry === "." ||
        path.posix.isAbsolute(cleanEntry) ||
        cleanEntry === ".." ||
        cleanEntry.startsWith("../") ||
        cleanEntry.includes("/../")
      ) {
        throw new Error(`Sandbox archive member escapes destination: ${entryPath}`);
      }

      const targetHostPath = path.resolve(resolvedDest, cleanEntry);
      const rel = path.relative(resolvedDest, targetHostPath);
      if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new Error(`Sandbox archive member escapes destination root: ${entryPath}`);
      }

      const segments = cleanEntry.split("/");
      let ancestor = "";
      for (let i = 0; i < segments.length - 1; i += 1) {
        ancestor = ancestor ? `${ancestor}/${segments[i]!}` : segments[i]!;
        if (seenSymlinks.has(ancestor)) {
          throw new Error(`Sandbox archive member traverses through symlink ${ancestor}: ${entryPath}`);
        }
        seenDirectories.add(ancestor);
      }

      if (typeChar === "5") {
        if (seenSymlinks.has(cleanEntry)) {
          throw new Error(`Sandbox archive directory collides with symlink: ${entryPath}`);
        }
        seenDirectories.add(cleanEntry);
      } else if (typeChar === "2") {
        if (seenDirectories.has(cleanEntry)) {
          throw new Error(`Sandbox archive symlink collides with directory: ${entryPath}`);
        }
        if (!linkTarget || linkTarget.includes("\0") || linkTarget.includes("\\") || /^[A-Za-z]:/.test(linkTarget)) {
          throw new Error(`Malformed or unsafe symlink tar member: ${entryPath} -> ${linkTarget}`);
        }
        if (linkTarget.startsWith("/") || path.posix.isAbsolute(linkTarget) || path.isAbsolute(linkTarget)) {
          throw new Error(`Sandbox archive symlink uses forbidden absolute target: ${entryPath} -> ${linkTarget}`);
        }
        const resolvedLinkTarget = path.resolve(path.dirname(targetHostPath), linkTarget);
        const linkRel = path.relative(resolvedDest, resolvedLinkTarget);
        if (linkRel === ".." || linkRel.startsWith(`..${path.sep}`) || path.isAbsolute(linkRel)) {
          throw new Error(`Sandbox archive symlink escapes destination: ${entryPath} -> ${linkTarget}`);
        }
        seenSymlinks.set(cleanEntry, linkTarget);
      }
    }
  } finally {
    await handle.close();
  }

  verifyTransitiveArchiveSymlinks(seenSymlinks, resolvedDest);
}

/**
 * Validates every tar archive member header, PAX/GNU extended header, path, and
 * symlink target directly from the on-disk tar stream in O(1) (~4 KiB) memory
 * BEFORE extracting a sandbox-produced archive on the host (SANDBOX-REQUIREMENTS.md Surface 1).
 */
export async function validateHostTarArchive(archivePath: string, destDir: string): Promise<void> {
  const scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-foundry-tarval-"));
  try {
    const { rawTarPath, totalBytes } = await materializeBoundedRawTarOnDisk(
      archivePath,
      scratchDir,
      MAX_SYNC_EXTRACT_BYTES,
    );
    await validateRawTarFileOnDisk(rawTarPath, totalBytes, destDir);
  } finally {
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function promoteExtractedTreeToHost(srcDir: string, destDir: string, rootDestDir = destDir): Promise<void> {
  const destStat = await fs.lstat(destDir).catch(() => null);
  if (destStat) {
    if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
      throw new Error(`Refusing to extract into non-directory or symlink on host: ${destDir}`);
    }
  } else {
    await fs.mkdir(destDir, { recursive: true });
  }

  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const existing = await fs.lstat(destPath).catch(() => null);
    if (existing?.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite or traverse pre-existing host symlink during syncOut: ${destPath}`);
    }

    const srcStat = await fs.lstat(srcPath);
    if (srcStat.isDirectory()) {
      await promoteExtractedTreeToHost(srcPath, destPath, rootDestDir);
    } else if (srcStat.isSymbolicLink()) {
      if (existing?.isDirectory()) {
        throw new Error(`Refusing to replace host directory with symlink during syncOut: ${destPath}`);
      }
      const linkTarget = await fs.readlink(srcPath);
      if (path.isAbsolute(linkTarget) || path.posix.isAbsolute(linkTarget)) {
        throw new Error(`Sandbox archive symlink uses forbidden absolute target: ${entry.name} -> ${linkTarget}`);
      }
      const resolvedTarget = path.resolve(destDir, linkTarget);
      const rel = path.relative(rootDestDir, resolvedTarget);
      if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new Error(`Sandbox archive symlink escapes destination: ${entry.name} -> ${linkTarget}`);
      }
      if (existing) {
        await fs.unlink(destPath);
      }
      await fs.symlink(linkTarget, destPath);
    } else if (srcStat.isFile()) {
      if (existing?.isDirectory()) {
        throw new Error(`Refusing to replace host directory with file during syncOut: ${destPath}`);
      }
      const data = await fs.readFile(srcPath);
      await atomicWriteHostFile(destPath, data, srcStat.mode & 0o777);
    }
  }
}

async function createHostTarballBuffer(mapping: PluginSyncFileMapping): Promise<Buffer> {
  // Never embed .paperclip-published inside the tarball itself; the Go launcher
  // writes .paperclip-published only AFTER extraction and PostUploadCommands succeed.
  const entries = (await fs.readdir(mapping.sourcePath))
    .filter((entry) => entry !== PUBLISHED_DIGEST_FILE)
    .sort((a, b) => a.localeCompare(b));
  if (entries.length === 0) {
    return await new Promise<Buffer>((resolve, reject) => {
      zlib.gzip(Buffer.alloc(1024), (err, out) => (err ? reject(err) : resolve(out)));
    });
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-foundry-syncin-"));
  const archivePath = path.join(tmpDir, "bundle.tar.gz");
  try {
    const excludeArgs = ["._*", PUBLISHED_DIGEST_FILE, ...(mapping.exclude ?? [])].flatMap((ex) => [
      "--exclude",
      ex,
    ]);
    await execFileAsync(
      "tar",
      [
        "-cz",
        ...(mapping.followSymlinks ? ["-h"] : []),
        "-f",
        archivePath,
        "-C",
        mapping.sourcePath,
        ...excludeArgs,
        "--",
        ...entries,
      ],
      { env: { ...process.env, COPYFILE_DISABLE: "1" }, maxBuffer: MAX_TAR_EXEC_BUFFER_BYTES },
    );
    const stat = await fs.stat(archivePath);
    if (stat.size > MAX_SYNC_ARCHIVE_BYTES) {
      throw new Error(
        `Azure Foundry syncIn directory archive for ${mapping.sourcePath} (${stat.size} bytes) exceeds maximum sync payload size (${MAX_SYNC_ARCHIVE_BYTES} bytes).`,
      );
    }
    return await fs.readFile(archivePath);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function readLocalSkillDigest(dirPath: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(path.join(dirPath, PUBLISHED_DIGEST_FILE), "utf8");
    const trimmed = raw.trim();
    return /^[a-f0-9]{64}$/i.test(trimmed) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

async function atomicWriteHostFile(destPath: string, data: Buffer, mode?: number): Promise<void> {
  const dir = path.dirname(destPath);
  await fs.mkdir(dir, { recursive: true });
  const existing = await fs.lstat(destPath).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite pre-existing host symlink: ${destPath}`);
  }
  const tmpPath = path.join(dir, `.paperclip-foundry-out-${randomUUID()}`);
  const fileMode = mode !== undefined ? mode & 0o777 : 0o600;
  try {
    const handle = await fs.open(tmpPath, "wx", fileMode);
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    await fs.chmod(tmpPath, fileMode);
    await fs.rename(tmpPath, destPath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function performFoundrySyncIn(input: {
  client: FoundryClient;
  sessionId: string;
  sandboxRoot: string;
  operations: PluginSyncOperation[];
  timeoutMs?: number;
}): Promise<PluginEnvironmentSyncResult> {
  const results: PluginEnvironmentSyncResult["operations"] = [];

  for (const op of input.operations) {
    let filesTransferred = 0;
    let bytesTransferred = 0;
    let commandsExecutedOnLastUpload = false;

    for (const cmd of op.postUploadCommands ?? []) {
      if (cmd.cwd) {
        assertConfinedSandboxPath(input.sandboxRoot, cmd.cwd, "postUploadCommand cwd");
      }
    }

    for (let idx = 0; idx < op.files.length; idx += 1) {
      const mapping = op.files[idx]!;
      assertConfinedSandboxPath(input.sandboxRoot, mapping.targetPath, "syncIn target");
      const isLastMapping = idx === op.files.length - 1;
      const postUploadCommands = isLastMapping ? op.postUploadCommands : undefined;

      if (mapping.kind === "file") {
        const stat = await fs.stat(mapping.sourcePath);
        if (stat.size > MAX_SYNC_ARCHIVE_BYTES) {
          throw new Error(
            `Azure Foundry syncIn file ${mapping.sourcePath} (${stat.size} bytes) exceeds maximum sync payload size (${MAX_SYNC_ARCHIVE_BYTES} bytes).`,
          );
        }
        const data = await fs.readFile(mapping.sourcePath);
        if (data.byteLength > MAX_SYNC_ARCHIVE_BYTES) {
          throw new Error(
            `Azure Foundry syncIn file ${mapping.sourcePath} (${data.byteLength} bytes) exceeds maximum sync payload size (${MAX_SYNC_ARCHIVE_BYTES} bytes).`,
          );
        }
        const resp = await input.client.invoke<{
          filesTransferred: number;
          bytesTransferred: number;
        }>(
          input.sessionId,
          {
            op: "sync_in",
            payload: {
              targetPath: mapping.targetPath,
              kind: "file",
              contentBase64: data.toString("base64"),
              ...(mapping.mode !== undefined ? { mode: mapping.mode } : {}),
              allowedRoot: input.sandboxRoot,
              ...(postUploadCommands?.length ? { postUploadCommands } : {}),
            },
          },
          { timeoutMs: input.timeoutMs, includeRestoreHint: true },
        );
        if (postUploadCommands?.length) {
          commandsExecutedOnLastUpload = true;
        }
        filesTransferred += resp.result?.filesTransferred ?? 1;
        bytesTransferred += resp.result?.bytesTransferred ?? data.byteLength;
      } else {
        // Check for .paperclip-published SHA-256 digest to enable 0ms skip on unchanged
        // skill bundles. Never attach postUploadCommands to the probe itself so multi-file
        // operations always finish syncing every mapping before postUploadCommands run!
        const skillDigest = await readLocalSkillDigest(mapping.sourcePath);
        if (skillDigest) {
          const probeResp = await input.client.invoke<{
            skipped: boolean;
            cacheMiss?: boolean;
            filesTransferred: number;
            bytesTransferred: number;
          }>(
            input.sessionId,
            {
              op: "sync_in",
              payload: {
                targetPath: mapping.targetPath,
                kind: "directory",
                skillDigest,
                digestProbe: true,
                allowedRoot: input.sandboxRoot,
              },
            },
            { timeoutMs: input.timeoutMs, includeRestoreHint: true },
          );
          if (probeResp.result?.skipped) {
            continue;
          }
        }

        const tarBuffer = await createHostTarballBuffer(mapping);
        const resp = await input.client.invoke<{
          skipped: boolean;
          filesTransferred: number;
          bytesTransferred: number;
        }>(
          input.sessionId,
          {
            op: "sync_in",
            payload: {
              targetPath: mapping.targetPath,
              kind: "directory",
              contentBase64: tarBuffer.toString("base64"),
              ...(skillDigest ? { skillDigest } : {}),
              allowedRoot: input.sandboxRoot,
              ...(postUploadCommands?.length ? { postUploadCommands } : {}),
            },
          },
          { timeoutMs: input.timeoutMs, includeRestoreHint: true },
        );
        if (postUploadCommands?.length) {
          commandsExecutedOnLastUpload = true;
        }
        filesTransferred += resp.result?.filesTransferred ?? 0;
        bytesTransferred += resp.result?.bytesTransferred ?? tarBuffer.byteLength;
      }
    }

    // Run postUploadCommands when op.files was empty OR when the final mapping skipped
    // re-uploading via digest hit after all preceding mappings finished syncing.
    if (!commandsExecutedOnLastUpload && op.postUploadCommands?.length) {
      const lastMapping = op.files[op.files.length - 1];
      const defaultCwd = lastMapping
        ? lastMapping.kind === "directory"
          ? lastMapping.targetPath
          : path.posix.dirname(lastMapping.targetPath)
        : input.sandboxRoot;
      for (const cmd of op.postUploadCommands) {
        const cwd = cmd.cwd ?? defaultCwd;
        assertConfinedSandboxPath(input.sandboxRoot, cwd, "postUploadCommand cwd");
        const execRes = await input.client.exec(
          input.sessionId,
          {
            command: "/bin/sh",
            args: ["-c", cmd.command],
            cwd,
            timeoutMs: cmd.timeoutMs ?? input.timeoutMs,
          },
          cmd.timeoutMs ?? input.timeoutMs,
        );
        if (execRes.result?.timedOut || (execRes.result?.exitCode ?? 1) !== 0) {
          throw new Error(
            `Azure Foundry postUploadCommand failed (exit=${execRes.result?.exitCode}): ${execRes.result?.stderr ?? ""}`,
          );
        }
      }
    }

    results.push({
      operationId: op.operationId,
      filesTransferred,
      bytesTransferred,
    });
  }

  return { operations: results };
}

export async function performFoundrySyncOut(input: {
  client: FoundryClient;
  sessionId: string;
  sandboxRoot: string;
  operations: PluginSyncOperation[];
  allowedHostRoot?: string;
  timeoutMs?: number;
}): Promise<PluginEnvironmentSyncResult> {
  const results: PluginEnvironmentSyncResult["operations"] = [];

  for (const op of input.operations) {
    if (op.postUploadCommands?.length) {
      throw new Error("Azure Foundry syncOut operations cannot execute postUploadCommands.");
    }
    let filesTransferred = 0;
    let bytesTransferred = 0;

    for (const mapping of op.files) {
      assertConfinedSandboxPath(input.sandboxRoot, mapping.sourcePath, "syncOut source");
      const hostTarget = await validateSyncOutHostTarget(mapping.targetPath, input.allowedHostRoot);

      const resp = await input.client.invoke<{
        contentBase64: string;
        filesTransferred: number;
        bytesTransferred: number;
      }>(
        input.sessionId,
        {
          op: "sync_out",
          payload: {
            sourcePath: mapping.sourcePath,
            kind: mapping.kind,
            exclude: mapping.exclude,
            followSymlinks: mapping.followSymlinks,
            allowedRoot: input.sandboxRoot,
          },
        },
        { timeoutMs: input.timeoutMs, includeRestoreHint: true },
      );

      const b64 = resp.result?.contentBase64 ?? "";
      if (b64.length > MAX_SYNC_BASE64_CHARS) {
        throw new Error(
          `Azure Foundry syncOut payload for ${mapping.sourcePath} exceeds maximum sync payload size (${MAX_SYNC_ARCHIVE_BYTES} bytes).`,
        );
      }
      const raw = Buffer.from(b64, "base64");
      if (raw.byteLength > MAX_SYNC_ARCHIVE_BYTES) {
        throw new Error(
          `Azure Foundry syncOut payload for ${mapping.sourcePath} (${raw.byteLength} bytes) exceeds maximum sync payload size (${MAX_SYNC_ARCHIVE_BYTES} bytes).`,
        );
      }

      if (mapping.kind === "file") {
        await atomicWriteHostFile(hostTarget, raw, mapping.mode);
        filesTransferred += 1;
        bytesTransferred += raw.byteLength;
      } else {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-foundry-syncout-"));
        const archivePath = path.join(tmpDir, "out.tar.gz");
        const extractDir = path.join(tmpDir, "extracted");
        try {
          await fs.writeFile(archivePath, raw, { mode: 0o600 });
          await fs.mkdir(extractDir, { recursive: true });
          // Stream-decompress once inside tmpDir, binary-validate every header in O(1) RAM,
          // extract into fresh empty extractDir, and promote with lstat guards!
          const { rawTarPath, totalBytes } = await materializeBoundedRawTarOnDisk(
            archivePath,
            tmpDir,
            MAX_SYNC_EXTRACT_BYTES,
          );
          await validateRawTarFileOnDisk(rawTarPath, totalBytes, extractDir);
          await execFileAsync(
            "tar",
            ["-xf", rawTarPath, "-C", extractDir, "--no-same-owner", "--no-same-permissions"],
            { maxBuffer: MAX_TAR_EXEC_BUFFER_BYTES },
          );
          await promoteExtractedTreeToHost(extractDir, hostTarget);
          if (mapping.mode !== undefined) {
            await fs.chmod(hostTarget, mapping.mode & 0o777);
          }
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        }
        filesTransferred += resp.result?.filesTransferred ?? 0;
        bytesTransferred += resp.result?.bytesTransferred ?? raw.byteLength;
      }
    }

    results.push({
      operationId: op.operationId,
      filesTransferred,
      bytesTransferred,
    });
  }

  return { operations: results };
}
