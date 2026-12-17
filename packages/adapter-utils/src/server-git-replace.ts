import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { hostProcessesRestricted } from "./host-process-policy.js";
import { asRepositoryError, repositoryStateFolder, withRepositoryToItself } from "./repository-lock.js";
import { MAX_POINTER_BYTES, RepositoryRecords, isObjectName, listSome, lstat, objectFolders, readLimited } from "./repository-records.js";
import { formatRepositorySettings, isPlainRepositorySetting, readRepositorySettingsFile } from "./repository-settings.js";
import { RepositoryUnreadableError, companyOfFolder, companyOfStart, findServerRepository, findStores, ifGitFails, isOwn, prepareSeparateGit, say, writeSettings } from "./server-git.js";
import { git, moveForGood, storedNameLength, prepareServerRepository as repairServerRepository, run, succeeds, type Repaired, type ServerRepositorySource as Source } from "./server-git-repair.js";
import { prepareSubmodules } from "./server-git-submodules.js";

export const REPLACED_REPOSITORY_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_STATE_BYTES = 32 * 1024 * 1024;
const MAX_COPIED_BYTES = 1024 * 1024 * 1024;
const MAX_OBJECT_FILES = 2_000_000;
const MAX_LISTED = 10_000;
const CARRIED_FILES = ["index", "info/exclude", "info/sparse-checkout", "MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "CHERRY_PICK_HEAD", "REVERT_HEAD", "ORIG_HEAD", "SQUASH_MSG"];
const UNFINISHED = ["rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"];
const KEPT_SETTINGS = /^(user|branch|remote)\.|^core\.(autocrlf|eol|filemode|ignorecase|precomposeunicode|safecrlf|sparsecheckout|sparsecheckoutcone|symlinks)$/;

export type RestartedBranch = { folder: string; from: string | null; to: string };
export type ServerRepositorySource = Source & {
  branchName?: string | null;
  create: (folder: string) => Promise<void>;
  addSaved?: (folder: string, isComplete: () => Promise<boolean>) => Promise<void>;
  onBranchesRestarted?: (branches: readonly RestartedBranch[]) => Promise<void>;
};
type Missing = { names: string[]; others: string[] };
type TakenOver = Missing & { restarted: RestartedBranch[]; hasSameNames: boolean };
type Replacement = { target: string; oldId: string; newId: string; stamp: string; hasSameNames: boolean; isComplete: boolean; restarted: RestartedBranch[]; message: string; oldPlace: string | null };
type OldRecords = { refs: Map<string, string>; commits: Set<string>; links: string[]; isWhole: boolean; readHead: (folder: string) => Promise<string> };

class RepositoryChangedError extends Error {}

async function identify(file: string): Promise<string | null> {
  const stats = await lstat(file);
  return stats ? `${stats.dev}:${stats.ino}` : null;
}

async function stampTarget(target: string): Promise<string> {
  const stats = await lstat(target);
  if (stats?.isDirectory()) return await new RepositoryRecords(target).stamp();
  return stats ? [stats.dev, stats.ino, stats.size, stats.mtimeMs].join(":") : "none";
}

async function inFolder(gitFolder: string, objects: string, args: readonly string[], input?: string): Promise<string> {
  const prepared = await prepareSeparateGit({ args }, gitFolder, objects);
  return await run(prepared.args, prepared.env, input);
}

async function addObjects(from: string, to: string): Promise<boolean> {
  let isWhole = true;
  let count = 0;
  const addFrom = async (folder: string, name: RegExp) => {
    const source = path.join(from, folder);
    const stats = await lstat(source);
    if (!stats?.isDirectory()) {
      isWhole &&= stats === null;
      return;
    }
    await fs.mkdir(path.join(to, folder), { recursive: true });
    for await (const entry of await fs.opendir(source)) {
      if ((count += 1) > MAX_OBJECT_FILES) {
        isWhole = false;
        return;
      }
      if (!name.test(entry.name)) continue;
      if (!entry.isFile()) {
        isWhole = false;
        continue;
      }
      const file = path.join(source, entry.name);
      const target = path.join(to, folder, entry.name);
      try {
        await fs.link(file, target).catch(async (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") await fs.copyFile(file, target);
        });
      } catch (error) {
        if (!await lstat(file)) throw new RepositoryChangedError();
        throw asRepositoryError(error);
      }
    }
  };
  for (const folder of objectFolders(from)) if (await lstat(folder)) await addFrom(path.basename(folder), /^[0-9a-f]+$/);
  await addFrom("pack", /^pack-[0-9a-f]+\.(pack|rev)$/);
  await addFrom("pack", /^pack-[0-9a-f]+\.idx$/);
  return isWhole;
}

async function copyPlain(from: string, to: string, name: string): Promise<boolean> {
  const stats = await lstat(path.join(from, name));
  if (!stats?.isFile()) return true;
  if (stats.size > MAX_COPIED_BYTES) return false;
  await fs.mkdir(path.dirname(path.join(to, name)), { recursive: true });
  await fs.copyFile(path.join(from, name), path.join(to, name));
  return true;
}

async function findIncomplete(checkout: string, commits: ReadonlySet<string>): Promise<Set<string>> {
  if (commits.size === 0) return new Set();
  const isComplete = (names: readonly string[]) => succeeds(git(checkout, ["rev-list", "--objects", "--quiet", "--stdin"], `${names.join("\n")}\n`));
  const listed = await git(checkout, ["cat-file", "--batch-check=%(objectname)"], `${[...commits].join("\n")}\n`);
  const incomplete = new Set(listed.split("\n").filter((line) => line.endsWith(" missing")).map((line) => line.split(" ")[0]!));
  const check = async (names: readonly string[]): Promise<void> => {
    if (names.length === 0 || await isComplete(names)) return;
    if (names.length === 1) {
      incomplete.add(names[0]!);
      return;
    }
    const middle = Math.ceil(names.length / 2);
    await check(names.slice(0, middle));
    await check(names.slice(middle));
  };
  await check([...commits].filter((commit) => !incomplete.has(commit)));
  return incomplete;
}

async function readOldRecords(old: string, error: RepositoryUnreadableError): Promise<OldRecords> {
  const records = new RepositoryRecords(old);
  if (!await lstat(path.join(old, "reftable"))) {
    const refs = await records.refs();
    const commits = new Set([...refs.values(), ...await records.heads(), ...await records.history()]);
    return { refs, commits, links: await new RepositoryRecords(old).links(), isWhole: records.isWhole,
      readHead: async (folder) => (await readLimited(path.join(folder, "HEAD"), MAX_POINTER_BYTES))?.trim() ?? "" };
  }
  if (await storedNameLength(error.repository) === null) return { refs: new Map(), commits: new Set(), links: [], isWhole: false, readHead: async () => "" };
  if ((await records.gitFolders()).length > 1) throw error;
  const read = (...args: string[]) => inFolder(old, path.join(old, "objects"), args);
  if (!await succeeds(read("for-each-ref", "--count=1"))) throw error;
  const refs = new Map<string, string>();
  const links: string[] = [];
  for (const line of (await read("for-each-ref", "--format=%(objectname) %(refname) %(symref)")).split("\n").filter(Boolean)) {
    const [commit, name, target] = line.split(" ");
    if (target) links.push(name!);
    else refs.set(name!, commit!);
  }
  const branch = await read("symbolic-ref", "--quiet", "HEAD").then((text) => `ref: ${text.trim()}`, () => "");
  const head = branch || await read("rev-parse", "--verify", "--quiet", "HEAD").then((text) => text.trim(), () => "");
  return { refs, commits: new Set([...refs.values(), ...isObjectName(head) ? [head] : []]), links, isWhole: false, readHead: async () => head };
}

async function addShallow(old: string, checkout: string): Promise<boolean> {
  if (!await lstat(path.join(old, "shallow"))) return true;
  const text = await readLimited(path.join(old, "shallow"), MAX_STATE_BYTES);
  if (text === null) return false;
  const incomplete = await findIncomplete(checkout, new Set(text.split("\n").filter(isObjectName)));
  const present = [...incomplete].length > 0 ? (await git(checkout, ["cat-file", "--batch-check=%(objectname)"], `${[...incomplete].join("\n")}\n`)).split("\n").filter(isObjectName) : [];
  if (present.length === 0) return true;
  const file = path.join(checkout, ".git", "shallow");
  const own = (await readLimited(file, MAX_STATE_BYTES) ?? "").split("\n").filter(Boolean);
  await fs.writeFile(file, `${[...new Set([...own, ...present])].sort().join("\n")}\n`);
  return true;
}

async function hasAllStaged(gitFolder: string, objects: string): Promise<boolean> {
  let entries = "";
  if (!await succeeds(inFolder(gitFolder, objects, ["ls-files", "--stage", "-z"]).then((text) => { entries = text; }))) return false;
  const names = new Set(entries.split("\0").filter((line) => line && !line.startsWith("160000 ")).map((line) => line.split(" ")[1]!));
  if (names.size === 0) return true;
  return !/ missing$/m.test(await inFolder(gitFolder, objects, ["cat-file", "--batch-check=%(objectname)"], `${[...names].join("\n")}\n`));
}

async function startNewBranch(checkout: string, from: string | null, start: string | null, gitFolder: string): Promise<string> {
  const name = `${from ?? "work"}-new-${randomUUID().slice(0, 8)}`;
  if (start) await git(checkout, ["update-ref", `refs/heads/${name}`, start]);
  await fs.writeFile(path.join(gitFolder, "HEAD"), `ref: refs/heads/${name}\n`);
  return name;
}

const shorten = (name: string) => name.replace(/^refs\/(heads|tags)\//, "");

async function takeOver(old: string, checkout: string, source: ServerRepositorySource, error: RepositoryUnreadableError): Promise<TakenOver> {
  const fresh = path.join(checkout, ".git");
  const objects = path.join(fresh, "objects");
  const restarted: RestartedBranch[] = [];
  const others: string[] = [];
  const { refs, commits, links, isWhole, readHead } = await readOldRecords(old, error);
  const oldLength = await storedNameLength(error.repository);
  const isSha256 = (await git(checkout, ["rev-parse", "--show-object-format"])).trim() === "sha256";
  const hasSameNames = oldLength === null || oldLength === (isSha256 ? 64 : 40);
  let hasAllFiles = hasSameNames;
  if (hasSameNames) for (const store of (await findStores(error.repository)).stores) hasAllFiles = await addObjects(store, objects) && hasAllFiles;
  if (!hasAllFiles) others.push("some stored files");
  if (!isWhole) others.push("a part of the history or of the branch list");
  if (hasSameNames && !await addShallow(old, checkout)) others.push("the limits of a shallow history");
  let incomplete = await findIncomplete(checkout, commits);
  if (incomplete.size > 0 && hasSameNames) {
    await source.addSaved?.(checkout, async () => (await findIncomplete(checkout, incomplete)).size === 0);
    incomplete = await findIncomplete(checkout, incomplete);
  }
  const start = await git(checkout, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"])
    .catch(ifGitFails(() => git(checkout, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]))).then((commit) => commit.trim(), ifGitFails(() => null));
  if (start) await git(checkout, ["update-ref", "--no-deref", "HEAD", start]);
  const onRemote = new Set<string>();
  for (const name of (await git(checkout, ["for-each-ref", "--format=%(refname)"])).split("\n").filter(Boolean)) {
    if (name.startsWith("refs/heads/")) await git(checkout, ["update-ref", "-d", name]);
    else if (name.startsWith("refs/remotes/")) onRemote.add(name);
  }
  const ownNames = [...refs].filter(([name]) => !onRemote.has(name));
  for (const [name, commit] of ownNames) if (!incomplete.has(commit)) await succeeds(git(checkout, ["update-ref", name, commit]));
  const now = new Map((await git(checkout, ["for-each-ref", "--format=%(objectname) %(refname)"])).split("\n").filter(Boolean).map((line) => [line.slice(line.indexOf(" ") + 1), line.slice(0, line.indexOf(" "))]));
  const isTaken = (name: string) => now.get(name) === refs.get(name) && refs.has(name);
  const names = [...ownNames.map(([name]) => name).filter((name) => !isTaken(name)), ...links.filter((name) => !now.has(name))].map(shorten);
  const unusedCount = [...incomplete].filter((commit) => ![...refs.values()].includes(commit)).length;
  if (unusedCount > 0) others.push(`${unusedCount} older commit${unusedCount === 1 ? "" : "s"} that no branch uses`);
  for (const from of await new RepositoryRecords(old).gitFolders()) {
    const isMain = from === old;
    const to = isMain ? fresh : path.join(fresh, "worktrees", path.basename(from));
    await fs.mkdir(to, { recursive: true });
    const shared: string[] = [];
    for await (const name of listSome(from, MAX_LISTED)) if (/^sharedindex\.[0-9a-f]+$/.test(name)) shared.push(name);
    for (const name of [...isMain ? [] : ["commondir", "gitdir", "locked"], ...CARRIED_FILES, ...shared, ...await new RepositoryRecords(old).list(from, "logs")]) if (!await copyPlain(from, to, name)) others.push(`the file ${name}, which is too large`);
    const pointer = isMain ? null : await readLimited(path.join(from, "gitdir"), MAX_POINTER_BYTES);
    const folder = pointer ? path.dirname(path.resolve(from, pointer.trim())) : path.dirname(old);
    const head = await readHead(from);
    const branch = /^ref: (refs\/heads\/.+)$/.exec(head)?.[1];
    const isUnborn = branch !== undefined && !refs.has(branch) && isWhole;
    if (branch && (isTaken(branch) || isUnborn) && await succeeds(git(checkout, ["check-ref-format", branch]))) await fs.writeFile(path.join(to, "HEAD"), `ref: ${branch}\n`);
    else if (isObjectName(head) && !incomplete.has(head)) await fs.writeFile(path.join(to, "HEAD"), `${head}\n`);
    else {
      const name = branch?.slice("refs/heads/".length) ?? null;
      restarted.push({ folder, from: name, to: await startNewBranch(checkout, name, start, to) });
    }
    if (await lstat(path.join(from, "index")) && !await hasAllStaged(to, objects)) {
      others.push("staged changes");
      await fs.rm(path.join(to, "index"), { force: true });
      await succeeds(inFolder(to, objects, ["read-tree", "HEAD"]));
    }
    for (const name of UNFINISHED) if (await lstat(path.join(from, name))) others.push("an unfinished rebase or similar operation");
  }
  const settings = await readRepositorySettingsFile(path.join(old, "config")).catch(() => null) ?? [];
  const kept = settings.filter((setting) => KEPT_SETTINGS.test(setting.key) && !setting.key.startsWith("remote.origin.") && isPlainRepositorySetting(setting));
  const own = await readRepositorySettingsFile(path.join(fresh, "config")) ?? [];
  await writeSettings(path.join(fresh, "config"), formatRepositorySettings([...own.filter(({ key }) => !kept.some((setting) => setting.key === key)), ...kept]), 0o644);
  return { names, others: [...new Set(others)], restarted, hasSameNames };
}

async function carryFolders(old: string, target: string): Promise<void> {
  if (!(await lstat(old))?.isDirectory()) return;
  const folders = ["modules", "lfs", ...(await new RepositoryRecords(old).gitFolders()).slice(1).map((folder) => path.join("worktrees", path.basename(folder), "modules"))];
  for (const name of folders) {
    if ((await lstat(path.join(old, name)))?.isDirectory() && !await lstat(path.join(target, name))) await fs.rename(path.join(old, name), path.join(target, name));
  }
}

async function swap(folder: string, { target, oldId, newId, stamp, hasSameNames }: Replacement): Promise<"replaced" | "changed" | "taken"> {
  const old = path.join(folder, "old");
  const next = path.join(folder, "new", ".git");
  const parent = path.dirname(target);
  if (await fs.realpath(parent).catch(() => null) !== parent) return "taken";
  if (await identify(target) === oldId) await fs.rename(target, old);
  if (await identify(target) === null) {
    if (await identify(old) !== oldId) return "taken";
    if (await identify(next) !== newId || await stampTarget(old) !== stamp) {
      await fs.rename(old, target);
      return "changed";
    }
    await fs.rename(next, target).catch((error: NodeJS.ErrnoException) => {
      if (!["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR"].includes(error.code ?? "")) throw error;
    });
  }
  if (await identify(target) !== newId) return "taken";
  await carryFolders(old, target);
  if (hasSameNames) await addObjects(path.join(old, "objects"), path.join(target, "objects")).catch((error: unknown) => {
    if (!(error instanceof RepositoryChangedError)) throw error;
  });
  return "replaced";
}

async function readState(folder: string): Promise<Replacement | null> {
  const text = await readLimited(path.join(folder, "state.json"), MAX_STATE_BYTES);
  return text ? JSON.parse(text) as Replacement : null;
}

async function finish(folder: string, state: Replacement, source: ServerRepositorySource, outcome: Awaited<ReturnType<typeof swap>>): Promise<Repaired> {
  const old = path.join(folder, "old");
  if (outcome === "changed") {
    await fs.rm(folder, { recursive: true, force: true });
    return "changed";
  }
  if (outcome === "taken") {
    console.warn(`Another program made ${state.target} while it was replaced. The earlier one stays in ${old}.`);
    await say("[paperclip] Another program changed the Git repository of this task while Paperclip replaced it. Paperclip keeps the earlier one in its own folder.\n");
  } else {
    if (state.restarted.length > 0) await source.onBranchesRestarted?.(state.restarted);
    const isUnchanged = await stampTarget(old) === state.stamp;
    console.warn(`Replaced ${state.target}${state.oldPlace ? `, which led to ${state.oldPlace}` : ""}. The old one is in ${old}.`);
    await say(`[paperclip] ${state.message} ${state.isComplete && isUnchanged
      ? `Paperclip keeps the old Git folder for ${REPLACED_REPOSITORY_DAYS} days.`
      : `Paperclip keeps the old Git folder and does not remove it, because ${isUnchanged ? "not everything in it could be read" : "another program changed it"}.`}\n`);
    if (state.isComplete && isUnchanged) {
      await fs.writeFile(path.join(folder, "stamp"), state.stamp);
      await fs.rm(path.join(folder, "keep"), { force: true });
    }
  }
  await fs.rm(path.join(folder, "new"), { recursive: true, force: true });
  await fs.rm(path.join(folder, "state.json"), { force: true });
  return outcome === "taken" ? "changed" : "repaired";
}

async function removeOld(folder: string, startedAt: number): Promise<void> {
  const age = Date.now() - startedAt;
  if (!await lstat(path.join(folder, "old"))) {
    if (age > DAY_MS) await fs.rm(folder, { recursive: true, force: true });
    return;
  }
  if (!(age > REPLACED_REPOSITORY_DAYS * DAY_MS) || await lstat(path.join(folder, "keep"))) return;
  if (await readLimited(path.join(folder, "stamp"), MAX_POINTER_BYTES) === await stampTarget(path.join(folder, "old"))) await fs.rm(folder, { recursive: true, force: true });
  else await fs.writeFile(path.join(folder, "keep"), "");
}

async function finishReplacements(source: ServerRepositorySource): Promise<void> {
  const root = repositoryStateFolder("replaced-repositories");
  const company = await companyOfStart(source.cwd);
  for (const name of await fs.readdir(root).catch(() => [])) {
    const folder = path.join(root, name);
    const found = await readState(folder);
    if (!found) {
      await removeOld(folder, Number(name.split("-")[0]));
      continue;
    }
    if (await companyOfFolder(found.target) !== company) continue;
    const outcome = await withRepositoryToItself(found.target, async () => await readState(folder) ? await swap(folder, found) : null, { onWait: say });
    if (outcome) await finish(folder, found, source, outcome);
  }
}

function describeReplacement(error: RepositoryUnreadableError, isPointerOnly: boolean, { names, others, restarted }: TakenOver): string {
  const list = (all: readonly string[]) => `${[...all].sort().slice(0, 20).join(", ")}${all.length > 20 ? ` and ${all.length - 20} more` : ""}`;
  return [
    isPointerOnly ? "Paperclip could not use the Git repository of this task and made a new one." : `${error.message} Paperclip made a new one with the branches and commits that it could read.`,
    "The files of the task are unchanged.",
    ...names.length > 0 ? [`Not readable: ${list(names)}.`] : [],
    ...others.length > 0 ? [`Also not taken over: ${list(others)}.`] : [],
    ...restarted.map(({ from, to }) => `${from ? `The commits of the branch ${from} could not be read. ` : ""}The work continues on the new branch ${to}, which starts from the project's default branch. A push of it does not change ${from ?? "another branch"}.`),
  ].join(" ");
}

async function leaveGitFolder(error: RepositoryUnreadableError, source: ServerRepositorySource): Promise<Repaired> {
  const { gitFolder } = error.repository;
  if (gitFolder !== await fs.realpath(source.cwd)) throw error;
  const aside = await withRepositoryToItself(gitFolder, async () => await lstat(path.join(gitFolder, "HEAD")) ? await moveForGood(path.join(gitFolder, "HEAD")) : null, { onWait: say });
  if (aside) {
    console.warn(`${gitFolder} is no longer used as a Git folder. Its HEAD file is in ${aside}.`);
    await say("[paperclip] The folder of this task looked like a Git repository that Paperclip cannot use. Paperclip does not use it as one any more. The other files of the task are unchanged.\n");
  }
  return "repaired";
}

async function replaceRepository(error: RepositoryUnreadableError, source: ServerRepositorySource): Promise<Repaired> {
  const { repository, problem } = error;
  if (problem === "submodules" || !await isOwn(repository.top ?? repository.gitFolder, repository.company)) throw error;
  if (!repository.top) return await leaveGitFolder(error, source);
  const isPointerOnly = problem === "folder";
  const target = isPointerOnly ? path.join(repository.top, ".git") : repository.commonFolder;
  const folder = path.join(repositoryStateFolder("replaced-repositories"), `${Date.now()}-${randomUUID()}`);
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const checkout = path.join(folder, "new");
  const fresh = path.join(checkout, ".git");
  try {
    const oldId = await identify(target);
    if (!oldId) throw new RepositoryChangedError();
    const stamp = await stampTarget(target);
    await source.create(checkout);
    let outcome: TakenOver = { names: [], others: [], restarted: [], hasSameNames: false };
    if (!isPointerOnly) outcome = await takeOver(target, checkout, source, error);
    else {
      if (source.branchName) {
        const start = await git(checkout, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).then((commit) => commit.trim(), ifGitFails(() => null));
        outcome.restarted.push({ folder: repository.top, from: source.branchName, to: await startNewBranch(checkout, source.branchName, start, fresh) });
      }
      await succeeds(git(checkout, ["read-tree", "HEAD"]));
    }
    if (outcome.restarted.length > 0 && !source.onBranchesRestarted) throw error;
    const state: Replacement = { target, oldId, newId: (await identify(fresh))!, stamp, hasSameNames: outcome.hasSameNames, restarted: outcome.restarted,
      isComplete: !isPointerOnly && outcome.names.length + outcome.others.length + outcome.restarted.length === 0, message: describeReplacement(error, isPointerOnly, outcome), oldPlace: isPointerOnly ? repository.gitFolder : null };
    await fs.writeFile(path.join(folder, "keep"), "");
    const result = await withRepositoryToItself(target, async () => {
      if (await identify(target) !== oldId || await stampTarget(target) !== stamp) return "changed";
      const file = path.join(folder, "state.json");
      await fs.writeFile(`${file}.new`, JSON.stringify(state), { mode: 0o600 });
      await fs.rename(`${file}.new`, file);
      return await swap(folder, state);
    }, { onWait: say });
    return await finish(folder, state, source, result);
  } catch (cause) {
    if (!await lstat(path.join(folder, "state.json"))) await fs.rm(folder, { recursive: true, force: true });
    if (cause instanceof RepositoryChangedError) return "changed";
    throw cause;
  }
}

export async function prepareServerRepository(input: ServerRepositorySource): Promise<void> {
  if (!await hostProcessesRestricted()) return;
  await finishReplacements(input);
  await repairServerRepository(input, (error) => replaceRepository(error, input));
  const repository = await findServerRepository(input.cwd);
  if (repository?.top) await prepareSubmodules(repository);
}
