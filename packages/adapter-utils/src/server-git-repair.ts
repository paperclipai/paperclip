import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { hostProcessesRestricted } from "./host-process-policy.js";
import { RepositoryBusyError, repositoryStateFolder, withRepositoryToItself } from "./repository-lock.js";
import { RepositoryRecords, isObjectName, lstat, stampRepository } from "./repository-records.js";
import { formatRepositorySettings, isNetworkAddress, isRepositorySettingsFileDamaged, readRepositorySettingsFile, type RepositorySetting } from "./repository-settings.js";
import {
  RepositoryUnreadableError, borrowedStores, cleanServerRepositories, findServerRepository, prepareSeparateGit, saveFirstCopy, say, withServerGit, writeSettings,
  type ServerRepository,
} from "./server-git.js";

const REPAIR_ATTEMPTS = 4;
const COMMAND = { timeout: 10 * 60_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 } as const;

export type ServerRepositorySource = {
  cwd: string;
  repoUrl: string | null;
};
type Repaired = "repaired" | "changed";

export function run(args: readonly string[], env?: NodeJS.ProcessEnv, input = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", args, { ...COMMAND, env }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

export const git = (folder: string, args: readonly string[], input?: string) => withServerGit({ args: ["-C", folder, ...args] }, (prepared, env) => run(prepared, env, input));
export const succeeds = (work: Promise<unknown>) => work.then(() => true, () => false);

export async function objectNameLength(objects: string): Promise<number> {
  for (const name of await fs.readdir(objects).catch(() => [])) {
    if (!/^[0-9a-f]{2}$/.test(name)) continue;
    const file = (await fs.readdir(path.join(objects, name)).catch(() => [])).find((entry) => /^[0-9a-f]+$/.test(entry));
    if (file) return file.length + 2;
  }
  const pack = (await fs.readdir(path.join(objects, "pack")).catch(() => [])).find((name) => /^pack-[0-9a-f]+\.pack$/.test(name));
  return pack ? pack.length - "pack-.pack".length : 40;
}

export async function moveForGood(file: string): Promise<string> {
  const folder = path.join(repositoryStateFolder("replaced-repositories"), `${Date.now()}-${randomUUID()}`);
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(folder, "keep"), "");
  const aside = path.join(folder, "old");
  await fs.rename(file, aside);
  return aside;
}

export async function rebuildSettings(repository: ServerRepository, repoUrl: string | null): Promise<Repaired> {
  const { commonFolder, gitFolder, top } = repository;
  const isRepaired = await withRepositoryToItself(commonFolder, async () => {
    const damaged: string[] = [];
    for (const file of new Set([path.join(commonFolder, "config"), path.join(commonFolder, "config.worktree"), path.join(gitFolder, "config.worktree")])) {
      if (await lstat(file) && await isRepositorySettingsFileDamaged(file)) damaged.push(file);
    }
    if (damaged.length === 0) return false;
    const isSha256 = await objectNameLength(path.join(commonFolder, "objects")) === 64;
    const hasReftable = await lstat(path.join(commonFolder, "reftable")) !== null;
    const refs = await new RepositoryRecords(commonFolder).refs();
    const tracked = [...refs.keys()].filter((name) => name.startsWith("refs/heads/") && refs.has(name.replace("refs/heads/", "refs/remotes/origin/")));
    const settings: RepositorySetting[] = [
      { key: "core.repositoryformatversion", value: isSha256 || hasReftable ? "1" : "0" },
      { key: "core.bare", value: top ? "false" : "true" },
      { key: "core.logallrefupdates", value: "true" },
      ...top && commonFolder === gitFolder && gitFolder !== path.join(top, ".git") ? [{ key: "core.worktree", value: path.relative(gitFolder, top) }] : [],
      ...isSha256 ? [{ key: "extensions.objectformat", value: "sha256" }] : [],
      ...hasReftable ? [{ key: "extensions.refstorage", value: "reftable" }] : [],
      ...repoUrl ? [{ key: "remote.origin.url", value: repoUrl }, { key: "remote.origin.fetch", value: "+refs/heads/*:refs/remotes/origin/*" },
        ...tracked.flatMap((name) => {
          const key = `branch.${name.slice("refs/heads/".length)}`;
          return [{ key: `${key}.remote`, value: "origin" }, { key: `${key}.merge`, value: name }];
        })] : [],
    ];
    for (const file of damaged) {
      if ((await lstat(file))?.isFile()) await saveFirstCopy(file);
      else await moveForGood(file);
      if (path.basename(file) === "config") await writeSettings(file, formatRepositorySettings(settings), 0o644);
      else await fs.rm(file, { force: true });
    }
    return true;
  }, { onWait: say });
  if (isRepaired) await say("[paperclip] Git could not read the settings of the task's repository. Paperclip wrote them again. Files, branches and commits are unchanged.\n");
  return "repaired";
}

