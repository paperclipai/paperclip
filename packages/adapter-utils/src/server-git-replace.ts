import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { hostProcessesRestricted } from "./host-process-policy.js";
import { RepositoryBusyError, asRepositoryError, repositoryStateFolder, withRepositoryToItself } from "./repository-lock.js";
import { MAX_POINTER_BYTES, RepositoryRecords, listSome, lstat, objectFolders, readLimited } from "./repository-records.js";
import { formatRepositorySettings, isRepositorySettingsFileDamaged, readRepositorySettingsFile, type RepositorySetting } from "./repository-settings.js";
import {
  RepositoryUnreadableError, cleanServerRepositories, findServerRepository, findStores, findUnusableSubmodules, isKeptSetting, isOwn, isOwnWorkingFolder, say, withServerGit,
  type ServerRepository,
} from "./server-git.js";

export const REPLACED_REPOSITORY_DAYS = 30;
const MIN_ENTRY_BYTES = 4096;
export const REPLACEMENT_LIMITS = { copiedBytes: 2 * 1024 ** 3, files: 2_000_000, keptBytes: 20 * 1024 ** 3, kept: 1_000, timeMs: 10 * 60_000 };
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_HISTORY_BYTES = 32 * 1024 * 1024;
const UNUSED_COPY_MS = 60 * 60 * 1000;
const REPLACEABLE = new Set(["settings", "format", "folder", "objects", "links"]);
const NOT_COPIED = /^(config|commondir|objects\/info)$|^(worktrees\/[^/]+\/)?config\.worktree$|\.lock$/;
const HELD_OBJECT = /^(modules\/(?!.*\/(refs|logs)\/).+\/)?objects\/([0-9a-f]{2}|pack)\/[^/]+$/;
const KEPT_EXTENSIONS = new Set(["extensions.objectformat", "extensions.partialclone", "extensions.preciousobjects", "extensions.worktreeconfig"]);

export type ServerRepositorySource = {
  cwd: string;
  repoUrl: string | null;
  isSameAddress: (left: string, right: string) => boolean;
  create: (folder: string, signal: AbortSignal) => Promise<void>;
  own?: OwnRepository | null;
};
export type OwnRepository = { folder: string; branchName: string | null; addSaved?: (folder: string, signal: AbortSignal) => Promise<string | null> };
type Work = { source: ServerRepositorySource; own: OwnRepository | null; hasLostHead: boolean; signal: AbortSignal; copied: { bytes: number; files: number }; leftOut: string[]; hasLostHistory: boolean; hasLostBranches: boolean; isFromRequested: boolean; isFromOther: boolean; workingFolders: Array<[file: string, setting: RepositorySetting]> };

export class SaveUnusableError extends Error {
  constructor(readonly outcome: Error) {
    super("the last save of this task is damaged");
  }
}

class CannotReplaceError extends Error {}

function git(work: Pick<Work, "signal">, folder: string, args: readonly string[], input?: string): Promise<string> {
  return withServerGit({ args: ["-C", folder, ...args] }, (prepared, env) => new Promise((resolve, reject) => {
    const child = execFile("git", prepared, { env, signal: work.signal, killSignal: "SIGKILL", maxBuffer: 256 * 1024 * 1024 }, (error, stdout) => {
      if (!error) resolve(stdout.trim());
      else reject(typeof error.code === "number" ? error : new RepositoryBusyError(0));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  }));
}

const ask = (work: Pick<Work, "signal">, folder: string, args: readonly string[], input?: string) => git(work, folder, args, input).catch((error: { code?: unknown }) => {
  if (typeof error.code !== "number") throw error;
  return null;
});

const withoutUser = (address: string) => address.replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^/@]*@/i, "$1");

async function identify(file: string): Promise<string | null> {
  const stats = await lstat(file);
  return stats ? `${stats.dev}:${stats.ino}` : null;
}

