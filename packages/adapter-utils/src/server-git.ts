import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs, type BigIntStats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostProcessesRestricted } from "./host-process-policy.js";
import { RepositoryBusyError, isRepositoryInUseHere, repositoryStateFolder, withRepositoriesInUse, withRepositoryToItself, type RepositoryLockOptions } from "./repository-lock.js";
import { formatRepositorySettings, isPlainRepositorySetting, isRepositorySettingsFileDamaged, readRepositorySettingsFile, type RepositorySetting } from "./repository-settings.js";
import { resolvePaperclipInstanceRootForAdapter } from "./server-utils.js";

export const REPOSITORY_UNREADABLE_CODE = "workspace_repository_unreadable";
export const SAVED_SETTINGS_DAYS = 30;

const PROBLEMS = {
  settings: "Git cannot read its settings",
  format: "its format is newer than Paperclip's Git",
  folder: "its Git folder is outside this company's folders",
  objects: "it borrows files from outside this company's folders",
  location: "its settings are outside Paperclip's folders",
  submodules: "it has too many submodules",
} as const;
export type RepositoryProblem = keyof typeof PROBLEMS;

export class RepositoryUnreadableError extends Error {
  readonly code = REPOSITORY_UNREADABLE_CODE;
  constructor(readonly repository: ServerRepository, readonly problem: RepositoryProblem) {
    super(`Paperclip cannot use this task's Git repository, because ${PROBLEMS[problem]}.`);
    this.name = "RepositoryUnreadableError";
  }
}

export function throwIfRepositoryUnavailable(error: unknown): void {
  if (error instanceof RepositoryBusyError || error instanceof RepositoryUnreadableError) throw error;
}

export function ifGitFails<T>(fallback: () => T): (error: unknown) => T {
  return (error) => {
    throwIfRepositoryUnavailable(error);
    return fallback();
  };
}

export type ServerRepository = { top: string | null; gitFolder: string; commonFolder: string };
type Override = readonly [key: string, value: string];
type Verdict = "keep" | "remove" | readonly Override[];
type Notice = (message: string) => void | Promise<void>;

const notices = new AsyncLocalStorage<Notice>();
const OPTIONS_WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"]);
const NO_REPOSITORY_COMMANDS = new Set(["clone", "init", "check-ref-format", "version", ""]);
const LOOKS_INTO_SUBMODULES = new Set(["status", "diff", "diff-files", "diff-index", "add", "commit", "stash", "checkout", "switch", "restore", "reset", "read-tree", "worktree", "submodule", "describe"]);
const TEXT_MERGE = "git merge-file --marker-size=%L -L %X -L %S -L %Y %A %O %B";
const ALWAYS_KNOWN_EXTENSIONS = /^extensions\.(noop|noop-v1|preciousobjects|partialclone|worktreeconfig|objectformat)$/;
const MAX_SUBMODULES = 500;
const MAX_REMEMBERED = 2_000;
const CLEANING_ATTEMPTS = 3;

const FIXED_OVERRIDES: readonly Override[] = [
  ["core.fsmonitor", "false"], ["core.hooksPath", os.devNull], ["commit.gpgSign", "false"], ["tag.gpgSign", "false"], ["push.gpgSign", "false"],
  ["log.showSignature", "false"], ["merge.verifySignatures", "false"], ["submodule.recurse", "false"], ["fetch.recurseSubmodules", "false"],
  ["credential.helper", ""],
  ["filter.lfs.clean", ""], ["filter.lfs.smudge", ""], ["filter.lfs.process", ""], ["filter.lfs.required", "false"],
];

