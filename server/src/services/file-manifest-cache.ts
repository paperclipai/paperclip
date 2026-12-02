import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";

export type FileManifestEntry = { path: string; size: number; sha256: string; executable: boolean; mode?: number };

// Cache only identities/digests, not file contents. ctime prevents an ordinary
// writer from hiding a modification by restoring mtime. Every use still checks
// paths, file types, count and mode; changed files are hashed again.
// One bounded identity key and one stat/digest string per inode. No paths,
// file handles, or buffers are retained. Renames need no cache relocation.
const verifiedFiles = new Map<string, string>();
const MAX_VERIFIED_FILES = 1_200_000;
let activeFileIo = 0;
const waitingFileIo: Array<() => void> = [];
async function withFileIo<T>(action: () => Promise<T>): Promise<T> {
  if (activeFileIo >= 24) await new Promise<void>(resolve => waitingFileIo.push(resolve));
  else activeFileIo++;
  try { return await action(); }
  finally { const next = waitingFileIo.shift(); if (next) next(); else activeFileIo--; }
}
/** Kept for callers publishing an already-verified staging directory. The
 * same inodes remain cached after rename, so there are no keys to move. */
export function relocateFileManifestVerification(_from: string, _to: string, _files: readonly FileManifestEntry[]): void {}

export async function verifyFileManifest(directory: string, files: readonly FileManifestEntry[]): Promise<boolean> {
  return await inspectFileManifest(directory, files) === "verified";
}

/** Like verifyFileManifest, and says why it failed: "missing" when the
 * directory or a listed file is gone, "changed" for any other difference. */
export async function inspectFileManifest(directory: string, files: readonly FileManifestEntry[]): Promise<"verified" | "missing" | "changed"> {
  const expected = new Map(files.map(file => [file.path, file]));
  let seen = 0;
  async function walk(relative: string): Promise<boolean> {
    const root = path.join(directory, relative);
    const rootStat = await fs.lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
    const entries = await fs.readdir(root, { withFileTypes: true });
    for (let offset = 0; offset < entries.length; offset += 24) {
      const outcomes = await Promise.all(entries.slice(offset, offset + 24).map(async entry => {
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) return walk(name);
        const file = expected.get(name);
        if (!file || !entry.isFile()) return false;
        seen++;
        return withFileIo(async () => {
          const target = path.join(directory, name);
          const stat = await fs.lstat(target, { bigint: true });
          if (!stat.isFile() || stat.size !== BigInt(file.size) || Boolean(stat.mode & 0o111n) !== file.executable
            || (file.mode !== undefined && Number(stat.mode & 0o555n) !== file.mode)) return false;
          const identity = `${stat.dev}:${stat.ino}`;
          const signature = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}:${file.sha256}`;
          if (verifiedFiles.get(identity) === signature) {
            verifiedFiles.delete(identity);
            verifiedFiles.set(identity, signature);
            return true;
          }
          const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const before = await handle.stat({ bigint: true });
            if (!before.isFile() || before.dev !== stat.dev || before.ino !== stat.ino
              || before.size !== stat.size || before.mode !== stat.mode
              || before.ctimeNs !== stat.ctimeNs || before.mtimeNs !== stat.mtimeNs) return false;
            const hash = createHash("sha256");
            for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
            if (hash.digest("hex") !== file.sha256) return false;
            const after = await handle.stat({ bigint: true });
            if (after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs) return false;
            verifiedFiles.delete(identity);
            if (verifiedFiles.size >= MAX_VERIFIED_FILES) verifiedFiles.delete(verifiedFiles.keys().next().value!);
            verifiedFiles.set(identity, signature);
            return true;
          } finally { await handle.close(); }
        });
      }));
      if (outcomes.some(result => !result)) return false;
    }
    return true;
  }
  try {
    if (!await walk("")) return "changed";
    return seen === expected.size ? "verified" : "missing";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (["ENOENT", "ENOTDIR"].includes(code)) return "missing";
    if (code === "ELOOP") return "changed";
    throw error;
  }
}