async function copyFolder(from: string, to: string, work: Work, start = ""): Promise<void> {
  const folders = [start];
  const root = await fs.realpath(from);
  const followed = new Set([root]);
  for (const folder of folders) {
    await fs.mkdir(path.join(to, folder), { recursive: true });
    for await (const entry of await fs.opendir(path.join(from, folder), { bufferSize: 1024 })) {
      const name = folder ? `${folder}/${entry.name}` : entry.name;
      if (NOT_COPIED.test(name)) continue;
      work.signal.throwIfAborted();
      if ((work.copied.files += 1) > REPLACEMENT_LIMITS.files) throw new CannotReplaceError("it has too many files");
      const [link, target] = [path.join(from, name), path.join(to, name)];
      const source = entry.isSymbolicLink() ? await fs.realpath(link).catch(() => null) : link;
      const stats = source && (source === link || source.startsWith(`${root}${path.sep}`)) ? await lstat(source) : null;
      const isKnown = source !== link && stats?.isDirectory() && (followed.size === followed.add(source!).size);
      if (!source || !stats || isKnown) work.leftOut.push(name);
      else if (stats.isDirectory()) folders.push(name);
      else if (!stats.isFile()) work.leftOut.push(name);
      else if (!HELD_OBJECT.test(name) || !await fs.link(source, target).then(() => true, (error: NodeJS.ErrnoException) => error.code === "EEXIST")) {
        if ((work.copied.bytes += stats.size) > REPLACEMENT_LIMITS.copiedBytes) throw new CannotReplaceError("it is too large to copy");
        await fs.copyFile(source, target);
      }
    }
  }
}

async function usesSha256(objects: string): Promise<boolean> {
  for (const folder of objectFolders(objects)) for await (const name of listSome(folder, 1)) return name.length === 62;
  for await (const name of listSome(path.join(objects, "pack"), 1)) return /-[0-9a-f]{64}\./.test(name);
  return false;
}

async function readCloneAddress(next: string, work: Work): Promise<string | null> {
  const address = (text: string | null) => /(?:^|\t)clone: from (.+)$/m.exec(text ?? "")?.[1] ?? null;
  for (const name of ["HEAD", "refs/remotes/origin/HEAD"]) {
    const found = address(await readLimited(path.join(next, "logs", name), MAX_HISTORY_BYTES)) ?? address(await ask(work, next, ["reflog", "show", "--format=%gs", name]));
    if (found) return found;
  }
  return null;
}