const HARMLESS_SETTINGS = [
  /^(alias|color|advice|status|column|blame|format|grep|stash|i18n|versionsort|help|log|gui|rerere|worktree|rebase|pull|push|fetch|gc|maintenance|pack|index|init|branch|user|author|committer)\.[a-z]+$/,
  /^alias\..+$/,
  /^diff\.(algorithm|renames|renamelimit|mnemonicprefix|noprefix|colormoved|colormovedws|context|interhunkcontext|indentheuristic|submodule|wordregex|ignoresubmodules|statgraphwidth|suppressblankempty|relative|orderfile)$/,
  /^diff\..+\.(binary|xfuncname|funcname|wordregex|cachetextconv|algorithm)$/,
  /^merge\.(.+\.(name|recursive)|log|renames|renamelimit|directoryrenames|stat|branchdesc|suppressdest|tool|guitool)$/,
  /^filter\..+\.required$/,
  /^credential\.(.+\.)?(username|usehttppath)$/,
  /^http\.(.+\.)?(postbuffer|version|lowspeedlimit|lowspeedtime|maxrequests|minsessions)$/,
  /^core\.(excludesfile|attributesfile|notesref|packedgitwindowsize|packedgitlimit|fsync|fsyncmethod|fsyncobjectfiles|createobject|warnambiguousrefs|checkroundtripencoding|restrictinheritedhandles|unsetenvvars|packedrefstimeout|filesreflocktimeout|protecthfs|protectntfs)$/,
  /^(transfer|receive|fetch)\.(fsckobjects|unpacklimit)$/,
  /^(extensions|protocol|safe|hook)\..+$/,
];

const NEVER_USED = /^(gc\.(recentobjectshook|repackfilter|repackfilterto)|fetch\.bundleuri|init\.templatedir)$/;

const OVERRIDDEN_EXACTLY: ReadonlyArray<readonly [RegExp, string | null]> = [
  [/^core\.(fsmonitor|hookspath)$/, null],
  [/^core\.(sshcommand|pager|editor|askpass|gitproxy)$/, null],
  [/^(sequence\.editor|ssh\.variant|user\.signingkey|commit\.gpgsign|tag\.gpgsign|push\.gpgsign|log\.showsignature|merge\.verifysignatures|submodule\.recurse|fetch\.recursesubmodules)$/, null],
  [/^gpg\.((.+\.)?program|ssh\.defaultkeycommand)$/, os.devNull],
  [/^gpg\..+$/, null],
  [/^credential\.(.+\.)?helper$/, null],
  [/^http\.(.+\.)?proxy$/, ""],
  [/^remote\..+\.proxy$/, ""],
  [/^http\.(.+\.)?sslverify$/, "true"],
  [/^http\.(.+\.)?(extraheader|cookiefile)$/, ""],
  [/^http\.(.+\.)?savecookies$/, "false"],
  [/^filter\..+\.(clean|smudge|process)$/, ""],
  [/^merge\..+\.driver$/, TEXT_MERGE],
];

const ABOUT_LOCATIONS = /^(remote\..+\.(url|pushurl)|submodule\..+\.url)$/;

function keepsSameHost({ key, value }: RepositorySetting): boolean {
  const found = /^url\.https:\/\/([A-Za-z0-9.-]+)\/\.(insteadof|pushinsteadof)$/.exec(key);
  return found !== null && [`git@${found[1]}:`, `ssh://git@${found[1]}/`].includes(value);
}

function replacementFor(setting: RepositorySetting): Verdict {
  const { key, value } = setting;
  if (NEVER_USED.test(key)) return "remove";
  if (/^hook\..+\.command$/.test(key)) return [[key.replace(/\.command$/, ".enabled"), "false"]];
  if (/^submodule\..+\.update$/.test(key)) return value.startsWith("!") ? [[key, "checkout"]] : "keep";
  for (const [pattern, replacement] of OVERRIDDEN_EXACTLY) {
    if (!pattern.test(key)) continue;
    const overrides: Override[] = replacement === null ? [] : [[key, replacement]];
    const filter = /^(filter\..+)\.(clean|smudge|process)$/.exec(key);
    if (filter) overrides.push([`${filter[1]}.required`, "false"]);
    return overrides;
  }
  if (ABOUT_LOCATIONS.test(key) || keepsSameHost(setting) || isPlainRepositorySetting(setting)) return "keep";
  return HARMLESS_SETTINGS.some((pattern) => pattern.test(key)) ? "keep" : "remove";
}

function judge(setting: RepositorySetting): Verdict {
  const verdict = replacementFor(setting);
  return typeof verdict !== "string" && verdict.some(([key]) => key.includes("=")) ? "remove" : verdict;
}

export function maskRepositorySetting(key: string): string {
  const first = key.indexOf(".");
  const last = key.lastIndexOf(".");
  return first === last ? key : `${key.slice(0, first)}.<…>.${key.slice(last + 1)}`;
}

