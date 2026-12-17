import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { hostProcessesRestricted } from "./host-process-policy.js";
import { repositoryStateFolder, withRepositoryToItself } from "./repository-lock.js";
import { formatRepositorySettings, isPlainRepositorySetting, isRepositorySettingsFileDamaged, readRepositorySettingsFile, type RepositorySetting } from "./repository-settings.js";
import {
  RepositoryUnreadableError, borrowedStores, cleanServerRepositories, companyOfFolder, findServerRepository, prepareSeparateGit, saveFirstCopy, say, withServerGit, writeSettings,
  type ServerRepository,
} from "./server-git.js";

export const REPLACED_REPOSITORY_DAYS = 30;
const MAX_POINTER_BYTES = 8 * 1024;
const REPAIR_ATTEMPTS = 4;
const COMMAND = { timeout: 10 * 60_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 } as const;
const DAY_MS = 24 * 60 * 60 * 1000;

export type RestartedBranch = { folder: string; from: string | null; to: string };
export type ServerRepositorySource = {
  cwd: string;
  repoUrl: string | null;
  branchName?: string | null;
  create: (folder: string) => Promise<void>;
  addSaved?: (folder: string, isComplete: () => Promise<boolean>) => Promise<void>;
  onBranchesRestarted?: (branches: readonly RestartedBranch[]) => Promise<void>;
};
type Replacement = { target: string; restarted: RestartedBranch[] };
type TakenOver = { lost: string[]; restarted: RestartedBranch[]; isComplete: boolean };

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const lstat = (file: string) => fs.lstat(file).catch((error: unknown) => {
  if (isMissing(error)) return null;
  throw error;
});

async function readPlain(file: string, limit: number): Promise<string | null> {
  const stats = await lstat(file);
  return stats?.isFile() && stats.size <= limit ? await fs.readFile(file, "utf8") : null;
}