async function writeSettings(repository: ServerRepository, old: string, next: string, work: Work): Promise<void> {
  const { repoUrl } = work.source;
  const read = async (file: string) => {
    const settings = await readRepositorySettingsFile(file);
    if (!settings && await lstat(file) && !await isRepositorySettingsFileDamaged(file)) throw new RepositoryBusyError(0);
    return settings;
  };
  const keepWorkingFolder = async (settings: readonly RepositorySetting[], name: string, file: string) => {
    const setting = settings.findLast(({ key }) => key === "core.worktree");
    if (!setting) return false;
    if (!await isOwnWorkingFolder({ ...repository, gitFolder: path.join(repository.commonFolder, name) }, setting.value)) throw new CannotReplaceError("its settings name a working folder that is not its own");
    work.workingFolders.push([file, setting]);
    return true;
  };
  const found = await read(path.join(old, "config"));
  await keepWorkingFolder(found ?? [], "", "config");
  const kept = (settings: readonly RepositorySetting[]) => settings.filter((setting) => isKeptSetting(setting) && !/^(core\.(repositoryformatversion|worktree)|include.*)$/.test(setting.key)
    && (!setting.key.startsWith("extensions.") || KEPT_EXTENSIONS.has(setting.key)));
  const settings = found ? kept(found) : [
    { key: "core.bare", value: "false" }, { key: "core.logallrefupdates", value: "true" },
    ...await usesSha256(path.join(next, "objects")) ? [{ key: "extensions.objectformat", value: "sha256" }] : [],
  ];
  const form = found ? found.findLast(({ key }) => key === "extensions.refstorage")?.value ?? "files" : await lstat(path.join(next, "reftable/tables.list")) ? "reftable" : "files";
  if (form !== "files" && form !== "reftable") throw new CannotReplaceError("its branches are in a form that Paperclip's Git does not know");
  if (form === "reftable") settings.push({ key: "extensions.refstorage", value: form });
  const write = async () => {
    const version = settings.some(({ key }) => key.startsWith("extensions.")) ? "1" : "0";
    await fs.writeFile(path.join(next, "config"), formatRepositorySettings([{ key: "core.repositoryformatversion", value: version }, ...settings]));
  };
  await write();
  if (repoUrl) {
    const isRequested = (address: string | null | undefined) => Boolean(address) && work.source.isSameAddress(withoutUser(address!), withoutUser(repoUrl));
    const recorded = found?.findLast(({ key }) => key === "remote.origin.url")?.value;
    const cloned = isRequested(recorded) ? null : await readCloneAddress(next, work);
    const isUnnamed = !recorded && !cloned;
    work.isFromRequested = isRequested(recorded) || isRequested(cloned) || isUnnamed;
    work.isFromOther = !work.isFromRequested;
    if (!found) {
      if (!cloned) throw new CannotReplaceError("the address of its remote repository is not known");
      settings.push({ key: "remote.origin.url", value: work.isFromRequested ? repoUrl : cloned }, { key: "remote.origin.fetch", value: "+refs/heads/*:refs/remotes/origin/*" });
    }
  }
  for (const folder of await new RepositoryRecords(next).gitFolders()) {
    const name = path.relative(next, folder);
    const file = path.join(old, name, "config.worktree");
    const all = await read(file) ?? [];
    const hasWorkingFolder = await keepWorkingFolder(all, name, path.join(name, "config.worktree"));
    const own = kept(all);
    const isSparseKnown = found && (!await lstat(file) || own.length > 0);
    if (!isSparseKnown && /^S /m.test(await ask(work, folder, ["ls-files", "-t"]) ?? "")) own.push({ key: "core.sparsecheckout", value: "true" });
    if (own.length === 0 && !hasWorkingFolder) continue;
    await fs.writeFile(path.join(folder, "config.worktree"), formatRepositorySettings(own));
    if (!settings.some(({ key }) => key === "extensions.worktreeconfig")) settings.push({ key: "extensions.worktreeconfig", value: "true" });
  }
  if (!found) {
    const names = new Set((await ask(work, next, ["for-each-ref", "--format=%(refname)"]) ?? "").split("\n"));
    if (!repoUrl && [...names].some((name) => name.startsWith("refs/remotes/"))) throw new CannotReplaceError("the address of its remote repository is not known");
    for (const name of names) {
      const branch = name.slice("refs/heads/".length);
      if (name.startsWith("refs/heads/") && names.has(`refs/remotes/origin/${branch}`)) settings.push({ key: `branch.${branch}.remote`, value: "origin" }, { key: `branch.${branch}.merge`, value: name });
    }
  }
  await write();
}

const readsCommit = async (folder: string, name: string, work: Work) => await ask(work, folder, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]);

async function startBranch(folder: string, branch: string, starts: ReadonlyArray<string | null>, work: Work): Promise<void> {
  for (const start of starts) {
    const commit = start && await readsCommit(folder, start, work);
    if (!commit) continue;
    await git(work, folder, ["update-ref", `refs/heads/${branch}`, commit]);
    return;
  }
}

async function pointHead(folder: string, saved: string | null, work: Work, isCopy: boolean): Promise<void> {
  const named = await ask(work, folder, ["symbolic-ref", "--short", "HEAD"]);
  const usual = work.hasLostHead ? (await ask(work, folder, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]))?.replace(/^origin\//, "") : null;
  const branch = work.own?.branchName ?? (usual || named || "main");
  const isKept = isCopy && await readsCommit(folder, `refs/heads/${branch}`, work);
  if (!isKept) await startBranch(folder, branch, [saved, `refs/remotes/origin/${branch}`, "refs/remotes/origin/HEAD", "HEAD"], work);
  await git(work, folder, ["symbolic-ref", "HEAD", `refs/heads/${branch}`]);
}

const readsHead = async (folder: string, work: Work) => await lstat(path.join(folder, "HEAD")) !== null && await ask(work, folder, ["rev-parse", "--verify", "--quiet", "HEAD"]) !== null;