function contains(root: string, entry: string): boolean {
  const relative = path.relative(root, entry);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function readPointer(file: string): Promise<string | null> {
  const stats = await fs.stat(file).catch(() => null);
  if (!stats?.isFile() || stats.size > 8 * 1024) return null;
  return (await fs.readFile(file, "utf8").catch(() => "")).replace(/[\r\n]+$/, "") || null;
}

async function repositoryAt(gitFolder: string, top: string | null): Promise<ServerRepository | null> {
  const actual = await fs.realpath(gitFolder).catch(() => null);
  if (!actual || !await fs.lstat(path.join(actual, "HEAD")).catch(() => null)) return null;
  const pointer = await readPointer(path.join(actual, "commondir"));
  const commonFolder = pointer ? await fs.realpath(path.resolve(actual, pointer)).catch(() => null) : actual;
  if (!commonFolder || !await fs.lstat(path.join(commonFolder, "objects")).catch(() => null)) return null;
  return { top, gitFolder: actual, commonFolder };
}

export async function findServerRepository(directory: string): Promise<ServerRepository | null> {
  let current = await fs.realpath(directory).catch(() => null);
  while (current) {
    const marker = path.join(current, ".git");
    const stats = await fs.stat(marker).catch(() => null);
    const pointer = stats?.isFile() ? await readPointer(marker) : null;
    const found = stats?.isDirectory() ? await repositoryAt(marker, current)
      : pointer?.startsWith("gitdir: ") ? await repositoryAt(path.resolve(current, pointer.slice(8)), current)
        : await repositoryAt(current, null);
    if (found) return found;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

type AgentCompanyLookup = (agentId: string) => Promise<string | null>;
let lookUpAgentCompany: AgentCompanyLookup | null = null;

export function setAgentCompanyLookup(next: AgentCompanyLookup | null): () => void {
  const previous = lookUpAgentCompany;
  lookUpAgentCompany = next;
  return () => { lookUpAgentCompany = previous; };
}

export async function companyOfFolder(folder: string): Promise<string | null> {
  const root = await fs.realpath(resolvePaperclipInstanceRootForAdapter()).catch(() => null);
  if (!root || !contains(root, folder)) return null;
  const [kind, owner] = path.relative(root, folder).split(path.sep);
  if (kind !== "workspaces" || !owner) return owner ?? null;
  return await lookUpAgentCompany?.(owner) ?? owner;
}

async function assertOwnGitFolder(repository: ServerRepository): Promise<void> {
  if (!repository.top) return;
  const root = await fs.realpath(resolvePaperclipInstanceRootForAdapter()).catch(() => null);
  if (!root || !contains(root, repository.top)) return;
  const company = await companyOfFolder(repository.top);
  for (const folder of [repository.gitFolder, repository.commonFolder]) {
    if (contains(repository.top, folder)) continue;
    if (!contains(root, folder) || await companyOfFolder(folder) !== company) throw new RepositoryUnreadableError(repository, "folder");
  }
}

const MAX_STORE_LIST_BYTES = 64 * 1024;

export async function borrowedStores(repository: ServerRepository): Promise<string[]> {
  if (!repository.top) return [];
  const root = await fs.realpath(resolvePaperclipInstanceRootForAdapter()).catch(() => null);
  if (!root || !contains(root, repository.top)) return [];
  const company = await companyOfFolder(repository.top);
  const outside: string[] = [];
  const stores = [path.join(repository.commonFolder, "objects")];
  for (const store of stores) {
    const list = path.join(store, "info", "alternates");
    const stats = await fs.stat(list).catch(() => null);
    if (!stats) continue;
    if (!stats.isFile() || stats.size > MAX_STORE_LIST_BYTES) {
      outside.push(list);
      continue;
    }
    for (const line of (await fs.readFile(list, "utf8")).split("\n")) {
      if (!line || line.startsWith("#")) continue;
      const folder = line.startsWith('"') ? null : await fs.realpath(path.resolve(store, line)).catch(() => undefined);
      if (folder === undefined) continue;
      if (folder === null || !contains(root, folder) || await companyOfFolder(folder) !== company) outside.push(line);
      else if (!stores.includes(folder)) stores.push(folder);
    }
  }
  return outside;
}

async function assertOwnObjects(repository: ServerRepository): Promise<void> {
  if ((await borrowedStores(repository)).length > 0) throw new RepositoryUnreadableError(repository, "objects");
}

type Remembered<T> = { stamp: string; value: T };
const rememberedSettings = new Map<string, Remembered<RepositorySetting[]>>();
const rememberedSubmodules = new Map<string, Remembered<string[]>>();

const stampOf = (stats: BigIntStats) => [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(":");
function remember<T>(memory: Map<string, Remembered<T>>, file: string, entry: Remembered<T>): T {
  memory.delete(file);
  memory.set(file, entry);
  if (memory.size > MAX_REMEMBERED) memory.delete(memory.keys().next().value!);
  return entry.value;
}

async function readSettings(repository: ServerRepository, file: string): Promise<RepositorySetting[]> {
  const stats = await fs.lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  if (!stats) return [];
  const stamp = stampOf(stats);
  const known = rememberedSettings.get(file);
  if (known?.stamp === stamp) return known.value;
  const settings = stats.isFile() ? await readRepositorySettingsFile(file) : null;
  if (!settings) throw await isRepositorySettingsFileDamaged(file) ? new RepositoryUnreadableError(repository, "settings") : new RepositoryBusyError(0);
  const isRecent = BigInt(Date.now()) * 1_000_000n - stats.mtimeNs < 2_000_000_000n;
  return isRecent ? settings : remember(rememberedSettings, file, { stamp, value: settings });
}

const settingsFiles = (repository: ServerRepository) => [...new Set([
  path.join(repository.commonFolder, "config"), path.join(repository.commonFolder, "config.worktree"), path.join(repository.gitFolder, "config.worktree"),
])];

async function isOwnWorkingFolder(repository: ServerRepository, value: string): Promise<boolean> {
  const folder = path.resolve(repository.gitFolder, value);
  const actual = await fs.realpath(folder).catch(() => null);
  const found = actual ? await findServerRepository(actual) : null;
  return found !== null && found.top === actual && found.gitFolder === repository.gitFolder;
}

async function sortSettings(repository: ServerRepository, settings: readonly RepositorySetting[]) {
  const overrides: Override[] = [];
  const removed: RepositorySetting[] = [];
  for (const setting of settings) {
    const verdict = setting.key === "core.worktree" ? await isOwnWorkingFolder(repository, setting.value) ? "keep" : "remove" : judge(setting);
    if (verdict === "remove") removed.push(setting);
    else if (verdict !== "keep") overrides.push(...verdict);
  }
  return { overrides, removed };
}

export async function saveFirstCopy(file: string): Promise<void> {
  const root = repositoryStateFolder("saved-repository-settings");
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  for (const name of await fs.readdir(root)) {
    const stats = await fs.lstat(path.join(root, name)).catch(() => null);
    if (stats && Date.now() - stats.mtimeMs > SAVED_SETTINGS_DAYS * 24 * 60 * 60 * 1000) await fs.rm(path.join(root, name), { force: true });
  }
  await fs.writeFile(path.join(root, createHash("sha256").update(file).digest("hex")), await fs.readFile(file), { flag: "wx", mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
}

export async function writeSettings(file: string, text: string, mode: number): Promise<void> {
  const lock = `${file}.lock`;
  const startedAt = Date.now();
  for (;;) {
    const handle = await fs.open(lock, "wx", mode & 0o777).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return null;
      throw error;
    });
    if (!handle) {
      if (Date.now() - startedAt > 3_000) throw new RepositoryBusyError(Date.now() - startedAt);
      await new Promise((resolve) => setTimeout(resolve, 50));
      continue;
    }
    try {
      await handle.writeFile(text);
      await handle.close();
      await fs.rename(lock, file);
      return;
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.rm(lock, { force: true });
      throw error;
    }
  }
}

async function cleanRepository(repository: ServerRepository, options: RepositoryLockOptions): Promise<void> {
  if (isRepositoryInUseHere(repository.commonFolder)) throw new RepositoryBusyError(0);
  const root = await fs.realpath(resolvePaperclipInstanceRootForAdapter()).catch(() => null);
  if (!root || !contains(root, repository.commonFolder)) throw new RepositoryUnreadableError(repository, "location");
  const names = await withRepositoryToItself(repository.commonFolder, async () => {
    const changed: string[] = [];
    for (const file of settingsFiles(repository)) {
      rememberedSettings.delete(file);
      const settings = await readSettings(repository, file);
      const { removed } = await sortSettings(repository, settings);
      if (removed.length === 0) continue;
      try {
        await saveFirstCopy(file);
        await writeSettings(file, formatRepositorySettings(settings.filter((setting) => !removed.includes(setting))), (await fs.lstat(file)).mode);
      } catch (error) {
        if (error instanceof RepositoryBusyError) throw error;
        throw Object.assign(new RepositoryBusyError(0), { cause: error });
      }
      changed.push(...removed.map(({ key }) => maskRepositorySetting(key)));
    }
    return [...new Set(changed)];
  }, options);
  if (names.length === 0) return;
  await say(`[paperclip] Paperclip does not use these Git settings from the task's repository and removed them from its own copy: ${names.slice(0, 20).join(", ")}${names.length > 20 ? ` and ${names.length - 20} more` : ""}.\n`);
}

export async function say(message: string): Promise<void> {
  const notice = notices.getStore();
  if (notice) await notice(message);
  else console.warn(message.trimEnd());
}

export function withRepositoryNotices<T>(notice: Notice, work: () => Promise<T>): Promise<T> {
  return notices.run(notice, work);
}

const toArguments = (overrides: readonly Override[]) => overrides.flatMap(([key, value]) => ["-c", `${key}=${value}`]);

function withOverrides(overrides: readonly Override[], args: readonly string[], env: NodeJS.ProcessEnv): { args: string[]; env: NodeJS.ProcessEnv } {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  if (!Number.isInteger(count) || count <= 0) return { args: [...toArguments(overrides), ...args], env };
  const given = Array.from({ length: count }, (_, index) => [env[`GIT_CONFIG_KEY_${index}`] ?? "", env[`GIT_CONFIG_VALUE_${index}`] ?? ""] as const);
  const settings = [...overrides, ...given].flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]]);
  return { args: [...args], env: { ...env, ...Object.fromEntries(settings), GIT_CONFIG_COUNT: String(overrides.length + count) } };
}

async function serverEnvironment(given: NodeJS.ProcessEnv | undefined, repository: ServerRepository | null, directory: string): Promise<NodeJS.ProcessEnv> {
  const env = { ...given ?? process.env };
  for (const name of ["GIT_CONFIG_SYSTEM", "GIT_EXTERNAL_DIFF", "GIT_PROXY_COMMAND", "GIT_TEMPLATE_DIR", "GIT_EXEC_PATH"]) delete env[name];
  return Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_ALLOW_PROTOCOL: "https:http:ssh:file",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_EDITOR: ":", GIT_SEQUENCE_EDITOR: ":", GIT_PAGER: "cat",
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || "ssh",
    GIT_CEILING_DIRECTORIES: path.dirname(repository?.top ?? repository?.gitFolder ?? await fs.realpath(directory).catch(() => path.resolve(directory))),
  });
}

