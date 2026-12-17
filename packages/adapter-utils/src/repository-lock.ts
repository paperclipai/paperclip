import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolvePaperclipInstanceRootForAdapter } from "./server-utils.js";

export const REPOSITORY_BUSY_CODE = "workspace_repository_busy";
export const REPOSITORY_LOCK_WAIT_MS = 20_000;
const NOTICE_AFTER_MS = 2_000;
const POLL_MS = 25;

export class RepositoryBusyError extends Error {
  readonly code = REPOSITORY_BUSY_CODE;
  constructor(readonly waitedMs: number) {
    super("Paperclip is still using this task's Git repository for another operation. Nothing was changed.");
    this.name = "RepositoryBusyError";
  }
}

export type RepositoryLockOptions = { waitMs?: number; onWait?: (message: string) => void | Promise<void> };

type Shared = { ready: Promise<DatabaseSync>; users: number };

const shared = new Map<string, Shared>();
const held = new AsyncLocalStorage<ReadonlySet<string>>();

export function repositoryStateFolder(name: string): string {
  return path.join(resolvePaperclipInstanceRootForAdapter(), name);
}

async function lockFile(commonFolder: string): Promise<string> {
  const folder = repositoryStateFolder(path.join("locks", "repositories"));
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const stats = await fs.lstat(folder);
  if (!stats.isDirectory()) throw new Error("The folder for repository locks is not a plain folder.");
  const file = path.join(folder, `${createHash("sha256").update(commonFolder).digest("hex")}.sqlite`);
  const existing = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error("A repository lock is not a plain file.");
  return file;
}

async function open(file: string, begin: string, deadline: number, options: RepositoryLockOptions): Promise<DatabaseSync> {
  const database = new DatabaseSync(file, { allowExtension: false });
  const startedAt = Date.now();
  let isAnnounced = false;
  try {
    await fs.chmod(file, 0o600);
    database.exec("PRAGMA busy_timeout=0;");
    for (;;) {
      try {
        database.exec(begin);
        return database;
      } catch (error) {
        const code = (error as { errcode?: number }).errcode;
        if (typeof code !== "number" || (code & 0xff) !== 5) throw error;
        if (database.isTransaction) database.exec("ROLLBACK;");
      }
      const now = Date.now();
      if (now >= deadline) throw new RepositoryBusyError(now - startedAt);
      if (!isAnnounced && now - startedAt >= NOTICE_AFTER_MS) {
        isAnnounced = true;
        await options.onWait?.("[paperclip] Waiting for another operation on this task's Git repository to finish.\n");
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, Math.max(1, deadline - now))));
    }
  } catch (error) {
    database.close();
    throw error;
  }
}

async function joinShared(commonFolder: string, deadline: number, options: RepositoryLockOptions): Promise<() => void> {
  for (;;) {
    let entry = shared.get(commonFolder);
    const isOwner = !entry;
    if (!entry) {
      entry = { users: 0, ready: lockFile(commonFolder).then((file) => open(file, "BEGIN; SELECT count(*) FROM sqlite_master;", deadline, options)) };
      shared.set(commonFolder, entry);
    }
    const current = entry;
    current.users += 1;
    const leave = () => {
      current.users -= 1;
      if (current.users > 0) return;
      if (shared.get(commonFolder) === current) shared.delete(commonFolder);
      void current.ready.then((database) => database.close(), () => undefined);
    };
    try {
      await current.ready;
      let isReleased = false;
      return () => {
        if (isReleased) return;
        isReleased = true;
        leave();
      };
    } catch (error) {
      if (shared.get(commonFolder) === current) shared.delete(commonFolder);
      leave();
      if (isOwner || !(error instanceof RepositoryBusyError) || Date.now() >= deadline) throw error;
    }
  }
}

export async function withRepositoriesInUse<T>(commonFolders: readonly string[], work: () => Promise<T>, options: RepositoryLockOptions = {}): Promise<T> {
  const already = held.getStore();
  const wanted = [...new Set(commonFolders)].filter((folder) => !already?.has(folder)).sort();
  if (wanted.length === 0) return await work();
  const deadline = Date.now() + (options.waitMs ?? REPOSITORY_LOCK_WAIT_MS);
  const releases: Array<() => void> = [];
  try {
    for (const folder of wanted) releases.push(await joinShared(folder, deadline, options));
    return await held.run(new Set([...already ?? [], ...wanted]), work);
  } finally {
    for (const release of releases.reverse()) release();
  }
}

export function isRepositoryInUseHere(commonFolder: string): boolean {
  return held.getStore()?.has(commonFolder) === true;
}

export async function withRepositoryToItself<T>(commonFolder: string, work: () => Promise<T>, options: RepositoryLockOptions = {}): Promise<T> {
  const deadline = Date.now() + (options.waitMs ?? REPOSITORY_LOCK_WAIT_MS);
  const database = await open(await lockFile(commonFolder), "BEGIN EXCLUSIVE;", deadline, options);
  try {
    return await work();
  } finally {
    database.close();
  }
}