async function everyHeadReads(next: string, work: Work): Promise<boolean> {
  for (const folder of await new RepositoryRecords(next).gitFolders()) if (!await readsHead(folder, work)) return false;
  return true;
}

async function restoreBranches(old: string, next: string, work: Work): Promise<void> {
  const logs = path.join(next, "logs");
  if (!work.hasLostBranches || !await lstat(path.join(logs, "refs/heads"))) return;
  const isAnyLost = work.leftOut.includes("packed-refs") || !await lstat(path.join(old, "refs/heads"));
  const known = new Set((await ask(work, next, ["for-each-ref", "--format=%(refname)", "refs/heads"]) ?? "").split("\n"));
  const last = new Map<string, string>();
  for (const entry of await fs.readdir(path.join(logs, "refs/heads"), { recursive: true, withFileTypes: true })) {
    work.signal.throwIfAborted();
    const file = path.join(entry.parentPath, entry.name);
    const name = path.relative(logs, file).split(path.sep).join("/");
    const isLost = work.leftOut.some((left) => `${name}/`.startsWith(`${left}/`)) || isAnyLost && !known.has(name);
    if (!entry.isFile() || !isLost) continue;
    const history = await readLimited(file, MAX_HISTORY_BYTES);
    const commit = /^[0-9a-f]+ ([0-9a-f]{40,64}) /.exec((history ?? "").trimEnd().split("\n").at(-1)!)?.[1];
    if (commit) last.set(name, commit);
  }
  if (last.size === 0) return;
  const found = await git(work, next, ["cat-file", "--batch-check"], `${[...new Set(last.values())].join("\n")}\n`);
  const commits = new Set(found.split("\n").map((line) => line.split(" ")).filter(([, kind]) => kind === "commit").map(([commit]) => commit));
  const updates = [...last].filter(([, commit]) => commits.has(commit)).map(([name, commit]) => `update ${name} ${commit}\n`);
  if (updates.length > 0) await git(work, next, ["update-ref", "--stdin"], updates.join(""));
}

async function takeRemoteBranches(clone: string, next: string, work: Work): Promise<void> {
  const list = async (folder: string) => (await git(work, folder, ["for-each-ref", "--format=%(refname) %(objectname) %(symref)", "refs/remotes/origin"])).split("\n").filter(Boolean).map((line) => line.split(" "));
  const known = new Set((await list(next)).map(([name]) => name!));
  const parentsOf = (name: string) => name.split("/").map((_part, index, parts) => parts.slice(0, index).join("/"));
  const parents = new Set([...known].flatMap(parentsOf));
  const found = (await list(clone)).filter(([name]) => !known.has(name!) && !parents.has(name!) && !parentsOf(name!).some((parent) => known.has(parent)));
  const [links, branches] = [found.filter(([, , target]) => target), found.filter(([, , target]) => !target)];
  if (branches.length > 0) await git(work, next, ["update-ref", "--stdin"], branches.map(([name, commit]) => `create ${name} ${commit}\n`).join(""));
  for (const [name, , target] of links) await git(work, next, ["symbolic-ref", name!, target!]);
}

async function hasNoObjects(next: string, work: Work): Promise<boolean> {
  const counts = await git(work, next, ["count-objects", "-v"]);
  return /^count: 0$/m.test(counts) && /^in-pack: 0$/m.test(counts) && !/^alternate: /m.test(counts);
}

async function isComplete(next: string, work: Work, history: readonly string[] = []): Promise<boolean> {
  return await ask(work, next, ["fsck", "--connectivity-only", "--no-dangling", "--no-progress", ...history]) !== null;
}

