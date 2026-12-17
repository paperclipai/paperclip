import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolvePaperclipInstanceRootForAdapter } from "./instance-root.js";

export const REPOSITORY_BUSY_CODE = "workspace_repository_busy";
export const REPOSITORY_NOT_WRITABLE_CODE = "workspace_repository_not_writable";
export const REPOSITORY_LOCK_WAIT_MS = 20_000;
const NOTICE_AFTER_MS = 2_000;
const POLL_MS = 25;
const GIVE_WAY_MS = 5_000;

export class RepositoryBusyError extends Error {
  readonly code = REPOSITORY_BUSY_CODE;
  constructor(readonly waitedMs: number, reason?: string, cause?: unknown) {
    super(reason ? `Paperclip could not read this task's Git repository, because ${reason}.`
      : "Paperclip is still using this task's Git repository for another operation. Nothing was changed.", { cause });
    this.name = "RepositoryBusyError";
  }
}

export class RepositoryNotWritableError extends Error {
  readonly code = REPOSITORY_NOT_WRITABLE_CODE;
  constructor(readonly reason: string, cause: unknown) {
    super(`Paperclip could not prepare this task's Git repository, because ${reason}. Nothing was changed.`, { cause });
    this.name = "RepositoryNotWritableError";
  }
}

export function asRepositoryError(error: unknown): unknown {
  if (error instanceof RepositoryBusyError || error instanceof RepositoryNotWritableError) return error;
  const { code, errcode } = error as { code?: string; errcode?: number };
  const isFull = ["ENOSPC", "EDQUOT"].includes(code ?? "") || errcode !== undefined && (errcode & 0xff) === 13;
  const isRefused = ["EACCES", "EPERM", "EROFS"].includes(code ?? "") || errcode !== undefined && [8, 14, 23].includes(errcode & 0xff);
  return new RepositoryNotWritableError(isFull ? "the disk of the server is full" : isRefused ? "the server has no permission to write there" : "writing to the disk of the server failed", error);
}

export type RepositoryLockOptions = { waitMs?: number; onWait?: (message: string) => void | Promise<void> };

type Shared = { ready: Promise<DatabaseSync>; users: number };
type Hold = { entry: Shared; isOpen: boolean };
type WantedAlone = { users: number; ended: Promise<void>; end: () => void };

const shared = new Map<string, Shared>();
const wantedAlone = new Map<string, WantedAlone>();
const giveWayTo = new Map<string, Set<() => void>>();
const held = new AsyncLocalStorage<ReadonlyMap<string, Hold>>();

function holdHere(commonFolder: string): Hold | null {
  const hold = held.getStore()?.get(commonFolder);
  return hold?.isOpen ? hold : null;
}

export function repositoryStateFolder(name: string): string {
  return path.join(resolvePaperclipInstanceRootForAdapter(), name);
}

async function findLockFile(commonFolder: string): Promise<string> {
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

const WAITING_NOTICE = "[paperclip] Waiting for another operation on this task's Git repository to finish.\n";

async function withWaitingNotice<T>(options: RepositoryLockOptions, work: () => Promise<T>): Promise<T> {
  const timer = setTimeout(() => { void Promise.resolve(options.onWait?.(WAITING_NOTICE)).catch(() => {}); }, NOTICE_AFTER_MS);
  try {
    return await work();
  } finally {
    clearTimeout(timer);
  }
}

const lockFile = (commonFolder: string) => findLockFile(commonFolder).catch((error: unknown) => { throw asRepositoryError(error); });

async function open(file: string, begin: string, deadline: number): Promise<DatabaseSync> {
  const startedAt = Date.now();
  let database: DatabaseSync | null = null;
  try {
    database = new DatabaseSync(file, { allowExtension: false });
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
      await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, Math.max(1, deadline - now))));
    }
  } catch (error) {
    database?.close();
    throw asRepositoryError(error);
  }
}

export async function endsInTime(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work.then(() => true), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, ms)); })]);
  } finally {
    clearTimeout(timer);
  }
}

function join(commonFolder: string, entry: Shared): () => void {
  entry.users += 1;
  let isLeft = false;
  return () => {
    if (isLeft) return;
    isLeft = true;
    entry.users -= 1;
    if (entry.users > 0) return;
    if (shared.get(commonFolder) === entry) shared.delete(commonFolder);
    void entry.ready.then((database) => database.close(), () => {});
  };
}

