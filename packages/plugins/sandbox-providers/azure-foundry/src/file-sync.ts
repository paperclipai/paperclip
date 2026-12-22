import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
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
const MAX_SYNC_EXTRACT_BYTES = 256 * 1024 * 1024;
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

async function canonicalizeWithMissingTail(targetPath: string): Promise<string> {
  let probe = path.resolve(targetPath);
  const trailing: string[] = [];
  while (true) {
    try {
      await fs.lstat(probe);
      break;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      trailing.unshift(path.basename(probe));
      probe = parent;
    }
  }
  const realProbe = await fs.realpath(probe).catch(() => probe);
  return path.join(realProbe, ...trailing);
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
 * On the plugin RPC path, the Paperclip host orchestrator confines workspace
 * and asset roots before invoking `environmentSyncOut`; here we additionally
 * reject NUL bytes, non-absolute paths, any `..` traversal segments, and any
 * pre-existing leaf symlink (plus enforce `allowedHostRoot` confinement when
 * supplied directly).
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
      // Negative base-256 size/value is invalid for archive sizes/modes.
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

async function readBoundedTarStreamFromDisk(archivePath: string, maxExtractedBytes: number): Promise<Buffer> {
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
    return await fs.readFile(archivePath);
  }

  return await new Promise<Buffer>((resolve, reject) => {
    const source = createReadStream(archivePath);
    const gunzip = zlib.createGunzip();
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      source.destroy();
      gunzip.destroy();
      reject(err);
    };

    source.on("error", fail);
    gunzip.on("error", (err) => fail(new Error(`Invalid gzip tar archive: ${err.message}`)));
    gunzip.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxExtractedBytes) {
        fail(new Error(`Decompressed sandbox tar archive exceeds ${maxExtractedBytes}-byte limit.`));
        return;
      }
      chunks.push(chunk);
    });
    gunzip.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });

    source.pipe(gunzip);
  });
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

/**
 * Validates every tar archive member header, PAX/GNU extended header, path, and
 * symlink target directly from the binary tar stream BEFORE extracting a
 * sandbox-produced archive on the host (SANDBOX-REQUIREMENTS.md Surface 1).
 *
 * Zero dependency on platform `tar -tv` human-readable column formatting, making
 * it 100% deterministic across Linux (GNU tar / busybox) and macOS (bsdtar) and
 * immune to ` -> ` delimiter spoofing in filenames.
 */