async function makeCopy(repository: ServerRepository, old: string, folder: string, work: Work): Promise<void> {
  const next = path.join(folder, "new", ".git");
  await copyFolder(old, next, work);
  for (const name of ["objects", "refs"]) await fs.mkdir(path.join(next, name), { recursive: true });
  work.hasLostHead = !await lstat(path.join(next, "HEAD"));
  work.hasLostBranches = work.hasLostHead || !await lstat(path.join(old, "refs/heads"))
    || work.leftOut.some((name) => /^((worktrees\/[^/]+\/)?(HEAD|packed-refs|refs|reftable)(\/|$)|worktrees(\/[^/]+)?$)/.test(name));
  if (work.hasLostHead) await fs.writeFile(path.join(next, "HEAD"), `ref: refs/heads/${work.own?.branchName ?? "main"}\n`);
  const { stores, outside } = await findStores(repository);
  const borrowsFromOutside = outside.length > 0;
  if (stores.length > 1) {
    await fs.mkdir(path.join(next, "objects/info"), { recursive: true });
    await fs.writeFile(path.join(next, "objects/info/alternates"), `${stores.slice(1).join("\n")}\n`);
  }
  for (const worktree of (await new RepositoryRecords(next).gitFolders()).slice(1)) {
    const place = (await readLimited(path.join(worktree, "gitdir"), MAX_POINTER_BYTES))?.trim();
    if (place && !path.isAbsolute(place)) await fs.writeFile(path.join(worktree, "gitdir"), `${path.resolve(old, path.relative(next, worktree), place)}\n`);
  }
  await writeSettings(repository, old, next, work);
  await restoreBranches(old, next, work);
  const isWhole = await isComplete(next, work);
  work.hasLostHistory = !isWhole && !borrowsFromOutside && await isComplete(next, work, ["--no-reflogs"]);
  const ownBranch = work.own?.branchName;
  const isOwnBranchLost = async () => Boolean(work.hasLostBranches && ownBranch && !await readsCommit(next, `refs/heads/${ownBranch}`, work));
  if ((isWhole || work.hasLostHistory) && !await isOwnBranchLost() && (!work.hasLostBranches || await everyHeadReads(next, work))) return;
  let saved: string | null = null;
  let damage: SaveUnusableError | null = null;
  if (work.source.repoUrl) {
    if (!work.isFromRequested) throw new CannotReplaceError("some of its files or commits are missing, and it does not come from the remote repository of this project");
    const clone = path.join(folder, "clone");
    await work.source.create(clone, work.signal);
    saved = await work.own?.addSaved?.(clone, work.signal).catch((error: unknown) => {
      if (!(error instanceof SaveUnusableError)) throw error;
      damage = error;
      return null;
    }) ?? null;
    await copyFolder(path.join(clone, ".git"), next, work, "objects");
    await takeRemoteBranches(clone, next, work);
    await restoreBranches(old, next, work);
  }
  if (!await isComplete(next, work)) {
    if (!await isComplete(next, work, ["--no-reflogs"])) throw damage ?? new CannotReplaceError("some of its files or commits are missing");
    work.hasLostHistory = true;
  }
  if (!work.hasLostBranches) return;
  if (!await readsHead(next, work)) {
    if (damage) throw damage;
    await pointHead(next, saved, work, true);
  } else if (await isOwnBranchLost()) {
    if (damage) throw damage;
    await startBranch(next, ownBranch!, [saved, `refs/remotes/origin/${ownBranch}`, "HEAD"], work);
  }
  if (!await everyHeadReads(next, work) && !await hasNoObjects(next, work)) throw new CannotReplaceError("its branches cannot be read, and no other place has a commit for this task");
  if (!await isComplete(next, work, ["--no-reflogs"])) throw new CannotReplaceError("some of its files or commits are missing");
}

async function listKept(): Promise<string[]> {
  const root = repositoryStateFolder("replaced-repositories");
  const found: string[] = [];
  for await (const company of listSome(root, 100_000)) for await (const name of listSome(path.join(root, company), 100_000)) found.push(path.join(root, company, name));
  return found;
}

async function reserveRoom(folder: string, size: number): Promise<void> {
  await withRepositoryToItself(repositoryStateFolder("replaced-repositories"), async () => {
    await assertRoom(size);
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(folder, "size"), String(size));
  }, { onWait: say });
}

async function assertRoom(size: number): Promise<void> {
  let bytes = size;
  const kept = await listKept();
  for (const folder of kept) bytes += Number(await readLimited(path.join(folder, "size"), MAX_POINTER_BYTES) ?? 0);
  if (bytes > REPLACEMENT_LIMITS.keptBytes || kept.length >= REPLACEMENT_LIMITS.kept) throw new CannotReplaceError("the server already keeps too many old repositories");
}