async function joinShared(commonFolder: string, deadline: number): Promise<{ entry: Shared; leave: () => void }> {
  const startedAt = Date.now();
  const alone = wantedAlone.get(commonFolder);
  if (alone) await endsInTime(alone.ended, Math.min(GIVE_WAY_MS, (deadline - startedAt) / 2));
  for (;;) {
    let entry = shared.get(commonFolder);
    const isOwner = !entry;
    if (!entry) {
      entry = { users: 0, ready: lockFile(commonFolder).then((file) => open(file, "BEGIN; SELECT count(*) FROM sqlite_master;", deadline)) };
      entry.ready.catch(() => {});
      shared.set(commonFolder, entry);
    }
    const current = entry;
    const leave = join(commonFolder, current);
    let failure: unknown = null;
    if (await endsInTime(current.ready, deadline - Date.now()).catch((error: unknown) => {
      failure = error;
      return false;
    })) return { entry: current, leave };
    if (failure && shared.get(commonFolder) === current) shared.delete(commonFolder);
    leave();
    if (!failure) throw new RepositoryBusyError(Date.now() - startedAt);
    if (isOwner || !(failure instanceof RepositoryBusyError) || Date.now() >= deadline) throw failure;
  }
}

export async function withRepositoriesInUse<T>(commonFolders: readonly string[], work: () => Promise<T>, options: RepositoryLockOptions = {}): Promise<T> {
  const folders = [...new Set(commonFolders)].sort();
  const deadline = Date.now() + (options.waitMs ?? REPOSITORY_LOCK_WAIT_MS);
  const holds = new Map<string, Hold>();
  const releases: Array<() => void> = [];
  const add = (folder: string, entry: Shared, leave: () => void) => {
    const hold = { entry, isOpen: true };
    holds.set(folder, hold);
    releases.push(() => {
      hold.isOpen = false;
      leave();
    });
  };
  try {
    for (const folder of folders) {
      const outer = holdHere(folder);
      if (outer) add(folder, outer.entry, join(folder, outer.entry));
    }
    for (const folder of folders) {
      if (holds.has(folder)) continue;
      const { entry, leave } = await withWaitingNotice(options, () => joinShared(folder, deadline));
      add(folder, entry, leave);
    }
    return await held.run(new Map([...held.getStore() ?? [], ...holds]), work);
  } finally {
    for (const release of releases.reverse()) release();
  }
}

export function isRepositoryInUseHere(commonFolder: string): boolean {
  return holdHere(commonFolder) !== null;
}

export function outsideRepositoryUse<T>(work: () => T): T {
  return held.run(new Map(), work);
}

export function whenWantedAlone(commonFolder: string, stop: () => void): () => void {
  const known = giveWayTo.get(commonFolder) ?? new Set();
  giveWayTo.set(commonFolder, known.add(stop));
  if (wantedAlone.has(commonFolder)) stop();
  return () => {
    known.delete(stop);
    if (known.size === 0 && giveWayTo.get(commonFolder) === known) giveWayTo.delete(commonFolder);
  };
}

function askForItself(commonFolder: string): () => void {
  let entry = wantedAlone.get(commonFolder);
  if (!entry) {
    let end = () => {};
    const ended = new Promise<void>((resolve) => { end = resolve; });
    entry = { users: 0, ended, end };
    wantedAlone.set(commonFolder, entry);
  }
  const current = entry;
  current.users += 1;
  for (const stop of giveWayTo.get(commonFolder) ?? []) stop();
  return () => {
    current.users -= 1;
    if (current.users > 0) return;
    wantedAlone.delete(commonFolder);
    current.end();
  };
}

export async function withRepositoryToItself<T>(commonFolder: string, work: () => Promise<T>, options: RepositoryLockOptions = {}): Promise<T> {
  const deadline = Date.now() + (options.waitMs ?? REPOSITORY_LOCK_WAIT_MS);
  const endRequest = askForItself(commonFolder);
  let database: DatabaseSync | null = null;
  try {
    const opened = await withWaitingNotice(options, async () => open(await lockFile(commonFolder), "BEGIN EXCLUSIVE;", deadline));
    database = opened;
    return await work();
  } finally {
    database?.close();
    endRequest();
  }
}
