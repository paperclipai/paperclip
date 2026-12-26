import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream, promises as fs, type BigIntStats } from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, createGunzip } from "node:zlib";
import { extract, pack } from "tar-stream";
import type { SkillPackageFileMapping } from "@paperclipai/db";
import type { CompanySkillVersionFileInventoryEntry } from "@paperclipai/shared";
import { REPOSITORY_CONTENT_DIR } from "./skill-repository-package.js";
import { assertSkillSnapshotPath, skillFileBytes, skillSnapshotHash, MAX_SKILL_SNAPSHOT_BYTES, MAX_SKILL_SNAPSHOT_FILES } from "./skill-snapshot.js";
import { recordFileManifestVerification } from "./file-manifest-cache.js";

export const MAX_SKILL_PACKAGE_BYTES = MAX_SKILL_SNAPSHOT_BYTES;
export const MAX_SKILL_PACKAGE_FILES = MAX_SKILL_SNAPSHOT_FILES;
export const MAX_SKILL_MANIFEST_BYTES = 48 * 1024 * 1024;
export const MAX_SKILL_PACKAGE_PATH_LENGTH = 4096;
export class SkillPackageFileTooLarge extends Error {}
export function assertSkillPackageFileSize(size: number, maxBytes = Number.MAX_SAFE_INTEGER) {
  if (size > maxBytes) throw new SkillPackageFileTooLarge("Skill file exceeds the requested byte limit");
}
export type SkillPackageFile = {
  path: string;
  kind: CompanySkillVersionFileInventoryEntry["kind"];
  encoding: "utf8" | "base64";
  executable: boolean;
  size: number;
  sha256: string;
};
export type SkillPackageManifest = {
  format: "paperclip-skill-package/v1";
  contentHash: string;
  totalBytes: number;
  files: SkillPackageFile[];
};

// A historical mapping selects and renames files. Only the manifest describes the bytes and modes.
export function mappedSkillPackageFiles(manifest: SkillPackageManifest, mappings: readonly SkillPackageFileMapping[] | null) {
  if (!mappings) return manifest.files.map(file => {
    assertSkillSnapshotPath(file.path);
    return { ...file, sourcePath: file.path };
  });
  const byPath = new Map(manifest.files.map(file => [file.path, file]));
  return mappings.map(({ path, sourcePath, kind, encoding }) => {
    assertSkillSnapshotPath(path);
    assertSkillSnapshotPath(sourcePath);
    const file = byPath.get(sourcePath);
    if (!file) throw new Error("Skill version references a missing package file");
    return { ...file, path, sourcePath, kind, encoding: encoding ?? file.encoding };
  });
}

const kinds = new Set(["skill", "markdown", "reference", "script", "asset", "other"]);
export const packageSha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

export function validateSkillPackageManifest(value: unknown): SkillPackageManifest {
  const manifest = value as SkillPackageManifest;
  if (!manifest || manifest.format !== "paperclip-skill-package/v1" || !/^[a-f0-9]{64}$/.test(manifest.contentHash)
    || !Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > MAX_SKILL_PACKAGE_FILES) {
    throw new Error("Invalid skill package manifest");
  }
  const paths = new Set<string>();
  let total = 0;
  for (const file of manifest.files) {
    assertSkillSnapshotPath(file.path);
    // A portable repository fork adds one generated directory to scanner-accepted paths.
    const sourcePath = file.path.startsWith(`${REPOSITORY_CONTENT_DIR}/`) ? file.path.slice(REPOSITORY_CONTENT_DIR.length + 1) : file.path;
    if (sourcePath.length > MAX_SKILL_PACKAGE_PATH_LENGTH || sourcePath.split("/").length > 64 || paths.has(file.path)
      || !kinds.has(file.kind) || !["utf8", "base64"].includes(file.encoding) || typeof file.executable !== "boolean"
      || !Number.isSafeInteger(file.size) || file.size < 0 || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error("Invalid skill package file");
    paths.add(file.path);
    total += file.size;
  }
  for (const file of manifest.files) {
    let parent = path.posix.dirname(file.path);
    while (parent !== ".") {
      if (paths.has(parent)) throw new Error("Conflicting skill package paths");
      parent = path.posix.dirname(parent);
    }
  }
  if (total !== manifest.totalBytes || total > MAX_SKILL_PACKAGE_BYTES) throw new Error("Skill package exceeds its byte bound");
  return manifest;
}

export function skillPackageManifest(files: CompanySkillVersionFileInventoryEntry[]): SkillPackageManifest {
  return validateSkillPackageManifest({
    format: "paperclip-skill-package/v1", contentHash: skillSnapshotHash(files),
    totalBytes: files.reduce((sum, file) => sum + skillFileBytes(file).length, 0),
    files: files.map(file => {
      const bytes = skillFileBytes(file);
      return { path: file.path, kind: file.kind, encoding: file.encoding ?? "utf8", executable: Boolean(file.executable), size: bytes.length, sha256: packageSha256(bytes) };
    }),
  });
}

/** JSONB reorders object keys. Preserve the archive manifest's v1 wire encoding
 * when a recovery recipe is read back from PostgreSQL. Array order is retained. */
export function skillPackageManifestBytes(manifest: SkillPackageManifest): Buffer {
  return Buffer.from(JSON.stringify({ format: manifest.format, contentHash: manifest.contentHash, totalBytes: manifest.totalBytes,
    files: manifest.files.map(file => ({ path: file.path, kind: file.kind, encoding: file.encoding,
      executable: file.executable, size: file.size, sha256: file.sha256 })) }));
}

const HASH_STREAM_HIGH_WATER_MARK = 256 * 1024;

export function boundedHashStream(maxBytes: number) {
  const hash = createHash("sha256");
  let bytes = 0;
  const stream = new Transform({
    highWaterMark: HASH_STREAM_HIGH_WATER_MARK,
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > maxBytes) return done(new Error("Skill package stream exceeds its byte bound"));
      hash.update(chunk);
      done(null, chunk);
    },
  });
  return { stream, result: () => ({ bytes, sha256: hash.digest("hex") }) };
}

