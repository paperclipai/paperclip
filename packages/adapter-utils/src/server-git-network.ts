import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { hostProcessesRestricted } from "./host-process-policy.js";
import { RepositoryRecords, lstat, readLimited } from "./repository-records.js";
import { RepositoryBusyError, repositoryStateFolder, withRepositoriesInUse, type RepositoryLockOptions } from "./repository-lock.js";
import { formatRepositorySettings } from "./repository-settings.js";
import { assertOwnGitFolder, duringChecks, noticeMissingFolder, plainRepositorySettings, prepareSeparateGit, replaceLockedFile, serverRepositoryFor, withServerGit, type ServerGitInput, type ServerRepository } from "./server-git.js";

const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;
const APPLY_DELAYS_MS = [100, 200, 400, 800, 1_500];
const isTakenNow = (error: unknown) => /: File exists|but expected|reference already exists/.test((error as { stderr?: string }).stderr ?? "");
export const LEFT_SHALLOW_LOCK_MS = 11 * 60_000;
const MAX_SHALLOW_BYTES = 8 * 1024 * 1024;
const NOT_FOR_A_SEPARATE_FOLDER = /^(core\.(bare|worktree|repositoryformatversion|sparsecheckout|sparsecheckoutcone|splitindex|untrackedcache)|extensions\.(refstorage|worktreeconfig|relativeworktrees)|gc\..+|maintenance\..+|submodule\..+)$/;

type Refs = Map<string, { commit: string; target: string }>;

function readGit(args: string[], env: NodeJS.ProcessEnv | undefined, cwd: string, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", args, { cwd, env: { ...env ?? process.env, LC_ALL: "C" }, timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 128 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve(stdout);
    });
    if (input !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    }
  });
}

const LIST_REFS = ["for-each-ref", "--format=%(refname) %(objectname) %(symref)"];
const parseRefs = (text: string): Refs => new Map(text.split("\n").filter(Boolean).map((line) => {
  const [name, commit, target] = line.split(" ");
  return [name!, { commit: commit!, target: target ?? "" }];
}));

async function removeAbandoned(root: string): Promise<void> {
  for (const name of await fs.readdir(root)) {
    const folder = path.join(root, name);
    const stats = await fs.lstat(folder).catch(() => null);
    if (stats && Date.now() - stats.mtimeMs > ABANDONED_AFTER_MS) await fs.rm(folder, { recursive: true, force: true });
  }
}