function splitArguments(args: readonly string[], cwd: string) {
  let index = 0;
  let directory = cwd;
  let gitFolder: string | null = null;
  for (; index < args.length && args[index]!.startsWith("-"); index += 1) {
    const option = args[index]!;
    const value = OPTIONS_WITH_VALUE.has(option) ? args[index += 1] : undefined;
    if (option === "-C" && value !== undefined) directory = path.resolve(directory, value);
    else if (option === "--git-dir" && value !== undefined) gitFolder = value;
    else if (option.startsWith("--git-dir=")) gitFolder = option.slice("--git-dir=".length);
  }
  return { command: args[index] ?? "", directory, gitFolder: gitFolder === null ? null : path.resolve(directory, gitFolder) };
}

async function listSubmodules(repository: ServerRepository, env: NodeJS.ProcessEnv, overrides: readonly string[]): Promise<string[]> {
  if (!repository.top) return [];
  const index = path.join(repository.gitFolder, "index");
  const stats = await fs.lstat(index, { bigint: true }).catch(() => null);
  if (!stats) return [];
  const stamp = stampOf(stats);
  const known = rememberedSubmodules.get(index);
  if (known?.stamp === stamp) return known.value;
  const output = await new Promise<string>((resolve, reject) => {
    execFile("git", [...overrides, "ls-files", "--stage", "-z"], { cwd: repository.top!, env, timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 512 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout));
  }).catch(() => null);
  if (output === null) return [];
  const folders = output.split("\0").filter((record) => record.startsWith("160000 ")).map((record) => path.join(repository.top!, record.slice(record.indexOf("\t") + 1)));
  return remember(rememberedSubmodules, index, { stamp, value: folders });
}