export async function validateHostTarArchive(archivePath: string, destDir: string): Promise<void> {
  const tarBytes = await readBoundedTarStreamFromDisk(archivePath, MAX_SYNC_EXTRACT_BYTES);
  if (tarBytes.byteLength === 0 || tarBytes.byteLength % 512 !== 0) {
    throw new Error("Malformed sandbox tar archive: byte length is empty or not a 512-byte multiple.");
  }

  const resolvedDest = path.resolve(destDir);
  const globalPax: Record<string, string> = {};
  let pendingPax: Record<string, string> | null = null;
  let pendingGnuPath: string | null = null;
  let pendingGnuLinkpath: string | null = null;

  const seenSymlinks = new Map<string, string>();
  const seenDirectories = new Set<string>();
  let entryCount = 0;
  let totalPayloadBytes = 0;
  let offset = 0;

  while (offset < tarBytes.byteLength) {
    if (isZeroBlock(tarBytes, offset)) {
      if (pendingPax !== null || pendingGnuPath !== null || pendingGnuLinkpath !== null) {
        throw new Error("Malformed sandbox tar archive: dangling extended metadata header at EOF.");
      }
      break;
    }

    if (!verifyTarHeaderChecksum(tarBytes, offset)) {
      throw new Error("Malformed sandbox tar archive: invalid USTAR header checksum.");
    }

    const rawName = readTarString(tarBytes, offset, 100);
    const mode = parseTarNumericField(tarBytes.subarray(offset + 100, offset + 108));
    const headerSize = parseTarNumericField(tarBytes.subarray(offset + 124, offset + 136));
    if (mode === null || headerSize === null || headerSize < 0) {
      throw new Error("Malformed sandbox tar archive: invalid numeric mode or size field.");
    }

    const typeByte = tarBytes[offset + 156]!;
    const typeChar = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const rawLinkname = readTarString(tarBytes, offset + 157, 100);
    const magic = readTarString(tarBytes, offset + 257, 6);
    const rawPrefix = magic.startsWith("ustar") ? readTarString(tarBytes, offset + 345, 155) : "";

    let effectiveSize = headerSize;
    if (typeChar !== "x" && typeChar !== "g" && typeChar !== "L" && typeChar !== "K") {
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
    if (dataStart + paddedSize > tarBytes.byteLength) {
      throw new Error("Malformed sandbox tar archive: member payload truncated.");
    }
    const payloadSlice = tarBytes.subarray(dataStart, dataStart + effectiveSize);
    offset = dataStart + paddedSize;

    // Extended metadata blocks
    if (typeChar === "x") {
      pendingPax = { ...(pendingPax ?? {}), ...parsePaxRecords(payloadSlice) };
      continue;
    }
    if (typeChar === "g") {
      Object.assign(globalPax, parsePaxRecords(payloadSlice));
      continue;
    }
    if (typeChar === "L") {
      const str = payloadSlice.toString("utf8").replace(/\0+$/, "");
      if (str.includes("\0")) {
        throw new Error("GNU LongName tar header contains embedded NUL byte.");
      }
      pendingGnuPath = str;
      continue;
    }
    if (typeChar === "K") {
      const str = payloadSlice.toString("utf8").replace(/\0+$/, "");
      if (str.includes("\0")) {
        throw new Error("GNU LongLink tar header contains embedded NUL byte.");
      }
      pendingGnuLinkpath = str;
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
    // Reject hardlinks ('1'), char/block devices ('3'/'4'), FIFOs ('6'), and unknown vendor types.
    if (typeChar !== "0" && typeChar !== "5" && typeChar !== "2") {
      throw new Error(`Refusing unsafe tar member type (${typeChar}) from sandbox archive.`);
    }

    // Reject setuid / setgid mode bits.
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

    if (
      entryPath.startsWith("/") ||
      entryPath.split("/").includes("..")
    ) {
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

    // Reject entries that traverse through a previously declared symlink directory in the archive.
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

  verifyTransitiveArchiveSymlinks(seenSymlinks, resolvedDest);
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
  const entries = (await fs.readdir(mapping.sourcePath)).sort((a, b) => a.localeCompare(b));
  if (entries.length === 0) {
    return await new Promise<Buffer>((resolve, reject) => {
      zlib.gzip(Buffer.alloc(1024), (err, out) => (err ? reject(err) : resolve(out)));
    });
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-foundry-syncin-"));
  const archivePath = path.join(tmpDir, "bundle.tar.gz");
  try {
    const excludeArgs = ["._*", ...(mapping.exclude ?? [])].flatMap((ex) => ["--exclude", ex]);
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
    // Write with restrictive mode BEFORE bytes land (SANDBOX-REQUIREMENTS.md).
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

    for (let idx = 0; idx < op.files.length; idx += 1) {
      const mapping = op.files[idx]!;
      assertConfinedSandboxPath(input.sandboxRoot, mapping.targetPath, "syncIn target");
      const isLastMapping = idx === op.files.length - 1;
      const postUploadCommands = isLastMapping ? op.postUploadCommands : undefined;
      for (const cmd of postUploadCommands ?? []) {
        if (cmd.cwd) {
          assertConfinedSandboxPath(input.sandboxRoot, cmd.cwd, "postUploadCommand cwd");
        }
      }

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
        filesTransferred += resp.result?.filesTransferred ?? 1;
        bytesTransferred += resp.result?.bytesTransferred ?? data.byteLength;
      } else {
        // Check for .paperclip-published SHA-256 digest to enable 0ms skip on unchanged
        // skill bundles, while still executing postUploadCommands on digest hits!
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
                ...(postUploadCommands?.length ? { postUploadCommands } : {}),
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
        filesTransferred += resp.result?.filesTransferred ?? 0;
        bytesTransferred += resp.result?.bytesTransferred ?? tarBuffer.byteLength;
      }
    }

    // If an operation had postUploadCommands but zero files, run them explicitly.
    if (op.files.length === 0 && op.postUploadCommands?.length) {
      for (const cmd of op.postUploadCommands) {
        if (cmd.cwd) assertConfinedSandboxPath(input.sandboxRoot, cmd.cwd, "postUploadCommand cwd");
        const execRes = await input.client.exec(
          input.sessionId,
          {
            command: "/bin/sh",
            args: ["-c", cmd.command],
            cwd: cmd.cwd ?? input.sandboxRoot,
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
          // Boundary control: binary-parse and validate every archive member & symlink
          // BEFORE extracting into a fresh empty directory, then promote with lstat checks!
          await validateHostTarArchive(archivePath, extractDir);
          await execFileAsync(
            "tar",
            ["-xzf", archivePath, "-C", extractDir, "--no-same-owner", "--no-same-permissions"],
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