async function sizeOf(root: string, signal: AbortSignal): Promise<number> {
  if (!(await lstat(root))?.isDirectory()) return 0;
  let [bytes, files] = [0, 0];
  const folders = [root];
  for (const folder of folders) for await (const entry of await fs.opendir(folder, { bufferSize: 1024 })) {
    signal.throwIfAborted();
    if ((files += 1) > REPLACEMENT_LIMITS.files) throw new CannotReplaceError("it has too many files");
    if (entry.isDirectory()) folders.push(path.join(folder, entry.name));
    bytes += Math.max(entry.isFile() ? (await fs.lstat(path.join(folder, entry.name))).size : 0, MIN_ENTRY_BYTES);
  }
  return bytes;
}

async function isOnlyForTask({ own }: ServerRepositorySource, top: string): Promise<boolean> {
  if (!own || await fs.realpath(own.folder).catch(() => null) !== top) return false;
  for await (const _worktree of listSome(path.join(top, ".git", "worktrees"), 1)) return false;
  return true;
}

async function replaceRepository(error: RepositoryUnreadableError, source: ServerRepositorySource): Promise<void> {
  const { repository, problem } = error;
  const { top, company } = repository;
  if (!REPLACEABLE.has(problem) || !top || !company || !await isOwn(top, company)) throw error;
  const target = path.join(top, ".git");
  const isFolder = (await lstat(target))?.isDirectory() ?? false;
  if (!isFolder && await isOwn(repository.gitFolder, company) && await isOwn(repository.commonFolder, company)) {
    const main = await findServerRepository(path.dirname(repository.commonFolder), company);
    if (path.basename(repository.commonFolder) !== ".git" || main?.gitFolder !== repository.commonFolder) throw error;
    await replaceRepository(new RepositoryUnreadableError(main, problem), source);
    return;
  }
  const own = await isOnlyForTask(source, top) ? source.own! : null;
  const before = await identify(target);
  await withRepositoryToItself(target, async () => {
    if (await identify(target) !== before) return;
    const work: Work = { source, own, hasLostHead: false, signal: AbortSignal.timeout(REPLACEMENT_LIMITS.timeMs), copied: { bytes: 0, files: 0 }, leftOut: [], hasLostHistory: false, hasLostBranches: false, isFromRequested: false, isFromOther: false, workingFolders: [] };
    const folder = path.join(repositoryStateFolder("replaced-repositories"), company, `${Date.now()}-${createHash("sha256").update(target).digest("hex").slice(0, 16)}`);
    const next = path.join(folder, "new", ".git");
    try {
      await reserveRoom(folder, await sizeOf(target, work.signal));
      if (isFolder) await makeCopy(repository, target, folder, work);
      else {
        await source.create(path.dirname(next), work.signal);
        await pointHead(next, await own?.addSaved?.(path.dirname(next), work.signal) ?? null, work, false);
        await ask(work, path.dirname(next), ["read-tree", "HEAD"]);
      }
      for (const [file, setting] of work.workingFolders) await fs.appendFile(path.join(next, file), formatRepositorySettings([setting]));
      work.signal.throwIfAborted();
      await fs.writeFile(path.join(folder, "target"), target);
      await fs.rename(target, path.join(folder, "old"));
      await fs.rename(next, target);
      await fs.rm(path.join(folder, "target"));
      await fs.rm(path.join(folder, "clone"), { recursive: true, force: true });
    } catch (cause) {
      if (!await lstat(path.join(folder, "old"))) await fs.rm(folder, { recursive: true, force: true });
      if (cause instanceof CannotReplaceError || cause instanceof SaveUnusableError) {
        await say(`[paperclip] ${error.message} Paperclip did not change it, because ${cause.message}.\n`);
        throw cause instanceof SaveUnusableError ? cause.outcome : Object.assign(error, { isOtherRepository: work.isFromOther });
      }
      if (work.signal.aborted) throw new RepositoryBusyError(0);
      const { syscall } = cause as NodeJS.ErrnoException;
      if (syscall && !syscall.startsWith("spawn")) throw asRepositoryError(cause);
      throw cause;
    }
    console.warn(`Replaced ${target}. The old one is in ${folder}.`);
    const left = work.leftOut.sort();
    await say(`[paperclip] ${error.message} Paperclip made a new one. ${isFolder ? work.hasLostBranches ? "Some of its branches could not be read and may be missing. The new one has all branches, commits and staged changes that Paperclip could read." : "It has the same branches, commits and staged changes." : "Commits that were only in the old one are not in it."} The files of the task are unchanged.${
      left.length > 0 ? ` Links that are not in the new one: ${left.slice(0, 20).join(", ")}${left.length > 20 ? ` and ${left.length - 20} more` : ""}.` : ""}${work.hasLostHistory ? " Some older commits that no branch uses are missing. They are not in the old one either, or only outside this company's folders." : ""} Paperclip keeps the old one for ${REPLACED_REPOSITORY_DAYS} days.\n`);
  }, { onWait: say });
}

