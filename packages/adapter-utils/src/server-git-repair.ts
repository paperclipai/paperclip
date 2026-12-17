import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { hostProcessesRestricted } from "./host-process-policy.js";
import { RepositoryBusyError, repositoryStateFolder, withRepositoryToItself } from "./repository-lock.js";
import { RepositoryRecords, isObjectName, listSome, lstat, objectFolders, stampRepository } from "./repository-records.js";
import { formatRepositorySettings, isNetworkAddress, isRepositorySettingsFileDamaged, readRepositorySettingsFile, type RepositorySetting } from "./repository-settings.js";
import {
  RepositoryUnreadableError, assertOwnGitFolder, borrowedStores, cleanServerRepositories, findServerRepository, findStores, prepareSeparateGit, saveFirstCopy, say, withServerGit, writeSettings,
  type ServerRepository,
} from "./server-git.js";

const REPAIR_ATTEMPTS = 4;
const MAX_LISTED = 10_000;
const COMMAND = { timeout: 10 * 60_000, killSignal: "SIGKILL", maxBuffer: 512 * 1024 * 1024 } as const;

export type ServerRepositorySource = {
  cwd: string;
  repoUrl: string | null;
};
export type Repaired = "repaired" | "changed";

export function run(args: readonly string[], env?: NodeJS.ProcessEnv, input = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", args, { ...COMMAND, env }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

export const git = (folder: string, args: readonly string[], input?: string) => withServerGit({ args: ["-C", folder, ...args] }, (prepared, env) => run(prepared, env, input));
export const succeeds = (work: Promise<unknown>) => work.then(() => true, (error: { code?: unknown }) => {
  if (typeof error.code !== "number") throw error;
  return false;
});

export async function storedNameLength(repository: ServerRepository): Promise<number | null> {
  for (const store of (await findStores(repository)).stores) {
    const length = await objectNameLength(store);
    if (length !== null) return length;
  }
  return null;
}

async function objectNameLength(objects: string): Promise<number | null> {
  for (const folder of objectFolders(objects)) {
    for await (const name of listSome(folder, MAX_LISTED)) if (/^[0-9a-f]{38}([0-9a-f]{24})?$/.test(name)) return name.length + 2;
  }
  for await (const name of listSome(path.join(objects, "pack"), MAX_LISTED)) if (/^pack-([0-9a-f]{40}|[0-9a-f]{64})\.pack$/.test(name)) return name.length - "pack-.pack".length;
  return null;
}

export async function moveForGood(file: string, isStillWanted: () => Promise<boolean> = async () => true): Promise<string | null> {
  const folder = path.join(repositoryStateFolder("replaced-repositories"), `${Date.now()}-${randomUUID()}`);
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(folder, "keep"), "");
  const aside = path.join(folder, "old");
  if (await isStillWanted()) {
    await fs.rename(file, aside);
    return aside;
  }
  await fs.rm(folder, { recursive: true, force: true });
  return null;
}