function run(args: readonly string[], env?: NodeJS.ProcessEnv, input = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", args, { ...COMMAND, env }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

const git = (folder: string, args: readonly string[], input?: string) => withServerGit({ args: ["-C", folder, ...args] }, (prepared, env) => run(prepared, env, input));
const succeeds = (work: Promise<unknown>) => work.then(() => true, () => false);

async function objectNameLength(objects: string): Promise<number> {
  for (const name of await fs.readdir(objects).catch(() => [])) {
    if (!/^[0-9a-f]{2}$/.test(name)) continue;
    const file = (await fs.readdir(path.join(objects, name)).catch(() => [])).find((entry) => /^[0-9a-f]+$/.test(entry));
    if (file) return file.length + 2;
  }
  const pack = (await fs.readdir(path.join(objects, "pack")).catch(() => [])).find((name) => /^pack-[0-9a-f]+\.pack$/.test(name));
  return pack ? pack.length - "pack-.pack".length : 40;
}

async function branchesOnOrigin(commonFolder: string): Promise<string[]> {
  const refs = await readRefs(commonFolder);
  return [...refs.keys()].filter((name) => name.startsWith("refs/heads/") && refs.has(name.replace("refs/heads/", "refs/remotes/origin/")));
}

async function rebuildSettings(repository: ServerRepository, repoUrl: string | null): Promise<void> {
  const { commonFolder, gitFolder, top } = repository;
  const isSha256 = await objectNameLength(path.join(commonFolder, "objects")) === 64;
  const hasReftable = await lstat(path.join(commonFolder, "reftable")) !== null;
  const settings: RepositorySetting[] = [
    { key: "core.repositoryformatversion", value: isSha256 || hasReftable ? "1" : "0" },
    { key: "core.bare", value: top ? "false" : "true" },
    { key: "core.logallrefupdates", value: "true" },
    ...isSha256 ? [{ key: "extensions.objectformat", value: "sha256" }] : [],
    ...hasReftable ? [{ key: "extensions.refstorage", value: "reftable" }] : [],
    ...repoUrl ? [{ key: "remote.origin.url", value: repoUrl }, { key: "remote.origin.fetch", value: "+refs/heads/*:refs/remotes/origin/*" }] : [],
    ...repoUrl ? (await branchesOnOrigin(commonFolder)).flatMap((name) => {
      const key = `branch.${name.slice("refs/heads/".length)}`;
      return [{ key: `${key}.remote`, value: "origin" }, { key: `${key}.merge`, value: name }];
    }) : [],
  ];
  await withRepositoryToItself(commonFolder, async () => {
    for (const file of new Set([path.join(commonFolder, "config"), path.join(commonFolder, "config.worktree"), path.join(gitFolder, "config.worktree")])) {
      const stats = await lstat(file);
      if (!stats || !await isRepositorySettingsFileDamaged(file)) continue;
      if (stats.isFile()) await saveFirstCopy(file);
      else await moveAside(file);
      if (path.basename(file) === "config") await writeSettings(file, formatRepositorySettings(settings), 0o644);
      else await fs.rm(file, { force: true });
    }
  }, { onWait: say });
  await say("[paperclip] Git could not read the settings of the task's repository. Paperclip wrote them again. Files, branches and commits are unchanged.\n");
}

async function newReplacementFolder(): Promise<string> {
  const folder = path.join(repositoryStateFolder("replaced-repositories"), `${Date.now()}-${randomUUID()}`);
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  return folder;
}

async function moveAside(file: string, isKept = false): Promise<string> {
  const folder = await newReplacementFolder();
  if (isKept) await fs.writeFile(path.join(folder, "keep"), "");
  const aside = path.join(folder, "old");
  await fs.rename(file, aside);
  return aside;
}

async function readsWithoutBorrowing(repository: ServerRepository): Promise<{ refs: boolean; history: boolean }> {
  const folder = await newReplacementFolder();
  try {
    const objects = path.join(repository.commonFolder, "objects");
    for (const name of await fs.readdir(objects)) if (name !== "info") await fs.symlink(path.join(objects, name), path.join(folder, name));
    const reads = async (args: readonly string[], input?: string) => {
      const prepared = await prepareSeparateGit({ args }, repository.gitFolder, folder);
      return await run(prepared.args, prepared.env, input);
    };
    const others = [...await readHeads(repository.commonFolder)].join("\n");
    const refs = await succeeds(reads(["rev-list", "--objects", "--all", "--indexed-objects", "--quiet", "--stdin"], `${others}\n`));
    const history = [...await readHistory(repository.commonFolder)].join("\n");
    return { refs, history: refs && (!history || await succeeds(reads(["rev-list", "--objects", "--quiet", "--stdin"], `${history}\n`))) };
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}

async function addObjects(from: string, to: string): Promise<boolean> {
  let isWhole = true;
  const addFrom = async (folder: string, name: RegExp) => {
    const source = path.join(from, folder);
    const stats = await lstat(source);
    if (!stats?.isDirectory()) {
      isWhole &&= stats === null;
      return;
    }
    await fs.mkdir(path.join(to, folder), { recursive: true });
    for (const entry of await fs.readdir(source, { withFileTypes: true })) {
      if (!name.test(entry.name)) continue;
      if (!entry.isFile()) {
        isWhole = false;
        continue;
      }
      const target = path.join(to, folder, entry.name);
      await fs.link(path.join(source, entry.name), target).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") await fs.copyFile(path.join(source, entry.name), target);
      });
    }
  };
  for (const name of await fs.readdir(from)) if (/^[0-9a-f]{2}$/.test(name)) await addFrom(name, /^[0-9a-f]+$/);
  await addFrom("pack", /^pack-[0-9a-f]+\.(pack|rev)$/);
  await addFrom("pack", /^pack-[0-9a-f]+\.idx$/);
  return isWhole;
}

async function listFiles(root: string, start: string): Promise<string[]> {
  const found: string[] = [];
  const folders = [start];
  for (const folder of folders) {
    if (!(await lstat(path.join(root, folder)))?.isDirectory()) continue;
    for (const entry of await fs.readdir(path.join(root, folder), { withFileTypes: true })) {
      const name = `${folder}/${entry.name}`;
      if (entry.isDirectory()) folders.push(name);
      else if (entry.isFile()) found.push(name);
    }
  }
  return found;
}

const OBJECT_NAME = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

async function readRefs(commonFolder: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const line of (await readPlain(path.join(commonFolder, "packed-refs"), COMMAND.maxBuffer) ?? "").split("\n")) {
    const match = /^([0-9a-f]{40,64}) (refs\/.+)$/.exec(line);
    if (match) found.set(match[2]!, match[1]!);
  }
  for (const name of await listFiles(commonFolder, "refs")) {
    const value = (await readPlain(path.join(commonFolder, name), MAX_POINTER_BYTES))?.trim();
    if (value && OBJECT_NAME.test(value)) found.set(name, value);
  }
  return found;
}