export async function writeSkillPackageArchive(filename: string, files: CompanySkillVersionFileInventoryEntry[], signal?: AbortSignal) {
  const archive = pack();
  const digest = boundedHashStream(MAX_SKILL_PACKAGE_BYTES + MAX_SKILL_MANIFEST_BYTES);
  const writing = pipeline(archive, createGzip({ level: 3 }), digest.stream, createWriteStream(filename, { flags: "wx", mode: 0o600 }), { signal });
  // Attach a handler before producing entries so an early filesystem failure is observed.
  void writing.catch(() => {});
  try {
    for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => archive.entry({
        name: `files/${assertSkillSnapshotPath(file.path)}`, type: "file", mode: file.executable ? 0o555 : 0o444,
        mtime: new Date(0), uid: 0, gid: 0,
      }, skillFileBytes(file), error => error ? reject(error) : resolve()).once("error", reject));
    }
    archive.finalize();
    await writing;
    return digest.result();
  } catch (error) {
    archive.destroy(error as Error);
    await writing.catch(() => {});
    throw error;
  }
}

const EXTRACT_WRITE_CONCURRENCY = 24;
const EXTRACT_BUFFERED_ENTRY_MAX_BYTES = 4 * 1024 * 1024;
const EXTRACT_BUFFERED_INFLIGHT_MAX_BYTES = 16 * 1024 * 1024;