async function makeSeparateFolder(repository: ServerRepository, refs: Refs): Promise<string> {
  const root = repositoryStateFolder("repository-fetches");
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await removeAbandoned(root);
  const folder = await fs.mkdtemp(path.join(root, "fetch-"));
  const settings = (await duringChecks(() => plainRepositorySettings(repository))).filter(({ key }) => !NOT_FOR_A_SEPARATE_FOLDER.test(key));
  const version = settings.some(({ key }) => key.startsWith("extensions.")) ? "1" : "0";
  await fs.mkdir(path.join(folder, "refs"));
  await fs.writeFile(path.join(folder, "HEAD"), "ref: refs/heads/paperclip-unused\n");
  await fs.writeFile(path.join(folder, "config"), formatRepositorySettings([
    { key: "core.repositoryformatversion", value: version }, { key: "core.bare", value: "true" },
    ...settings, { key: "gc.auto", value: "0" }, { key: "maintenance.auto", value: "false" },
  ]));
  const plainRefs = [...refs].filter(([, { target }]) => target === "").sort(([left], [right]) => left < right ? -1 : 1);
  await fs.writeFile(path.join(folder, "packed-refs"), `# pack-refs with: sorted \n${plainRefs.map(([name, { commit }]) => `${commit} ${name}\n`).join("")}`);
  for (const [name, { target }] of refs) {
    if (!target) continue;
    await fs.mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await fs.writeFile(path.join(folder, name), `ref: ${target}\n`);
  }
  await fs.copyFile(path.join(repository.commonFolder, "shallow"), path.join(folder, "shallow")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  return folder;
}

async function readShallow(file: string): Promise<string> {
  if (!await lstat(file)) return "";
  const text = await readLimited(file, MAX_SHALLOW_BYTES);
  if (text === null) throw new Error("The list of shallow commits of this repository is too large or is not a file.");
  return text;
}

async function listRefs(repository: ServerRepository, directory: string, options: RepositoryLockOptions): Promise<Refs | null> {
  if (!await new RepositoryRecords(repository.commonFolder).hasUsualSize()) return null;
  return parseRefs(await withServerGit({ args: ["-C", directory, ...LIST_REFS] }, (args, env) => readGit(args, env, directory), options));
}

async function applyShallow(repository: ServerRepository, before: string, folder: string): Promise<void> {
  const after = await readShallow(path.join(folder, "shallow"));
  if (after === before) return;
  const file = path.join(repository.commonFolder, "shallow");
  await replaceLockedFile(file, 0o644, async () => {
    const lines = (text: string) => new Set(text.split("\n").filter(Boolean));
    const [earlier, later, current] = [before, after, await readShallow(file)].map(lines) as [Set<string>, Set<string>, Set<string>];
    const merged = [...new Set([...[...current].filter((line) => later.has(line) || !earlier.has(line)), ...[...later].filter((line) => !earlier.has(line))])].sort();
    return merged.length > 0 ? merged.map((line) => `${line}\n`).join("") : null;
  }, LEFT_SHALLOW_LOCK_MS);
}

async function checkedOutBranches(repository: ServerRepository, directory: string, options: RepositoryLockOptions): Promise<Set<string>> {
  const list = await withServerGit({ args: ["-C", directory, "worktree", "list", "--porcelain"] }, (args, env) => readGit(args, env, directory), options);
  const found = new Set([...list.matchAll(/^branch (refs\/heads\/.+)$/gm)].map((match) => match[1]!));
  for (const folder of await new RepositoryRecords(repository.commonFolder).gitFolders()) {
    for (const name of ["rebase-merge/head-name", "rebase-apply/head-name", "rebase-merge/update-refs", "BISECT_START"]) {
      for (const line of (await readLimited(path.join(folder, name), MAX_SHALLOW_BYTES))?.split("\n").filter(Boolean) ?? []) found.add(name === "BISECT_START" ? `refs/heads/${line}` : line);
    }
  }
  return found;
}

async function assertNoCheckedOutBranchMoves(repository: ServerRepository, directory: string, before: Refs, after: Refs, options: RepositoryLockOptions): Promise<void> {
  const moved = [...new Set([...before.keys(), ...after.keys()])].filter((name) => name.startsWith("refs/heads/") && (before.get(name)?.commit !== after.get(name)?.commit || before.get(name)?.target !== after.get(name)?.target));
  if (moved.length === 0) return;
  const checkedOut = await checkedOutBranches(repository, directory, options);
  const branch = moved.find((name) => checkedOut.has(name));
  if (!branch) return;
  const stderr = `fatal: refusing to fetch into branch '${branch}', because it is checked out\n`;
  throw Object.assign(new Error(`Command failed: git fetch\n${stderr}`), { code: 128, stdout: "", stderr });
}

async function applyRefs(directory: string, before: Refs, after: Refs, options: RepositoryLockOptions): Promise<void> {
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((name) => before.get(name)?.commit !== after.get(name)?.commit || before.get(name)?.target !== after.get(name)?.target);
  if (changed.length === 0) return;
  const inRepository = (args: string[], input?: string) => withServerGit({ args: ["-C", directory, ...args] }, (prepared, env) => readGit(prepared, env, directory, input), options);
  const plain = changed.filter((name) => !before.get(name)?.target && !after.get(name)?.target);
  const contains = async (later: string, earlier: string) => await inRepository(["merge-base", "--is-ancestor", earlier, later]).then(() => true, (error: { code?: unknown }) => {
    if (error.code === 1) return false;
    throw error;
  });
  const startedAt = Date.now();
  let current = before;
  for (let attempt = 1; ; attempt += 1) {
    if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, APPLY_DELAYS_MS[attempt - 2]));
    if (attempt > 1) current = parseRefs(await inRepository(LIST_REFS));
    const deleted: string[] = [];
    const written: string[] = [];
    for (const name of plain) {
      const now = current.get(name);
      const next = after.get(name)?.commit;
      if (now?.target || now?.commit === next) continue;
      const isUnchanged = now?.commit === before.get(name)?.commit;
      if (!next) {
        if (isUnchanged) deleted.push(name);
      } else if (isUnchanged || !now || await contains(next, now.commit)) written.push(name);
      else if (!await contains(now.commit, next)) throw new RepositoryBusyError(Date.now() - startedAt);
    }
    const none = "0".repeat([...after.values(), ...before.values()][0]!.commit.length);
    try {
      if (deleted.length > 0) await inRepository(["update-ref", "--stdin", "-z"], deleted.map((name) => `delete ${name}\0${current.get(name)!.commit}\0`).join(""));
      if (written.length > 0) await inRepository(["update-ref", "-m", "fetch", "--stdin", "-z"], written.map((name) => `update ${name}\0${after.get(name)!.commit}\0${current.get(name)?.commit ?? none}\0`).join(""));
      break;
    } catch (error) {
      if (!isTakenNow(error)) throw error;
      if (attempt > APPLY_DELAYS_MS.length) throw new RepositoryBusyError(Date.now() - startedAt);
    }
  }
  for (const name of changed) {
    const target = after.get(name)?.target;
    if (current.get(name)?.target !== before.get(name)?.target) continue;
    const args = target ? ["symbolic-ref", name, target] : before.get(name)?.target ? ["symbolic-ref", "--delete", name] : null;
    if (args) await inRepository(args).catch((error: unknown) => {
      if (isTakenNow(error)) throw new RepositoryBusyError(Date.now() - startedAt);
      throw error;
    });
  }
}

export async function withServerGitNetwork<T>(
  input: ServerGitInput,
  runGit: (args: string[], env: NodeJS.ProcessEnv | undefined) => Promise<T>,
  options: RepositoryLockOptions = {},
): Promise<T> {
  const isRestricted = await hostProcessesRestricted();
  const run = noticeMissingFolder(input, isRestricted, runGit);
  if (!isRestricted) return await run([...input.args], input.env);
  const { repository, directory } = await serverRepositoryFor(input);
  if (!repository) return await withServerGit(input, run, options);
  const before = await listRefs(repository, directory, options);
  if (!before) return await withServerGit(input, run, options);
  const folder = await makeSeparateFolder(repository, before);
  try {
    const shallow = await readShallow(path.join(folder, "shallow"));
    const prepared = await prepareSeparateGit(input, folder, path.join(repository.commonFolder, "objects"));
    const result = await run(prepared.args, prepared.env);
    const after = parseRefs(await readGit([...LIST_REFS], prepared.env, directory));
    await withRepositoriesInUse([repository.commonFolder], async () => {
      await duringChecks(() => assertOwnGitFolder(repository));
      await assertNoCheckedOutBranchMoves(repository, directory, before, after, options);
      await applyShallow(repository, shallow, folder);
      await applyRefs(directory, before, after, options);
    }, options);
    return result;
  } finally {
    await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}