async function withCheckFolder<T>(work: (folder: string) => Promise<T>): Promise<T> {
  const root = repositoryStateFolder("repository-fetches");
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const folder = await fs.mkdtemp(path.join(root, "check-"));
  try {
    return await work(folder);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}

async function readRefNames(commonFolder: string, format: readonly RepositorySetting[]): Promise<string[] | null> {
  return await withCheckFolder(async (folder) => {
    await fs.writeFile(path.join(folder, "config"), formatRepositorySettings([...format, { key: "core.bare", value: "true" }]));
    await fs.writeFile(path.join(folder, "HEAD"), "ref: refs/heads/.invalid\n");
    for (const name of ["refs", "packed-refs", "reftable"]) if (await lstat(path.join(commonFolder, name))) await fs.symlink(path.join(commonFolder, name), path.join(folder, name));
    if (!await lstat(path.join(folder, "refs"))) await fs.mkdir(path.join(folder, "refs"));
    const prepared = await prepareSeparateGit({ args: ["for-each-ref", "--format=%(refname)"] }, folder, path.join(commonFolder, "objects"));
    let text = "";
    return await succeeds(run(prepared.args, prepared.env).then((output) => { text = output; })) ? text.split("\n").filter(Boolean) : null;
  });
}

async function describeRepository(repository: ServerRepository, repoUrl: string | null): Promise<{ settings: RepositorySetting[]; isComplete: boolean } | null> {
  const { commonFolder, gitFolder, top } = repository;
  const nameLength = await storedNameLength(repository);
  if (nameLength === null) return null;
  const hasReftable = await lstat(path.join(commonFolder, "reftable")) !== null;
  const format: RepositorySetting[] = [
    { key: "core.repositoryformatversion", value: nameLength === 64 || hasReftable ? "1" : "0" },
    ...nameLength === 64 ? [{ key: "extensions.objectformat", value: "sha256" }] : [],
    ...hasReftable ? [{ key: "extensions.refstorage", value: "reftable" }] : [],
  ];
  const names = new Set(await readRefNames(commonFolder, format));
  if (names.size === 0) return null;
  const records = new RepositoryRecords(commonFolder);
  const isComplete = hasReftable || [...(await records.refs()).keys()].every((name) => names.has(name)) && records.isWhole;
  const tracked = [...names].filter((name) => name.startsWith("refs/heads/") && names.has(name.replace("refs/heads/", "refs/remotes/origin/")));
  const isOrdinary = path.basename(commonFolder) === ".git";
  const isBare = !isOrdinary && (top === null || commonFolder !== gitFolder) && !await lstat(path.join(commonFolder, "index"));
  return { isComplete, settings: [
    ...format,
    { key: "core.bare", value: String(isBare) },
    { key: "core.logallrefupdates", value: "true" },
    ...top && commonFolder === gitFolder && !isOrdinary ? [{ key: "core.worktree", value: path.relative(gitFolder, top) }] : [],
    ...repoUrl ? [{ key: "remote.origin.url", value: repoUrl }, { key: "remote.origin.fetch", value: "+refs/heads/*:refs/remotes/origin/*" },
      ...tracked.flatMap((name) => {
        const key = `branch.${name.slice("refs/heads/".length)}`;
        return [{ key: `${key}.remote`, value: "origin" }, { key: `${key}.merge`, value: name }];
      })] : [],
  ] };
}

export async function rebuildSettings(repository: ServerRepository, repoUrl: string | null): Promise<Repaired | "needed"> {
  const { commonFolder, gitFolder } = repository;
  const config = path.join(commonFolder, "config");
  let isKept = true;
  let isComplete = true;
  const outcome = await withRepositoryToItself(commonFolder, async () => {
    await assertOwnGitFolder(repository);
    const damaged: string[] = [];
    for (const file of new Set([config, path.join(commonFolder, "config.worktree"), path.join(gitFolder, "config.worktree")])) {
      if (await lstat(file) ? await isRepositorySettingsFileDamaged(file) : file === config) damaged.push(file);
    }
    if (damaged.length === 0) return "done";
    const found = damaged.includes(config) ? await describeRepository(repository, repoUrl) : null;
    if (damaged.includes(config) && !found) return "needed";
    isComplete = found?.isComplete ?? true;
    for (const file of damaged) if ((await lstat(file))?.isFile()) isKept = await saveFirstCopy(file) && isKept;
    for (const file of damaged) {
      const stats = await lstat(file);
      if (stats && !stats.isFile()) await moveForGood(file);
      if (file === config) await writeSettings(file, formatRepositorySettings(found!.settings), 0o644);
      else await fs.rm(file, { force: true });
    }
    return "written";
  }, { onWait: say });
  if (outcome === "needed") return "needed";
  if (outcome === "written") await say(`[paperclip] Git could not read the settings of the task's repository. Paperclip wrote them again. Files, branches and commits are unchanged. Other settings that someone added are not in the new file.${
    isComplete ? "" : " Git could not read every branch, so a branch can be without its connection to the remote branch."}${
    isKept ? "" : " The old file was larger than 1 MB, so Paperclip did not keep a copy."}\n`);
  return "repaired";
}

export async function addMissingSettings(repository: ServerRepository, repoUrl: string | null): Promise<void> {
  if (!await lstat(path.join(repository.commonFolder, "config"))) await rebuildSettings(repository, repoUrl);
}

async function readsWithoutBorrowing(repository: ServerRepository): Promise<boolean> {
  if (await lstat(path.join(repository.commonFolder, "reftable"))) return false;
  return await withCheckFolder(async (folder) => {
    const objects = path.join(repository.commonFolder, "objects");
    for (const place of [...objectFolders(objects), path.join(objects, "pack")]) if (await lstat(place)) await fs.symlink(place, path.join(folder, path.basename(place)));
    const reads = async (args: readonly string[], input?: string) => {
      const prepared = await prepareSeparateGit({ args }, repository.gitFolder, folder);
      return await run(prepared.args, prepared.env, input);
    };
    const records = new RepositoryRecords(repository.commonFolder);
    const commits = [...await records.heads(), ...await records.history()].filter(isObjectName).join("\n");
    return await succeeds(reads(["rev-list", "--objects", "--all", "--indexed-objects", "--quiet", "--stdin"], `${commits}\n`)) && records.isWhole;
  });
}

export async function stopBorrowing(repository: ServerRepository): Promise<Repaired | "needed"> {
  const before = await stampRepository(repository.commonFolder);
  if (!await readsWithoutBorrowing(repository)) return "needed";
  const outcome = await withRepositoryToItself(repository.commonFolder, async () => {
    await assertOwnGitFolder(repository);
    if ((await borrowedStores(repository)).length === 0) return "done";
    const list = path.join(repository.commonFolder, "objects", "info", "alternates");
    const isUnchanged = async () => await stampRepository(repository.commonFolder) === before;
    return await isUnchanged() && await moveForGood(list, isUnchanged) ? "moved" : "changed";
  }, { onWait: say });
  if (outcome === "changed") return "changed";
  if (outcome === "moved") await say("[paperclip] The task's repository was set to read files from outside this company's folders. It does not need them, so Paperclip moved this setting to its own folder.\n");
  return "repaired";
}

async function useProjectAddress(input: ServerRepositorySource): Promise<void> {
  const { repoUrl } = input;
  const repository = repoUrl && isNetworkAddress(repoUrl) ? await findServerRepository(input.cwd) : null;
  if (!repository) return;
  const file = path.join(repository.commonFolder, "config");
  const isLocal = ({ key, value }: RepositorySetting) => /^remote\.origin\.(url|pushurl)$/.test(key) && !isNetworkAddress(value);
  if (!(await readRepositorySettingsFile(file))?.some(isLocal)) return;
  const isChanged = await withRepositoryToItself(repository.commonFolder, async () => {
    await assertOwnGitFolder(repository);
    const settings = await readRepositorySettingsFile(file);
    if (!settings?.some(isLocal)) return false;
    const others = settings.filter((setting) => !isLocal(setting));
    if (!others.some(({ key }) => key === "remote.origin.url")) others.push({ key: "remote.origin.url", value: repoUrl! });
    if (!await saveFirstCopy(file)) throw new RepositoryBusyError(0);
    await writeSettings(file, formatRepositorySettings(others), (await fs.lstat(file)).mode);
    return true;
  }, { onWait: say });
  if (isChanged) await say("[paperclip] The remote address of the task's repository was a folder on the server. Paperclip uses the address of the project instead.\n");
}

async function repair({ repository, problem }: RepositoryUnreadableError, input: ServerRepositorySource): Promise<Repaired | "needed"> {
  if (problem === "settings") return await rebuildSettings(repository, input.repoUrl);
  return problem === "objects" ? await stopBorrowing(repository) : "needed";
}

export async function prepareServerRepository(input: ServerRepositorySource, replace?: (error: RepositoryUnreadableError) => Promise<Repaired>): Promise<void> {
  if (!await hostProcessesRestricted()) return;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await cleanServerRepositories([input.cwd], { onWait: say });
      break;
    } catch (error) {
      if (!(error instanceof RepositoryUnreadableError)) throw error;
      let outcome = await repair(error, input);
      if (outcome === "needed" && replace) outcome = await replace(error);
      if (outcome === "needed") throw error;
      if (attempt >= REPAIR_ATTEMPTS) throw outcome === "changed" ? new RepositoryBusyError(0) : error;
    }
  }
  const repository = await findServerRepository(input.cwd);
  if (repository) await addMissingSettings(repository, input.repoUrl);
  await useProjectAddress(input);
}