async function readsWithoutBorrowing(repository: ServerRepository): Promise<{ refs: boolean; history: boolean }> {
  const root = repositoryStateFolder("repository-fetches");
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const folder = await fs.mkdtemp(path.join(root, "check-"));
  try {
    const objects = path.join(repository.commonFolder, "objects");
    for (const name of await fs.readdir(objects)) if (name !== "info") await fs.symlink(path.join(objects, name), path.join(folder, name));
    const reads = async (args: readonly string[], input?: string) => {
      const prepared = await prepareSeparateGit({ args }, repository.gitFolder, folder);
      return await run(prepared.args, prepared.env, input);
    };
    const records = new RepositoryRecords(repository.commonFolder);
    const heads = [...await records.heads()].join("\n");
    const refs = await succeeds(reads(["rev-list", "--objects", "--all", "--indexed-objects", "--quiet", "--stdin"], `${heads}\n`));
    const history = [...await records.history()].filter(isObjectName).join("\n");
    return { refs, history: refs && records.isWhole && (!history || await succeeds(reads(["rev-list", "--objects", "--quiet", "--stdin"], `${history}\n`))) };
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}

export async function stopBorrowing(repository: ServerRepository): Promise<Repaired | "needed"> {
  const before = await stampRepository(repository.commonFolder);
  const reads = await readsWithoutBorrowing(repository);
  if (!reads.refs) return "needed";
  const outcome = await withRepositoryToItself(repository.commonFolder, async () => {
    if (await stampRepository(repository.commonFolder) !== before) return "changed";
    if ((await borrowedStores(repository)).length === 0) return "done";
    const list = path.join(repository.commonFolder, "objects", "info", "alternates");
    const withoutList = () => new RepositoryRecords(repository.commonFolder).stamp([], false);
    const beforeMove = await withoutList();
    const aside = await moveForGood(list);
    if (await withoutList() !== beforeMove && !(await readsWithoutBorrowing(repository)).refs) {
      await fs.link(aside, list);
      return "changed";
    }
    return reads.history ? "removed" : "kept";
  }, { onWait: say });
  if (outcome === "changed") return "changed";
  if (outcome !== "done") await say(`[paperclip] The task's repository was set to read files from outside this company's folders. Its branches do not need them, so Paperclip moved this setting to its own folder.${outcome === "kept" ? " Some old commits that no branch uses could not be checked." : ""}\n`);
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
    const settings = await readRepositorySettingsFile(file);
    if (!settings?.some(isLocal)) return false;
    const others = settings.filter((setting) => !isLocal(setting));
    if (!others.some(({ key }) => key === "remote.origin.url")) others.push({ key: "remote.origin.url", value: repoUrl! });
    await saveFirstCopy(file);
    await writeSettings(file, formatRepositorySettings(others), (await fs.lstat(file)).mode);
    return true;
  }, { onWait: say });
  if (isChanged) await say("[paperclip] The remote address of the task's repository was a folder on the server. Paperclip uses the address of the project instead.\n");
}

async function repair({ repository, problem }: RepositoryUnreadableError, input: ServerRepositorySource): Promise<Repaired | "needed"> {
  if (problem === "settings") return await rebuildSettings(repository, input.repoUrl);
  return problem === "objects" ? await stopBorrowing(repository) : "needed";
}

export async function prepareServerRepository(input: ServerRepositorySource): Promise<void> {
  if (!await hostProcessesRestricted()) return;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await cleanServerRepositories([input.cwd], { onWait: say });
      break;
    } catch (error) {
      if (!(error instanceof RepositoryUnreadableError)) throw error;
      const outcome = await repair(error, input);
      if (outcome === "needed") throw error;
      if (attempt >= REPAIR_ATTEMPTS) throw outcome === "changed" ? new RepositoryBusyError(0) : error;
    }
  }
  await useProjectAddress(input);
}