async function finishReplacement(folder: string, target: string, waitMs?: number): Promise<void> {
  const top = path.dirname(target);
  const isInPlace = path.basename(target) === ".git" && await fs.realpath(top).catch(() => null) === top;
  if (!isInPlace || !await isOwn(top, path.basename(path.dirname(folder)))) throw new Error("Its place belongs to another company or is no longer the same folder.");
  await withRepositoryToItself(target, async () => {
    if (!await lstat(path.join(folder, "target"))) return;
    const next = path.join(folder, "new", ".git");
    if (!await lstat(target)) await fs.rename(next, target);
    else if (await lstat(next) && await lstat(path.join(folder, "old"))) {
      await say(`[paperclip] Another program made a Git repository in the folder of this task. The earlier one, with its commits, is kept for ${REPLACED_REPOSITORY_DAYS} days.\n`);
    }
    await fs.rm(path.join(folder, "target"));
    const [, id] = path.basename(folder).split("-");
    await fs.rename(folder, path.join(path.dirname(folder), `${Date.now()}-${id}`));
  }, { onWait: say, waitMs });
}

async function finishReplacements(cwd: string | null): Promise<void> {
  const start = cwd && await fs.realpath(cwd).catch(() => cwd);
  for (const folder of await listKept()) {
    const target = await readLimited(path.join(folder, "target"), MAX_POINTER_BYTES);
    if (target && await lstat(path.dirname(target))) {
      const isNeeded = start !== null && `${start}${path.sep}`.startsWith(`${path.dirname(target)}${path.sep}`);
      await finishReplacement(folder, target, isNeeded ? undefined : 100).catch((error: unknown) => {
        if (isNeeded) throw error;
        console.warn(`Could not complete the replacement in ${folder}.`, error);
      });
      continue;
    }
    const age = Date.now() - Number(path.basename(folder).split("-")[0]);
    if (age > (await lstat(path.join(folder, "old")) ? REPLACED_REPOSITORY_DAYS * DAY_MS : UNUSED_COPY_MS)) await fs.rm(folder, { recursive: true, force: true });
  }
}

export async function finishServerReplacements(cwd: string | null = null): Promise<void> {
  await finishReplacements(cwd);
}

export async function prepareServerRepository(source: ServerRepositorySource): Promise<void> {
  if (!await hostProcessesRestricted()) return;
  await finishReplacements(source.cwd);
  try {
    await cleanServerRepositories([source.cwd], { onWait: say });
  } catch (error) {
    if (!(error instanceof RepositoryUnreadableError)) throw error;
    await replaceRepository(error, source);
    await cleanServerRepositories([source.cwd], { onWait: say });
  }
  const repository = await findServerRepository(source.cwd);
  if (!repository) return;
  const { unusable, isComplete: isChecked } = await findUnusableSubmodules(repository);
  for (const { name, error } of unusable) await say(`[paperclip] Git cannot use the submodule ${name}: ${error.message} Paperclip did not change it. Work that needs the Git status of this task stops until Git can use the submodule.\n`);
  if (!isChecked) await say("[paperclip] Paperclip did not check all submodules of this task, because the check reached its limit. The task continues.\n");
}