const formatIsKnown = new Map<string, boolean>();

async function assertKnownFormat(repository: ServerRepository, settings: readonly RepositorySetting[]): Promise<void> {
  const extensions = settings.filter(({ key }) => key.startsWith("extensions.") && !ALWAYS_KNOWN_EXTENSIONS.test(key)).map(({ key }) => key).sort().join(" ");
  if (!extensions) return;
  let isKnown = formatIsKnown.get(extensions);
  if (isKnown === undefined) {
    isKnown = await new Promise<boolean>((resolve) => {
      execFile("git", ["rev-parse", "--git-dir"], { cwd: repository.top ?? repository.gitFolder, timeout: 30_000, killSignal: "SIGKILL", env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_DIR: repository.gitFolder, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, LC_ALL: "C",
      } }, (error, _stdout, stderr) => resolve(!error || !/unknown repository extension|repo version/i.test(stderr)));
    });
    formatIsKnown.set(extensions, isKnown);
  }
  if (!isKnown) throw new RepositoryUnreadableError(repository, "format");
}

async function settingsOverrides(repository: ServerRepository) {
  const overrides: Override[] = [];
  let mustClean = false;
  for (const file of settingsFiles(repository)) {
    const settings = await readSettings(repository, file);
    await assertKnownFormat(repository, settings);
    const sorted = await sortSettings(repository, settings);
    overrides.push(...sorted.overrides);
    mustClean ||= sorted.removed.length > 0;
  }
  return { overrides, mustClean };
}