const gitFoldersOf = async (commonFolder: string) => [commonFolder,
  ...(await fs.readdir(path.join(commonFolder, "worktrees"), { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map(({ name }) => path.join(commonFolder, "worktrees", name))];

async function readHeads(commonFolder: string): Promise<Set<string>> {
  const found = new Set<string>();
  for (const folder of await gitFoldersOf(commonFolder)) {
    for (const name of ["HEAD", "ORIG_HEAD", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD"]) {
      for (const line of (await readPlain(path.join(folder, name), MAX_POINTER_BYTES))?.split("\n") ?? []) if (OBJECT_NAME.test(line.trim())) found.add(line.trim());
    }
  }
  return found;
}

async function readHistory(commonFolder: string): Promise<Set<string>> {
  const found = new Set<string>();
  for (const folder of await gitFoldersOf(commonFolder)) {
    for (const name of await listFiles(folder, "logs")) {
      for (const line of (await fs.readFile(path.join(folder, name), "utf8")).split("\n")) {
        for (const value of line.split(" ", 2)) if (OBJECT_NAME.test(value) && !/^0+$/.test(value)) found.add(value);
      }
    }
  }
  return found;
}

async function copyPlain(from: string, to: string, name: string): Promise<void> {
  if (!(await lstat(path.join(from, name)))?.isFile()) return;
  await fs.mkdir(path.dirname(path.join(to, name)), { recursive: true });
  await fs.copyFile(path.join(from, name), path.join(to, name));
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

async function takeOver(old: string, checkout: string, source: ServerRepositorySource): Promise<TakenOver> {
  const fresh = path.join(checkout, ".git");
  const restarted: RestartedBranch[] = [];
  const hasSameNames = await objectNameLength(path.join(old, "objects")) === await objectNameLength(path.join(fresh, "objects"));
  const isWhole = hasSameNames && !await lstat(path.join(old, "reftable")) && await addObjects(path.join(old, "objects"), path.join(fresh, "objects"));
  const refs = await readRefs(old);
  const wanted = new Set([...refs.values(), ...await readHeads(old), ...await readHistory(old)]);
  let incomplete = await findIncomplete(checkout, wanted);
  if (incomplete.size > 0 && hasSameNames) {
    await source.addSaved?.(checkout, async () => (await findIncomplete(checkout, incomplete)).size === 0);
    incomplete = await findIncomplete(checkout, incomplete);
  }
  const start = await git(checkout, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"])
    .catch(() => git(checkout, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).then((commit) => commit.trim(), () => null);
  if (start) await git(checkout, ["update-ref", "--no-deref", "HEAD", start]);
  for (const name of (await git(checkout, ["for-each-ref", "--format=%(refname)", "refs/heads/"])).split("\n").filter(Boolean)) await git(checkout, ["update-ref", "-d", name]);
  const lost: string[] = [];
  const taken = new Set<string>();
  for (const [name, commit] of refs) {
    if (name.startsWith("refs/remotes/origin/")) continue;
    if (!incomplete.has(commit) && await succeeds(git(checkout, ["update-ref", name, commit]))) taken.add(name);
    else lost.push(name.replace(/^refs\/(heads|tags)\//, ""));
  }
  const useHead = async (from: string, to: string, folder: string) => {
    const head = (await readPlain(path.join(from, "HEAD"), MAX_POINTER_BYTES))?.trim() ?? "";
    const branch = /^ref: (refs\/heads\/.+)$/.exec(head)?.[1];
    if (branch && (taken.has(branch) || !refs.has(branch) && isWhole) && await succeeds(git(checkout, ["check-ref-format", branch]))) return await fs.writeFile(path.join(to, "HEAD"), `ref: ${branch}\n`);
    if (OBJECT_NAME.test(head) && !incomplete.has(head)) return await fs.writeFile(path.join(to, "HEAD"), `${head}\n`);
    const fromName = branch?.slice("refs/heads/".length) ?? null;
    restarted.push({ folder, from: fromName, to: await startNewBranch(checkout, fromName, start, to) });
  };
  for (const from of await gitFoldersOf(old)) {
    const isMain = from === old;
    const to = isMain ? fresh : path.join(fresh, "worktrees", path.basename(from));
    await fs.mkdir(to, { recursive: true });
    const names = isMain ? ["index", "info/exclude", "info/sparse-checkout"] : ["commondir", "gitdir", "locked", "index"];
    for (const name of [...names, ...await listFiles(from, "logs")]) await copyPlain(from, to, name);
    const pointer = isMain ? null : await readPlain(path.join(from, "gitdir"), MAX_POINTER_BYTES);
    await useHead(from, to, pointer ? path.dirname(path.resolve(from, pointer.trim())) : path.dirname(old));
  }
  const settings = await readRepositorySettingsFile(path.join(old, "config")).catch(() => null) ?? [];
  const kept = settings.filter((setting) => /^(user|branch|remote)\./.test(setting.key) && !setting.key.startsWith("remote.origin.") && isPlainRepositorySetting(setting));
  const own = await readRepositorySettingsFile(path.join(fresh, "config")) ?? [];
  await writeSettings(path.join(fresh, "config"), formatRepositorySettings([...own, ...kept.filter(({ key }) => !own.some((setting) => setting.key === key))]), 0o644);
  return { lost, restarted, isComplete: isWhole && incomplete.size === 0 && lost.length === 0 };
}

async function startNewBranch(checkout: string, from: string | null, start: string | null, gitFolder: string): Promise<string> {
  const name = `${from ?? "work"}-new-${randomUUID().slice(0, 8)}`;
  if (start) await git(checkout, ["update-ref", `refs/heads/${name}`, start]);
  await fs.writeFile(path.join(gitFolder, "HEAD"), `ref: refs/heads/${name}\n`);
  return name;
}

async function swap(folder: string, replacement: Replacement): Promise<void> {
  const state = path.join(folder, "state.json");
  await fs.writeFile(`${state}.new`, JSON.stringify(replacement), { mode: 0o600 });
  await fs.rename(`${state}.new`, state);
  await fs.rename(replacement.target, path.join(folder, "old"));
  await fs.rename(path.join(folder, "new", ".git"), replacement.target);
}

async function finishReplacement(folder: string, source: ServerRepositorySource): Promise<boolean> {
  const state = path.join(folder, "state.json");
  const text = await readPlain(state, COMMAND.maxBuffer);
  if (!text) return false;
  const { target, restarted } = JSON.parse(text) as Replacement;
  await withRepositoryToItself(target, async () => {
    if (await lstat(target)) return;
    const next = path.join(folder, "new", ".git");
    await fs.rename(await lstat(next) ? next : path.join(folder, "old"), target);
  }, { onWait: say });
  const isWhole = await resetBrokenIndexes(target);
  if (restarted.length > 0) await source.onBranchesRestarted?.(restarted);
  await fs.rm(state, { force: true });
  await fs.rm(path.join(folder, "new"), { recursive: true, force: true });
  return isWhole;
}

async function finishReplacements(source: ServerRepositorySource): Promise<void> {
  const root = repositoryStateFolder("replaced-repositories");
  const company = await companyOfFolder(await fs.realpath(source.cwd).catch(() => source.cwd));
  for (const name of await fs.readdir(root).catch(() => [])) {
    const folder = path.join(root, name);
    const state = await readPlain(path.join(folder, "state.json"), COMMAND.maxBuffer);
    if (state) {
      if (await companyOfFolder((JSON.parse(state) as Replacement).target) === company) await finishReplacement(folder, source);
    }
    else if (Date.now() - Number(name.split("-")[0]) > REPLACED_REPOSITORY_DAYS * DAY_MS && !await lstat(path.join(folder, "keep"))) await fs.rm(folder, { recursive: true, force: true });
  }
}

async function resetBrokenIndexes(target: string): Promise<boolean> {
  const folders = [path.dirname(target)];
  for (const folder of (await gitFoldersOf(target)).slice(1)) {
    const pointer = await readPlain(path.join(folder, "gitdir"), MAX_POINTER_BYTES);
    if (pointer) folders.push(path.dirname(path.resolve(folder, pointer.trim())));
  }
  let isWhole = true;
  for (const folder of new Set(folders)) {
    const found = await findServerRepository(folder);
    if (found?.top !== await fs.realpath(folder).catch(() => null) || found?.commonFolder !== await fs.realpath(target)) continue;
    const hadIndex = await lstat(path.join(found!.gitFolder, "index")) !== null;
    if (hadIndex && await succeeds(git(folder, ["write-tree"]))) continue;
    isWhole &&= !hadIndex;
    await git(folder, ["reset", "--mixed", "--quiet"]).catch(() => fs.rm(path.join(found!.gitFolder, "index"), { force: true }));
  }
  return isWhole;
}

async function replaceRepository({ repository, problem }: RepositoryUnreadableError, source: ServerRepositorySource): Promise<void> {
  if (!repository.top) throw new RepositoryUnreadableError(repository, problem);
  const isPointerOnly = problem === "folder";
  const target = isPointerOnly ? path.join(repository.top, ".git") : repository.commonFolder;
  const folder = await newReplacementFolder();
  const checkout = path.join(folder, "new");
  let outcome: TakenOver = { lost: [], restarted: [], isComplete: false };
  try {
    await source.create(checkout);
    if (!isPointerOnly) outcome = await takeOver(target, checkout, source);
    else if (source.branchName) {
      const start = await git(checkout, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).then((commit) => commit.trim(), () => null);
      outcome.restarted.push({ folder: repository.top, from: source.branchName, to: await startNewBranch(checkout, source.branchName, start, path.join(checkout, ".git")) });
    }
    if (outcome.restarted.length > 0 && !source.onBranchesRestarted) throw new RepositoryUnreadableError(repository, problem);
    await fs.writeFile(path.join(folder, "keep"), "");
    await withRepositoryToItself(target, () => swap(folder, { target, restarted: outcome.restarted }), { onWait: say });
  } catch (error) {
    if (!await lstat(path.join(folder, "state.json"))) await fs.rm(folder, { recursive: true, force: true });
    throw error;
  }
  const { lost, restarted } = outcome;
  const isComplete = await finishReplacement(folder, source) && outcome.isComplete;
  if (isComplete) await fs.rm(path.join(folder, "keep"));
  if (isPointerOnly) console.warn(`Replaced the Git folder of ${repository.top}, which was in ${repository.gitFolder}. The old pointer is in ${path.join(folder, "old")}.`);
  const list = (names: readonly string[]) => `${[...names].sort().slice(0, 20).join(", ")}${names.length > 20 ? ` and ${names.length - 20} more` : ""}`;
  const parts = [
    isPointerOnly ? "Paperclip could not use the Git repository of this task and made a new one." : `${new RepositoryUnreadableError(repository, problem).message} Paperclip made a new one with the branches and commits that it could read.`,
    "The files of the task are unchanged.",
    ...lost.length > 0 ? [`Not readable: ${list(lost)}.`] : [],
    ...restarted.map(({ from, to }) => `${from ? `The commits of the branch ${from} could not be read. ` : ""}The work continues on the new branch ${to}, which starts from the project's default branch. A push of it does not change ${from ?? "another branch"}.`),
    ...isPointerOnly ? [] : [`The old Git folder is in ${path.join(folder, "old")}. ${isComplete ? `Paperclip removes it after ${REPLACED_REPOSITORY_DAYS} days, when it prepares a later run.` : "Not everything in it could be read, so it stays there until someone removes it."}`],
  ];
  await say(`[paperclip] ${parts.join(" ")}\n`);
}

async function stopBorrowing(error: RepositoryUnreadableError, source: ServerRepositorySource): Promise<void> {
  const { repository } = error;
  const reads = await readsWithoutBorrowing(repository);
  if (!reads.refs) return await replaceRepository(error, source);
  const aside = await withRepositoryToItself(repository.commonFolder, async () => {
    const list = path.join(repository.commonFolder, "objects", "info", "alternates");
    return await lstat(list) && (await borrowedStores(repository)).length > 0 ? await moveAside(list, !reads.history) : null;
  }, { onWait: say });
  if (aside) await say(`[paperclip] The task's repository was set to read files from outside this company's folders. Its branches do not need them, so Paperclip removed this setting. ${reads.history ? `Paperclip removes the old list after ${REPLACED_REPOSITORY_DAYS} days, when it prepares a later run.` : "Some old commits that no branch uses need them, so the old list stays until someone removes it."}\n`);
}

export async function prepareServerRepository(input: ServerRepositorySource): Promise<void> {
  if (!await hostProcessesRestricted()) return;
  await finishReplacements(input);
  for (let attempt = 1; ; attempt += 1) {
    try {
      await cleanServerRepositories([input.cwd], { onWait: say });
      return;
    } catch (error) {
      if (!(error instanceof RepositoryUnreadableError) || attempt >= REPAIR_ATTEMPTS) throw error;
      if (error.problem === "settings") await rebuildSettings(error.repository, input.repoUrl);
      else if (error.problem === "objects") await stopBorrowing(error, input);
      else if (error.problem === "format" || error.problem === "folder") await replaceRepository(error, input);
      else throw error;
    }
  }
}
