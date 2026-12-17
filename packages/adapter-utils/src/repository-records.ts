import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";

export const RECORD_LIMITS = { entries: 100_000, depth: 40, fileBytes: 32 * 1024 * 1024, totalBytes: 64 * 1024 * 1024 };
export const MAX_POINTER_BYTES = 8 * 1024;
const OBJECT_NAME = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const HEADS = ["HEAD", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD"];

export const lstat = (file: string) => fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
  throw error;
});

export async function* listSome(folder: string, limit: number): AsyncGenerator<string> {
  const entries = await fs.opendir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  let count = 0;
  for await (const entry of entries ?? []) {
    if ((count += 1) > limit) return;
    yield entry.name;
  }
}

export async function readLimitedBytes(file: string, limit: number): Promise<Buffer | null> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (["ENOENT", "ENOTDIR", "ELOOP", "EMLINK"].includes(error.code ?? "")) return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > limit) return null;
    const buffer = Buffer.alloc(stats.size);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

export const readLimited = async (file: string, limit: number) => (await readLimitedBytes(file, limit))?.toString("utf8") ?? null;

export const objectFolders = (objects: string) => Array.from({ length: 256 }, (_, index) => path.join(objects, index.toString(16).padStart(2, "0")));

export function isObjectName(value: string): boolean {
  return OBJECT_NAME.test(value);
}

export class RepositoryRecords {
  isWhole = true;
  private entries = 0;
  private bytes = 0;

  constructor(private readonly commonFolder: string) {}

  async read(file: string): Promise<string | null> {
    const stats = await lstat(file);
    if (!stats) return null;
    const text = stats.isFile() && this.bytes + stats.size <= RECORD_LIMITS.totalBytes ? await readLimited(file, RECORD_LIMITS.fileBytes) : null;
    if (text === null) this.isWhole = false;
    else this.bytes += text.length;
    return text;
  }

  async list(root: string, start: string): Promise<string[]> {
    const found: string[] = [];
    const folders = [{ name: start, depth: 0 }];
    for (const { name: folder, depth } of folders) {
      const stats = await lstat(path.join(root, folder));
      if (!stats) continue;
      if (!stats.isDirectory() || depth > RECORD_LIMITS.depth) {
        this.isWhole = false;
        continue;
      }
      for await (const entry of await fs.opendir(path.join(root, folder))) {
        if ((this.entries += 1) > RECORD_LIMITS.entries) {
          this.isWhole = false;
          return found;
        }
        const name = `${folder}/${entry.name}`;
        if (entry.isDirectory()) folders.push({ name, depth: depth + 1 });
        else if (entry.isFile()) found.push(name);
        else this.isWhole = false;
      }
    }
    return found;
  }

  async hasUsualSize(maxShallowBytes = 8 * 1024 * 1024): Promise<boolean> {
    const isFileWithin = async (name: string, limit: number) => {
      const stats = await lstat(path.join(this.commonFolder, name));
      return !stats || stats.isFile() && stats.size <= limit;
    };
    if (!await isFileWithin("shallow", maxShallowBytes) || !await isFileWithin("packed-refs", RECORD_LIMITS.fileBytes)) return false;
    await this.list(this.commonFolder, "refs");
    return this.entries <= RECORD_LIMITS.entries;
  }

  async gitFolders(): Promise<string[]> {
    const root = path.join(this.commonFolder, "worktrees");
    const found = [this.commonFolder];
    if (!(await lstat(root))?.isDirectory()) return found;
    for await (const entry of await fs.opendir(root)) {
      if ((this.entries += 1) > RECORD_LIMITS.entries) {
        this.isWhole = false;
        break;
      }
      if (entry.isDirectory()) found.push(path.join(root, entry.name));
    }
    return found;
  }

  async refs(): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    for (const line of (await this.read(path.join(this.commonFolder, "packed-refs")) ?? "").split("\n")) {
      const match = /^([0-9a-f]{40,64}) (refs\/.+)$/.exec(line);
      if (match) found.set(match[2]!, match[1]!);
    }
    for (const name of await this.list(this.commonFolder, "refs")) {
      const value = (await readLimited(path.join(this.commonFolder, name), MAX_POINTER_BYTES))?.trim();
      if (value && isObjectName(value)) found.set(name, value);
      else if (!value?.startsWith("ref: ") && !name.endsWith(".lock")) this.isWhole = false;
    }
    return found;
  }

  async links(): Promise<string[]> {
    const found: string[] = [];
    for (const name of await this.list(this.commonFolder, "refs")) {
      const value = await readLimited(path.join(this.commonFolder, name), MAX_POINTER_BYTES);
      if (value?.startsWith("ref: ") && !name.startsWith("refs/remotes/")) found.push(name);
    }
    return found;
  }

  async heads(names: readonly string[] = HEADS): Promise<Set<string>> {
    const found = new Set<string>();
    for (const folder of await this.gitFolders()) {
      for (const name of names) {
        for (const line of (await readLimited(path.join(folder, name), MAX_POINTER_BYTES))?.split("\n") ?? []) if (isObjectName(line.trim())) found.add(line.trim());
      }
    }
    return found;
  }

  async history(): Promise<Set<string>> {
    const found = await this.heads(["ORIG_HEAD"]);
    for (const folder of await this.gitFolders()) {
      for (const name of await this.list(folder, "logs")) {
        for (const line of (await this.read(path.join(folder, name)) ?? "").split("\n")) {
          for (const value of line.split(" ", 2)) if (isObjectName(value) && !/^0+$/.test(value)) found.add(value);
        }
      }
    }
    return found;
  }

  async stamp(extra: readonly string[] = [], withBorrowing = true): Promise<string> {
    const hash = createHash("sha256");
    const add = async (file: string, hasContent: boolean) => {
      const stats = await fs.lstat(file, { bigint: true }).catch(() => null);
      hash.update(`${path.relative(this.commonFolder, file)}\0${stats ? hasContent ? [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(":") : [stats.dev, stats.ino].join(":") : "none"}\0`);
    };
    await add(this.commonFolder, false);
    for (const name of ["packed-refs", "config", "shallow", ...withBorrowing ? ["objects/info/alternates"] : []]) await add(path.join(this.commonFolder, name), true);
    for (const name of [...await this.list(this.commonFolder, "refs"), ...await this.list(this.commonFolder, "reftable")].sort()) await add(path.join(this.commonFolder, name), true);
    for (const folder of (await this.gitFolders()).sort()) {
      for (const name of [...HEADS, "ORIG_HEAD", "index", "config.worktree", ...(await this.list(folder, "logs")).sort()]) await add(path.join(folder, name), true);
    }
    for (const file of extra) await add(file, true);
    return hash.digest("hex");
  }
}

export const stampRepository = (commonFolder: string, extra: readonly string[] = []) => new RepositoryRecords(commonFolder).stamp(extra);