async function withSubmodules(repository: ServerRepository, env: NodeJS.ProcessEnv): Promise<ServerRepository[]> {
  const found = new Map([[repository.gitFolder, repository]]);
  for (const current of found.values()) {
    const { overrides } = await settingsOverrides(current);
    for (const folder of await listSubmodules(current, env, toArguments([...FIXED_OVERRIDES, ...overrides]))) {
      const actual = await fs.realpath(folder).catch(() => null);
      const nested = actual ? await findServerRepository(actual) : null;
      if (!nested || nested.top !== actual) continue;
      if (found.size >= MAX_SUBMODULES) throw new RepositoryUnreadableError(repository, "submodules");
      found.set(nested.gitFolder, nested);
    }
  }
  return [...found.values()];
}

export async function cleanServerRepositories(folders: readonly string[], options: RepositoryLockOptions = {}): Promise<string[]> {
  const commonFolders: string[] = [];
  for (const folder of folders) {
    const repository = await findServerRepository(folder);
    if (!repository) continue;
    await assertOwnGitFolder(repository);
    await assertOwnObjects(repository);
    if ((await settingsOverrides(repository)).mustClean) await cleanRepository(repository, options);
    commonFolders.push(repository.commonFolder);
  }
  return commonFolders;
}

export const HOLD_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];

async function holdServerRepositories<T>(folders: readonly string[], work: () => Promise<T>, options: RepositoryLockOptions): Promise<{ value: T } | null> {
  const repositories = new Map<string, ServerRepository>();
  for (const folder of folders) {
    const repository = await findServerRepository(folder);
    if (!repository) continue;
    await assertOwnGitFolder(repository);
    for (const current of await withSubmodules(repository, await serverEnvironment(undefined, repository, folder))) repositories.set(current.gitFolder, current);
  }
  const isClean = async (repository: ServerRepository) => {
    await assertOwnObjects(repository);
    return !(await settingsOverrides(repository)).mustClean;
  };
  for (const repository of repositories.values()) {
    if (!await isClean(repository)) await cleanRepository(repository, options);
  }
  return await withRepositoriesInUse([...repositories.values()].map(({ commonFolder }) => commonFolder), async () => {
    for (const repository of repositories.values()) {
      if (!await isClean(repository)) return null;
    }
    return { value: await work() };
  }, options);
}