export async function extractSkillPackageArchive(filename: string | Buffer, directory: string, manifest: SkillPackageManifest,
  signal?: AbortSignal, destinations?: ReadonlyMap<string, string>) {
  const archive = extract();
  const expected = new Map(manifest.files.map(file => [`files/${file.path}`, file]));
  const expanded = boundedHashStream(MAX_SKILL_PACKAGE_BYTES + MAX_SKILL_PACKAGE_FILES * 8192);
  const reading = pipeline(typeof filename === "string" ? createReadStream(filename) : Readable.from([filename]), createGunzip(), expanded.stream, archive, { signal });
  void reading.catch(() => {});
  const umask = process.umask();
  const rootDir = path.resolve(directory);
  const dirPromises = new Map<string, Promise<void>>();
  const ensureDir = (dir: string): Promise<void> => {
    const resolved = path.resolve(dir);
    if (resolved === rootDir) return Promise.resolve();
    let existing = dirPromises.get(resolved);
    if (!existing) {
      existing = fs.mkdir(resolved, { recursive: true, mode: 0o700 }).then(() => undefined);
      dirPromises.set(resolved, existing);
    }
    return existing;
  };
  const pendingWrites = new Set<Promise<void>>();
  let inFlightBytes = 0;
  let hasWriteError = false;
  let firstWriteError: unknown;
  const waiters: Array<() => void> = [];
  const notifyWaiters = () => {
    while (waiters.length) waiters.shift()!();
  };
  const releaseWriteCapacity = (entryBytes: number) => {
    inFlightBytes -= entryBytes;
    notifyWaiters();
  };
  const reserveWriteCapacity = async (entryBytes: number) => {
    while (pendingWrites.size >= EXTRACT_WRITE_CONCURRENCY
      || (inFlightBytes > 0 && inFlightBytes + entryBytes > EXTRACT_BUFFERED_INFLIGHT_MAX_BYTES)) {
      if (hasWriteError) throw firstWriteError;
      signal?.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", aborted);
          resolve();
        };
        const aborted = () => {
          const index = waiters.indexOf(wake);
          if (index >= 0) waiters.splice(index, 1);
          reject(signal!.reason);
        };
        waiters.push(wake);
        signal?.addEventListener("abort", aborted, { once: true });
      });
    }
    if (hasWriteError) throw firstWriteError;
    signal?.throwIfAborted();
    inFlightBytes += entryBytes;
  };
  try {
    for await (const entry of archive) {
      if (hasWriteError) throw firstWriteError;
      signal?.throwIfAborted();
      const file = expected.get(entry.header.name);
      if (!file || entry.header.type !== "file" || entry.header.size !== file.size
        || entry.header.mode !== (file.executable ? 0o555 : 0o444)) throw new Error("Unexpected skill package archive entry");
      expected.delete(entry.header.name);
      // Archive entries are never filesystem paths. Only the validated
      // manifest and the selected version's mapping can name an output.
      const relative = destinations ? destinations.get(file.path) : file.path;
      if (!relative) {
        entry.resume();
        continue;
      }
      const target = path.join(directory, assertSkillSnapshotPath(relative));
      const mode = file.executable ? 0o555 : 0o444;
      if (file.size <= EXTRACT_BUFFERED_ENTRY_MAX_BYTES) {
        await reserveWriteCapacity(file.size);
        let handedOff = false;
        try {
          const buffer = Buffer.alloc(file.size);
          let bytes = 0;
          for await (const chunk of entry) {
            signal?.throwIfAborted();
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (bytes + buf.length > file.size) throw new Error("Skill package stream exceeds its byte bound");
            buf.copy(buffer, bytes);
            bytes += buf.length;
          }
          if (bytes !== file.size || packageSha256(buffer) !== file.sha256) throw new Error("Skill package file checksum mismatch");
          if (hasWriteError) throw firstWriteError;
          signal?.throwIfAborted();
          const writeTask = (async () => {
            await ensureDir(path.dirname(target));
            signal?.throwIfAborted();
            const output = await fs.open(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, mode);
            let stat: BigIntStats | undefined;
            try {
              // Direct publication has no later copy step to restore umask-filtered bits.
              if (mode & umask) await output.chmod(mode);
              if (buffer.length > 0) await output.writeFile(buffer, { signal });
              if (!destinations) stat = await output.stat({ bigint: true });
            } finally {
              await output.close();
            }
            if (stat) recordFileManifestVerification(target, stat, file.sha256);
          })().catch(error => {
            if (!hasWriteError) {
              hasWriteError = true;
              firstWriteError = error;
            }
          }).finally(() => {
            pendingWrites.delete(writeTask);
            releaseWriteCapacity(file.size);
          });
          pendingWrites.add(writeTask);
          handedOff = true;
        } finally {
          if (!handedOff) releaseWriteCapacity(file.size);
        }
      } else {
        await ensureDir(path.dirname(target));
        const digest = boundedHashStream(file.size);
        const output = await fs.open(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, mode);
        let stat: BigIntStats | undefined;
        try {
          if (mode & umask) await output.chmod(mode);
          await pipeline(entry, digest.stream, output.createWriteStream({ autoClose: false }), { signal });
          const actual = digest.result();
          if (actual.bytes !== file.size || actual.sha256 !== file.sha256) throw new Error("Skill package file checksum mismatch");
          if (!destinations) stat = await output.stat({ bigint: true });
        } finally {
          await output.close();
        }
        if (stat) recordFileManifestVerification(target, stat, file.sha256);
      }
    }
    await reading;
    await Promise.all([...pendingWrites]);
    if (hasWriteError) throw firstWriteError;
    if (expected.size) throw new Error("Skill package archive is incomplete");
  } catch (error) {
    archive.destroy(error as Error);
    await reading.catch(() => {});
    await Promise.allSettled([...pendingWrites]);
    throw error;
  }
}

export { verifyFileManifest as verifySkillPackageDirectory, relocateFileManifestVerification as relocateSkillPackageVerification } from "./file-manifest-cache.js";