export async function withServerRepositoriesHeld<T>(
  folders: readonly string[],
  work: () => Promise<T>,
  options: RepositoryLockOptions & { retryDelaysMs?: readonly number[] } = {},
): Promise<T> {
  if (!await hostProcessesRestricted()) return await work();
  const delays = options.retryDelaysMs ?? HOLD_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    let isWorking = false;
    try {
      const outcome = await holdServerRepositories(folders, () => {
        isWorking = true;
        return work();
      }, { onWait: say, ...options });
      if (outcome) return outcome.value;
      throw new RepositoryBusyError(0);
    } catch (error) {
      if (isWorking || !(error instanceof RepositoryBusyError) || attempt >= delays.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

export type ServerGitInput = { args: readonly string[]; cwd?: string; env?: NodeJS.ProcessEnv };

export async function withServerGit<T>(
  input: ServerGitInput,
  run: (args: string[], env: NodeJS.ProcessEnv | undefined) => Promise<T>,
  options: RepositoryLockOptions = {},
): Promise<T> {
  if (!await hostProcessesRestricted()) return await run([...input.args], input.env);
  const { command, directory, gitFolder } = splitArguments(input.args, input.cwd ?? process.cwd());
  const repository = NO_REPOSITORY_COMMANDS.has(command) ? null : gitFolder ? await repositoryAt(gitFolder, null) : await findServerRepository(directory);
  const env = await serverEnvironment(input.env, repository, directory);
  const start = (overrides: readonly Override[]) => {
    const prepared = withOverrides(overrides, input.args, env);
    return run(prepared.args, prepared.env);
  };
  if (!repository) return await start(FIXED_OVERRIDES);
  await assertOwnGitFolder(repository);
  const waiting = { onWait: say, ...options };
  for (let attempt = 1; ; attempt += 1) {
    const repositories = LOOKS_INTO_SUBMODULES.has(command) ? await withSubmodules(repository, env) : [repository];
    const outcome = await withRepositoriesInUse(repositories.map(({ commonFolder }) => commonFolder), async () => {
      const overrides: Override[] = [...FIXED_OVERRIDES];
      const unclean: ServerRepository[] = [];
      for (const current of repositories) {
        await assertOwnObjects(current);
        const result = await settingsOverrides(current);
        overrides.push(...result.overrides);
        if (result.mustClean) unclean.push(current);
      }
      return unclean.length > 0 ? { unclean } : { value: await start(overrides) };
    }, waiting);
    if (!("unclean" in outcome) || !outcome.unclean) return outcome.value as T;
    if (attempt >= CLEANING_ATTEMPTS) throw new RepositoryBusyError(0);
    for (const current of outcome.unclean) await cleanRepository(current, waiting);
  }
}

export async function serverRepositoryFor(input: ServerGitInput): Promise<{ repository: ServerRepository | null; directory: string }> {
  const { directory, gitFolder } = splitArguments(input.args, input.cwd ?? process.cwd());
  const repository = gitFolder ? await repositoryAt(gitFolder, null) : await findServerRepository(directory);
  if (repository) {
    await assertOwnGitFolder(repository);
    await assertOwnObjects(repository);
  }
  return { repository, directory };
}

export async function plainRepositorySettings(repository: ServerRepository): Promise<RepositorySetting[]> {
  const settings = await readSettings(repository, path.join(repository.commonFolder, "config"));
  return settings.filter((setting) => judge(setting) === "keep");
}

export async function prepareSeparateGit(input: ServerGitInput, folder: string, objects: string): Promise<{ args: string[]; env: NodeJS.ProcessEnv }> {
  const env = await serverEnvironment(input.env, null, folder);
  return withOverrides([...FIXED_OVERRIDES, ["gc.auto", "0"], ["maintenance.auto", "false"]], input.args, { ...env, GIT_DIR: folder, GIT_OBJECT_DIRECTORY: objects });
}
