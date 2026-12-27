import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs, type BigIntStats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostProcessesRestricted } from "./host-process-policy.js";
import { RepositoryBusyError, RepositoryNotWritableError, asRepositoryError, isRepositoryInUseHere, outsideRepositoryUse, repositoryStateFolder, whenWantedAlone, withRepositoriesInUse, withRepositoryToItself, type RepositoryLockOptions, endsInTime } from "./repository-lock.js";
import { listSome, readLimited, readLimitedBytes } from "./repository-records.js";
import { MAX_SETTINGS_BYTES, formatRepositorySettings, isGitBoolean, isGitTrue, isPlainRepositorySetting, isRepositorySettingsFileDamaged, readRepositorySettingsFile, type RepositorySetting } from "./repository-settings.js";
import { resolvePaperclipInstanceRootForAdapter } from "./instance-root.js";

export const REPOSITORY_UNREADABLE_CODE = "workspace_repository_unreadable";
export const SAVED_SETTINGS_DAYS = 30;

const PROBLEMS = {
  settings: "Git cannot read its settings",
  format: "its format is newer than Paperclip's Git",
  folder: "its Git folder is outside this company's folders",
  objects: "it borrows files from outside this company's folders",
  location: "its settings are outside Paperclip's folders",
  submodules: "it has too many submodules",
  links: "its Git folder has a link that leads outside this company's folders",
  size: "its Git folder has too many entries to check",
} as const;
export type RepositoryProblem = keyof typeof PROBLEMS;

export class RepositoryUnreadableError extends Error {
  isOtherRepository = false;
  readonly code = REPOSITORY_UNREADABLE_CODE;
  constructor(readonly repository: ServerRepository, readonly problem: RepositoryProblem) {
    super(`Paperclip cannot use this task's Git repository, because ${PROBLEMS[problem]}.`);
    this.name = "RepositoryUnreadableError";
  }
}

export function throwIfRepositoryUnavailable(error: unknown): void {
  if (error instanceof RepositoryBusyError || error instanceof RepositoryNotWritableError || error instanceof RepositoryUnreadableError) throw error;
}

type CommandError = { code?: unknown; syscall?: string; killed?: boolean; signal?: string | null };
const NOT_AN_ANSWER = new Set<unknown>(["ABORT_ERR", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"]);
const BRIEF_FILE_ERRORS = new Set<unknown>(["ENOENT", "ENOTDIR", "EMFILE", "ENFILE", "EAGAIN", "EBUSY", "EINTR", "ESTALE"]);
const withoutFolderOrGit = new WeakSet<object>();

const isFailedStart = ({ code, syscall }: CommandError) => typeof code === "string" && syscall?.startsWith("spawn") === true;
const asFileError = (error: unknown) => BRIEF_FILE_ERRORS.has((error as CommandError).code)
  ? new RepositoryBusyError(0, "the server could not read one of its files", error) : asRepositoryError(error);

function throwUnlessGitAnswered(error: unknown): void {
  throwIfRepositoryUnavailable(error);
  if (typeof error !== "object" || error === null || withoutFolderOrGit.has(error)) return;
  const { code, syscall, killed, signal } = error as CommandError;
  if (NOT_AN_ANSWER.has(code)) throw error;
  if (isFailedStart(error)) throw new RepositoryBusyError(0, "Git could not start on the server", error);
  if (killed || signal) throw new RepositoryBusyError(0, "Git was stopped before it finished", error);
  if (typeof code === "string" && syscall && code !== "ENOENT" && code !== "ENOTDIR") throw asFileError(error);
}

export function ifGitFails<T>(fallback: () => T): (error: unknown) => T {
  return (error) => {
    throwUnlessGitAnswered(error);
    return fallback();
  };
}

export function ifGitGivesNoResult<T>(unknown: () => T): (error: unknown) => T {
  return (error) => {
    throwIfRepositoryUnavailable(error);
    return unknown();
  };
}

export function noticeMissingFolder<T>(input: ServerGitInput, isRestricted: boolean, run: StartGit<T>): StartGit<T> {
  return async (args, env) => {
    try {
      return await run(args, env);
    } catch (error) {
      const isMissing = isFailedStart(error as CommandError) && (error as CommandError).code === "ENOENT";
      if (isMissing && (!isRestricted || input.cwd && !await fs.stat(input.cwd).catch(() => null))) withoutFolderOrGit.add(error as object);
      throw error;
    }
  };
}

export type ServerRepository = { top: string | null; gitFolder: string; commonFolder: string; company: string | null };
type Override = readonly [key: string, value: string];
type Verdict = "keep" | "remove" | readonly Override[];
type Notice = (message: string) => void | Promise<void>;

const notices = new AsyncLocalStorage<Notice>();
const OPTIONS_WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"]);
const NO_REPOSITORY_COMMANDS = new Set(["clone", "init", "check-ref-format", "version", ""]);
const READS_A_SOURCE = new Set(["clone", "fetch", "ls-remote"]);
const LOOKS_INTO_SUBMODULES = new Set(["status", "diff", "diff-files", "diff-index", "add", "commit", "stash", "checkout", "switch", "restore", "reset", "read-tree", "worktree", "submodule", "describe"]);
const TEXT_MERGE = "git merge-file --marker-size=%L -L %X -L %S -L %Y %A %O %B";
const KNOWN_EXTENSIONS: ReadonlyArray<readonly [RegExp, (value: string) => boolean]> = [
  [/^extensions\.(noop|noop-v1|partialclone)$/, () => true],
  [/^extensions\.(preciousobjects|worktreeconfig)$/, isGitBoolean],
  [/^extensions\.objectformat$/, (value) => /^sha(1|256)$/.test(value)],
];
const MAX_SUBMODULES = 500;
const MAX_SUBMODULE_NAMES = 10_000;
const MAX_INDEX_RECORD_BYTES = 64 * 1024;
const MAX_REMEMBERED = 2_000;
const MAX_POINTER_BYTES = 8 * 1024;
const MAX_LISTED = 10_000;
const CLEANING_ATTEMPTS = 3;

const FIXED_OVERRIDES: readonly Override[] = [
  ["core.fsmonitor", "false"], ["core.hooksPath", os.devNull], ["commit.gpgSign", "false"], ["tag.gpgSign", "false"], ["push.gpgSign", "false"],
  ["log.showSignature", "false"], ["merge.verifySignatures", "false"], ["submodule.recurse", "false"], ["fetch.recurseSubmodules", "false"],
  ["credential.helper", ""], ["gc.auto", "0"], ["maintenance.auto", "false"],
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

const NAMES_A_FILE = new Map([["core.excludesfile", os.devNull], ["core.attributesfile", os.devNull], ["diff.orderfile", os.devNull], ["format.signaturefile", os.devNull], ["blame.ignorerevsfile", ""]]);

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

export const isKeptSetting = (setting: RepositorySetting) => judge(setting) === "keep";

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
  const actual = await fs.realpath(file).catch(() => null);
  return (actual && await readLimited(actual, MAX_POINTER_BYTES))?.replace(/[\r\n]+$/, "") || null;
}

async function repositoryAt(gitFolder: string, top: string | null, company: string | null): Promise<ServerRepository | null> {
  const actual = await fs.realpath(gitFolder).catch(() => null);
  if (!actual || !await fs.lstat(path.join(actual, "HEAD")).catch(() => null)) return null;
  const pointer = await readPointer(path.join(actual, "commondir"));
  const commonFolder = pointer ? await fs.realpath(path.resolve(actual, pointer)).catch(() => null) : actual;
  if (!commonFolder || !await fs.lstat(path.join(commonFolder, "objects")).catch(() => null)) return null;
  return { top, gitFolder: actual, commonFolder, company };
}

export async function findServerRepository(directory: string, startCompany?: string | null): Promise<ServerRepository | null> {
  let current = await fs.realpath(directory).catch(() => null);
  if (!current) return null;
  const actual = current;
  const company = startCompany === undefined ? await companyOfStart(directory) : startCompany;
  while (current) {
    const marker = path.join(current, ".git");
    const stats = await fs.stat(marker).catch(() => null);
    const pointer = stats?.isFile() ? await readPointer(marker) : null;
    const found = stats?.isDirectory() ? await repositoryAt(marker, current, company)
      : pointer?.startsWith("gitdir: ") ? await repositoryAt(path.resolve(current, pointer.slice(8)), current, company)
        : await repositoryAt(current, null, company);
    if (found) return company !== null && !await isOwn(current, company) && await isOwn(actual, company) ? null : found;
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

export async function ownerFolderOf(folder: string): Promise<string | null> {
  const root = await fs.realpath(resolvePaperclipInstanceRootForAdapter()).catch(() => null);
  const actual = await fs.realpath(folder).catch(() => folder);
  if (!root || !contains(root, actual)) return null;
  const [kind, owner] = path.relative(root, actual).split(path.sep);
  return kind && owner ? path.join(root, kind, owner) : null;
}

async function companyOfStart(directory: string): Promise<string | null> {
  const given = path.resolve(directory);
  const root = resolvePaperclipInstanceRootForAdapter();
  const actualRoot = await fs.realpath(root).catch(() => null);
  if (!actualRoot) return null;
  for (const start of [path.resolve(root), actualRoot]) if (contains(start, given)) return await companyOfFolder(path.join(actualRoot, path.relative(start, given)));
  return await companyOfFolder(await fs.realpath(given).catch(() => given));
}

export async function isOwn(folder: string, company: string | null): Promise<boolean> {
  const root = await fs.realpath(resolvePaperclipInstanceRootForAdapter()).catch(() => null);
  if (!root) return true;
  return company === null ? !contains(root, folder) : contains(root, folder) && await companyOfFolder(folder) === company;
}

export const LINK_CHECK_LIMITS = { entries: 5_000_000 };
const MAX_CHECKED_REPOSITORIES = 200;

async function findLinkedFolder(repository: ServerRepository, link: string): Promise<string | null> {
  const { company } = repository;
  const target = await fs.realpath(link).catch(() => null);
  if (target) {
    if (!await isOwn(target, company)) throw new RepositoryUnreadableError(repository, "links");
    return (await fs.lstat(target)).isDirectory() ? target : null;
  }
  const missing = path.resolve(path.dirname(link), await fs.readlink(link));
  const parent = await fs.realpath(path.dirname(missing)).catch(() => null);
  if (parent === null || !await isOwn(parent, company) || await fs.lstat(missing).catch(() => null)) throw new RepositoryUnreadableError(repository, "links");
  return null;
}

const MAX_OPEN_FOLDERS = 32;
const waitingToOpen: Array<() => void> = [];
let openFolders = 0;

async function withOpenFolder<T>(work: () => Promise<T>): Promise<T> {
  if (openFolders >= MAX_OPEN_FOLDERS) await new Promise<void>((resolve) => { waitingToOpen.push(resolve); });
  else openFolders += 1;
  try {
    return await work();
  } finally {
    const next = waitingToOpen.shift();
    if (next) next();
    else openFolders -= 1;
  }
}

type CheckBudget = { entries: number; deadline: number };

class CheckStoppedError extends Error {}

function spend(budget: CheckBudget | undefined): void {
  if (budget && ((budget.entries -= 1) < 0 || Date.now() > budget.deadline)) throw new CheckStoppedError();
}

type CheckedFolder = { stamp: string; count: number; folders: string[] };
const checkedFolders = new Map<string, Map<string, CheckedFolder>>();

async function checkFolder(repository: ServerRepository, folder: string, known: CheckedFolder | undefined, total: { count: number }, budget?: CheckBudget): Promise<CheckedFolder> {
  spend(budget);
  const stats = await fs.lstat(folder, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  if (!stats) return { stamp: "", count: 0, folders: [] };
  const stamp = stampOf(stats);
  if (known?.stamp === stamp) {
    total.count += known.count;
    return known;
  }
  const found: CheckedFolder = { stamp: BigInt(Date.now()) * 1_000_000n - stats.mtimeNs < 2_000_000_000n ? "" : stamp, count: 0, folders: [] };
  await withOpenFolder(async () => {
    const entries = await fs.opendir(folder, { bufferSize: 1024 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
      throw error;
    });
    for await (const entry of entries) {
      found.count += 1;
      if ((total.count += 1) > LINK_CHECK_LIMITS.entries) throw new RepositoryUnreadableError(repository, "size");
      spend(budget);
      const isLink = entry.isSymbolicLink();
      const isDir = entry.isDirectory();
      if (!isLink && !isDir) continue;
      const full = path.join(folder, entry.name);
      if (isLink) {
        const linked = await findLinkedFolder(repository, full);
        if (linked) found.folders.push(linked);
        found.stamp = "";
      }
      if (isDir) found.folders.push(full);
    }
  });
  return found;
}

async function assertOwnLinks(repository: ServerRepository, start: string, budget?: CheckBudget): Promise<void> {
  const known = checkedFolders.get(start);
  const checked = new Map<string, CheckedFolder>();
  const seen = new Set([start]);
  const total = { count: 0 };
  for (let folders = [start]; folders.length > 0;) {
    const found = await Promise.all(folders.map((folder) => checkFolder(repository, folder, known?.get(folder), total, budget)));
    folders.forEach((folder, index) => checked.set(folder, found[index]!));
    if (total.count > LINK_CHECK_LIMITS.entries) throw new RepositoryUnreadableError(repository, "size");
    folders = found.flatMap((folder) => folder.folders).filter((folder) => !seen.has(folder) && seen.add(folder));
  }
  checkedFolders.delete(start);
  checkedFolders.set(start, checked);
  if (checkedFolders.size > MAX_CHECKED_REPOSITORIES) checkedFolders.delete(checkedFolders.keys().next().value!);
}

async function assertOwnFolders(repository: ServerRepository): Promise<void> {
  const { top, gitFolder, commonFolder, company } = repository;
  const isInPlace = async (folder: string) => await fs.realpath(folder).catch(() => null) === folder && await isOwn(folder, company);
  for (const folder of new Set([top ?? gitFolder, gitFolder, commonFolder])) if (!await isInPlace(folder)) throw new RepositoryUnreadableError(repository, "folder");
}

export async function assertOwnGitFolder(repository: ServerRepository, budget?: CheckBudget): Promise<void> {
  await assertOwnFolders(repository);
  for (const folder of new Set([repository.gitFolder, repository.commonFolder])) await assertOwnLinks(repository, folder, budget);
}

async function hasOwnLinks(repository: ServerRepository, folder: string, budget?: CheckBudget): Promise<boolean> {
  return await assertOwnLinks(repository, folder, budget).then(() => true, (error: unknown) => {
    if (error instanceof RepositoryUnreadableError) return false;
    throw error;
  });
}

const MAX_STORE_LIST_BYTES = 64 * 1024;
const MAX_STORES = 100;

export async function findStores(repository: ServerRepository, budget?: CheckBudget): Promise<{ stores: string[]; outside: string[] }> {
  const { company } = repository;
  const root = await fs.realpath(resolvePaperclipInstanceRootForAdapter()).catch(() => null);
  const outside: string[] = [];
  const stores = [path.join(repository.commonFolder, "objects")];
  if (!root || !contains(root, repository.top ?? repository.gitFolder)) return { stores, outside };
  for (const store of stores) {
    const list = path.join(store, "info", "alternates");
    const actual = await fs.realpath(list).catch(() => null);
    if (!actual) continue;
    const text = await readLimited(actual, MAX_STORE_LIST_BYTES);
    if (text === null) {
      outside.push(list);
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line || line.startsWith("#")) continue;
      const folder = line.startsWith('"') ? null : await fs.realpath(path.resolve(store, line)).catch(() => undefined);
      if (folder === undefined) continue;
      if (folder === null || !await isOwn(folder, company)) outside.push(line);
      else if (stores.includes(folder) || !(await fs.lstat(folder)).isDirectory()) continue;
      else if (stores.length >= MAX_STORES || !await hasOwnLinks(repository, folder, budget)) outside.push(line);
      else stores.push(folder);
    }
  }
  return { stores, outside };
}

async function assertOwnObjects(repository: ServerRepository, budget?: CheckBudget): Promise<void> {
  if ((await findStores(repository, budget)).outside.length > 0) throw new RepositoryUnreadableError(repository, "objects");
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

export async function isOwnWorkingFolder(repository: ServerRepository, value: string): Promise<boolean> {
  const folder = path.resolve(repository.gitFolder, value);
  const actual = await fs.realpath(folder).catch(() => null);
  const found = actual && await isOwn(actual, repository.company) ? await findServerRepository(actual, repository.company) : null;
  return found !== null && found.top === actual && found.gitFolder === repository.gitFolder;
}

async function sortSettings(repository: ServerRepository, settings: readonly RepositorySetting[]) {
  const overrides: Override[] = [];
  const removed: RepositorySetting[] = [];
  for (const setting of settings) {
    const unused = NAMES_A_FILE.get(setting.key);
    if (unused !== undefined) {
      const file = setting.value.replace(/^:\(optional\)/, "").replace(/^~(?=\/|$)/, os.homedir());
      const actual = await fs.realpath(path.resolve(repository.top ?? repository.gitFolder, file)).catch(() => null);
      if (file.startsWith("~") || file.startsWith("%") || actual && !await isOwn(actual, repository.company)) overrides.push([setting.key, unused]);
      continue;
    }
    const verdict = setting.key === "core.worktree" ? await isOwnWorkingFolder(repository, setting.value) ? "keep" : "remove" : judge(setting);
    if (verdict === "remove") removed.push(setting);
    else if (verdict !== "keep") overrides.push(...verdict);
  }
  return { overrides, removed };
}

export async function saveFirstCopy(file: string): Promise<boolean> {
  const content = await readLimitedBytes(file, MAX_SETTINGS_BYTES);
  if (!content) return false;
  const root = repositoryStateFolder("saved-repository-settings");
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  for (const name of await fs.readdir(root)) {
    const stats = await fs.lstat(path.join(root, name)).catch(() => null);
    if (stats && Date.now() - stats.mtimeMs > SAVED_SETTINGS_DAYS * 24 * 60 * 60 * 1000) await fs.rm(path.join(root, name), { force: true });
  }
  await fs.writeFile(path.join(root, createHash("sha256").update(file).digest("hex")), content, { flag: "wx", mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  return true;
}

export const LEFT_SETTINGS_LOCK_MS = 2 * 60_000;
const LOCK_FILE_WAIT_MS = 3_000;

const stampLockFile = (lock: string) => fs.lstat(lock, { bigint: true }).then(stampOf, () => null);

async function moveLeftLockFile(lock: string, stamp: string | null, leftAfterMs: number): Promise<void> {
  const found = await fs.lstat(lock).catch(() => null);
  if (!found || !stamp || Date.now() - found.mtimeMs < leftAfterMs || await stampLockFile(lock) !== stamp) return;
  const root = repositoryStateFolder("saved-repository-settings");
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const aside = path.join(root, `${path.basename(lock)}-${randomUUID()}`);
  await fs.rename(lock, aside).catch(() => {});
  if ((await fs.lstat(aside).catch(() => null))?.ino !== found.ino) await fs.link(aside, lock).catch(() => {});
}

export async function replaceLockedFile(file: string, mode: number, readNext: () => Promise<string | null>, leftAfterMs: number): Promise<void> {
  const lock = `${file}.lock`;
  const startedAt = Date.now();
  let firstStamp: string | null = null;
  for (;;) {
    const open = () => fs.open(lock, "wx", mode & 0o777).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return null;
      throw asRepositoryError(error);
    });
    let handle = await open();
    if (!handle) {
      firstStamp ??= await stampLockFile(lock);
      if (Date.now() - startedAt <= LOCK_FILE_WAIT_MS) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      await moveLeftLockFile(lock, firstStamp, leftAfterMs);
      handle = await open();
      if (!handle) throw new RepositoryBusyError(Date.now() - startedAt);
    }
    try {
      const text = await readNext();
      if (text !== null) await handle.writeFile(text);
      await handle.close();
      if (text !== null) return await fs.rename(lock, file);
      await fs.rm(file, { force: true });
      return await fs.rm(lock, { force: true });
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.rm(lock, { force: true });
      throw asRepositoryError(error);
    }
  }
}

export const writeSettings = (file: string, text: string, mode: number) => replaceLockedFile(file, mode, async () => text, LEFT_SETTINGS_LOCK_MS);

async function cleanRepository(repository: ServerRepository, options: RepositoryLockOptions): Promise<void> {
  if (isRepositoryInUseHere(repository.commonFolder)) throw new RepositoryBusyError(0);
  const root = await fs.realpath(resolvePaperclipInstanceRootForAdapter()).catch(() => null);
  if (!root || !contains(root, repository.commonFolder)) throw new RepositoryUnreadableError(repository, "location");
  await assertOwnGitFolder(repository);
  const names = await withRepositoryToItself(repository.commonFolder, async () => {
    const changed: string[] = [];
    await assertOwnGitFolder(repository);
    for (const file of settingsFiles(repository)) {
      rememberedSettings.delete(file);
      const settings = await readSettings(repository, file);
      const { removed } = await sortSettings(repository, settings);
      if (removed.length === 0) continue;
      try {
        if (!await saveFirstCopy(file)) throw new RepositoryBusyError(0);
        await assertOwnGitFolder(repository);
        await writeSettings(file, formatRepositorySettings(settings.filter((setting) => !removed.includes(setting))), (await fs.lstat(file)).mode);
      } catch (error) {
        throw asRepositoryError(error);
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

function readsLocalSource(args: readonly string[], command: string): boolean {
  if (!READS_A_SOURCE.has(command)) return false;
  const rest = args.slice(splitArguments(args, "/").index + 1);
  const source = rest.includes("--") ? rest[rest.indexOf("--") + 1] : rest.find((arg) => !arg.startsWith("-"));
  return source !== undefined && (path.isAbsolute(source) || /^file:/i.test(source));
}

async function serverEnvironment(given: NodeJS.ProcessEnv | undefined, repository: ServerRepository | null, directory: string, hasLocalSource = false): Promise<NodeJS.ProcessEnv> {
  const env = { ...given ?? process.env };
  for (const name of ["GIT_CONFIG_SYSTEM", "GIT_EXTERNAL_DIFF", "GIT_PROXY_COMMAND", "GIT_TEMPLATE_DIR", "GIT_EXEC_PATH"]) delete env[name];
  return Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_ALLOW_PROTOCOL: hasLocalSource ? "https:http:ssh:file" : "https:http:ssh",
    ...hasLocalSource ? { GIT_NO_LAZY_FETCH: "1" } : {},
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
  return { command: args[index] ?? "", index, directory, gitFolder: gitFolder === null ? null : path.resolve(directory, gitFolder) };
}

async function listSubmodules(repository: ServerRepository, env: NodeJS.ProcessEnv, overrides: readonly string[], timeout = 60_000): Promise<string[]> {
  if (!repository.top) return [];
  const index = path.join(repository.gitFolder, "index");
  const stats = await fs.lstat(index, { bigint: true }).catch(() => null);
  if (!stats) return [];
  const stamp = stampOf(stats);
  const known = rememberedSubmodules.get(index);
  if (known?.stamp === stamp) return known.value;
  const names = await listSubmoduleNames(repository.top, env, overrides, timeout);
  return remember(rememberedSubmodules, index, { stamp, value: names.map((name) => path.join(repository.top!, name)) });
}

function listSubmoduleNames(top: string, env: NodeJS.ProcessEnv, overrides: readonly string[], timeout: number): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...overrides, "ls-files", "--stage", "-z"], { cwd: top, env, timeout, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
    const names = new Set<string>();
    let rest: Buffer = Buffer.alloc(0);
    child.stdout.on("data", (chunk: Buffer) => {
      let start = 0;
      for (let end = chunk.indexOf(0); end >= 0; end = chunk.indexOf(0, start)) {
        const record = rest.length > 0 ? Buffer.concat([rest, chunk.subarray(start, end)]) : chunk.subarray(start, end);
        if (record.subarray(0, 7).toString("latin1") === "160000 ") names.add(record.subarray(record.indexOf(9) + 1).toString("utf8"));
        rest = Buffer.alloc(0);
        start = end + 1;
      }
      rest = Buffer.concat([rest, chunk.subarray(start)]);
      if (rest.length > MAX_INDEX_RECORD_BYTES || names.size > MAX_SUBMODULE_NAMES) child.kill("SIGKILL");
    });
    child.on("error", reject);
    child.on("close", (_code, signal) => signal && names.size <= MAX_SUBMODULE_NAMES ? reject(new RepositoryBusyError(timeout)) : resolve([...names]));
  });
}

const knownFormats = new Map<string, Remembered<boolean>>();

async function assertKnownFormat(repository: ServerRepository, settings: readonly RepositorySetting[]): Promise<void> {
  const format = settings.filter(({ key }) => key === "core.repositoryformatversion" || key.startsWith("extensions."));
  const isOrdinary = format.every(({ key, value }) => key === "core.repositoryformatversion" ? /^[01]$/.test(value)
    : KNOWN_EXTENSIONS.some(([name, values]) => name.test(key) && values(value)));
  if (isOrdinary) return;
  const name = format.map(({ key, value }) => `${key}=${value}`).join("\n");
  const isKnown = knownFormats.get(name)?.value ?? remember(knownFormats, name, { stamp: "", value: await new Promise<boolean>((resolve) => {
    execFile("git", ["rev-parse", "--git-dir"], { cwd: repository.top ?? repository.gitFolder, timeout: 30_000, killSignal: "SIGKILL", env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_DIR: repository.gitFolder, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, LC_ALL: "C",
    } }, (error, _stdout, stderr) => resolve(!error || !/extension|repo version|repositoryformatversion/i.test(stderr)));
  }) });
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
  await assertOwnGitFolder(repository);
  const found = new Map([[repository.gitFolder, repository]]);
  for (const current of found.values()) {
    const { overrides } = await settingsOverrides(current);
    const folders = await listSubmodules(current, env, toArguments([...FIXED_OVERRIDES, ...overrides]));
    if (folders.length > MAX_SUBMODULE_NAMES) throw new RepositoryUnreadableError(repository, "submodules");
    for (const folder of folders) {
      const actual = await fs.realpath(folder).catch(() => null);
      const nested = actual ? await findServerRepository(actual, repository.company) : null;
      if (!nested || nested.top !== actual) continue;
      if (found.size >= MAX_SUBMODULES) throw new RepositoryUnreadableError(repository, "submodules");
      await assertOwnGitFolder(nested);
      found.set(nested.gitFolder, nested);
    }
  }
  return [...found.values()];
}

export const SUBMODULE_CHECK_LIMITS = { timeMs: 10_000, entries: 500_000 };

export async function findUnusableSubmodules(repository: ServerRepository): Promise<{ unusable: Array<{ name: string; error: RepositoryUnreadableError }>; isComplete: boolean }> {
  const unusable: Array<{ name: string; error: RepositoryUnreadableError }> = [];
  if (!repository.top || !await fs.lstat(path.join(repository.top, ".gitmodules")).catch(() => null)) return { unusable, isComplete: true };
  const { top } = repository;
  const { overrides } = await settingsOverrides(repository);
  const budget = { entries: SUBMODULE_CHECK_LIMITS.entries, deadline: Date.now() + SUBMODULE_CHECK_LIMITS.timeMs };
  let checked = 0;
  const check = async () => {
    const folders = await listSubmodules(repository, await serverEnvironment(undefined, repository, top), toArguments([...FIXED_OVERRIDES, ...overrides]), SUBMODULE_CHECK_LIMITS.timeMs);
    for (const folder of folders) {
      spend(budget);
      const actual = await fs.realpath(folder).catch(() => null);
      const nested = actual ? await findServerRepository(actual, repository.company) : null;
      if (!nested || nested.top !== actual) continue;
      if ((checked += 1) > MAX_SUBMODULES) throw new CheckStoppedError();
      try {
        await assertOwnGitFolder(nested, budget);
        await assertOwnObjects(nested, budget);
        await settingsOverrides(nested);
      } catch (error) {
        if (!(error instanceof RepositoryUnreadableError)) throw error;
        unusable.push({ name: path.relative(top, folder), error });
      }
    }
    if (folders.length > MAX_SUBMODULE_NAMES) throw new CheckStoppedError();
  };
  const isComplete = await endsInTime(check(), SUBMODULE_CHECK_LIMITS.timeMs).catch((error: unknown) => {
    if (error instanceof CheckStoppedError || error instanceof RepositoryBusyError) return false;
    throw error;
  });
  return { unusable: [...unusable], isComplete };
}

export async function checkServerRepository(repository: ServerRepository, options: RepositoryLockOptions = {}): Promise<void> {
  await assertOwnGitFolder(repository);
  await assertOwnObjects(repository);
  if ((await settingsOverrides(repository)).mustClean) await cleanRepository(repository, options);
}

export async function cleanServerRepositories(folders: readonly string[], options: RepositoryLockOptions = {}): Promise<string[]> {
  const commonFolders: string[] = [];
  for (const folder of folders) {
    await duringChecks(async () => {
      const repository = await findServerRepository(folder);
      if (!repository) return;
      await checkServerRepository(repository, options);
      commonFolders.push(repository.commonFolder);
    });
  }
  return commonFolders;
}

export const HOLD_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];

async function holdServerRepositories<T>(folders: readonly string[], work: () => Promise<T>, options: RepositoryLockOptions): Promise<{ value: T } | null> {
  const repositories = new Map<string, ServerRepository>();
  for (const folder of folders) await duringChecks(async () => {
    const repository = await findServerRepository(folder);
    if (!repository) return;
    for (const current of await withSubmodules(repository, await serverEnvironment(undefined, repository, folder))) repositories.set(current.gitFolder, current);
  });
  const isClean = (repository: ServerRepository) => duringChecks(async () => {
    await assertOwnObjects(repository);
    return !(await settingsOverrides(repository)).mustClean;
  });
  for (const repository of repositories.values()) {
    if (!await isClean(repository)) await cleanRepository(repository, options);
  }
  return await withRepositoriesInUse([...repositories.values()].map(({ commonFolder }) => commonFolder), async () => {
    for (const repository of repositories.values()) {
      await duringChecks(() => assertOwnGitFolder(repository));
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
      if (outcome) {
        void tidyServerRepositories(folders).catch(() => {});
        return outcome.value;
      }
      throw new RepositoryBusyError(0);
    } catch (error) {
      if (isWorking || !(error instanceof RepositoryBusyError) || attempt >= delays.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

const TIDY_SETTINGS = [
  "gc.auto=6700", "gc.autoPackLimit=50", "gc.autoDetach=false", "gc.pruneExpire=never", "gc.worktreePruneExpire=never",
  "gc.reflogExpire=never", "gc.reflogExpireUnreachable=never", "pack.threads=1",
].flatMap((setting) => ["-c", setting]);
const TIDY_TIMEOUT_MS = 30 * 60_000;
let lastTidying: Promise<void> = Promise.resolve();

async function needsTidying(objects: string): Promise<boolean> {
  const hasMore = async (folder: string, name: RegExp, than: number) => {
    let count = 0;
    for await (const entry of listSome(path.join(objects, folder), MAX_LISTED)) if (name.test(entry) && (count += 1) > than) return true;
    return false;
  };
  return await hasMore("17", /^[0-9a-f]{38,62}$/, 27) || await hasMore("pack", /\.pack$/, 50);
}

export function tidyServerRepositories(folders: readonly string[]): Promise<void> {
  const tidying = outsideRepositoryUse(() => withRepositoryNotices((message) => { console.warn(message.trimEnd()); }, () => lastTidying.then(async () => {
    const seen = new Set<string>();
    for (const folder of folders) {
      const repository = await findServerRepository(folder);
      if (!repository || seen.has(repository.commonFolder)) continue;
      seen.add(repository.commonFolder);
      if (!await needsTidying(path.join(repository.commonFolder, "objects"))) continue;
      await withServerGit({ args: ["-C", folder, ...TIDY_SETTINGS, "gc", "--auto", "--quiet"] }, (args, env) => new Promise<void>((resolve) => {
        const child = spawn("git", args, { env, stdio: "ignore", timeout: TIDY_TIMEOUT_MS });
        const endWatch = whenWantedAlone(repository.commonFolder, () => { child.kill("SIGTERM"); });
        const end = () => {
          endWatch();
          resolve();
        };
        child.on("error", end);
        child.on("close", end);
      }));
    }
  })));
  lastTidying = tidying.catch(() => {});
  return tidying;
}

export async function duringChecks<T>(work: () => Promise<T>): Promise<T> {
  return await work().catch((error: NodeJS.ErrnoException) => {
    if (typeof error.code !== "string" || !error.syscall) throw error;
    throw asFileError(error);
  });
}

export type ServerGitInput = { args: readonly string[]; cwd?: string; env?: NodeJS.ProcessEnv };
type StartGit<T> = (args: string[], env: NodeJS.ProcessEnv | undefined) => Promise<T>;

export async function withServerGit<T>(
  input: ServerGitInput,
  runGit: StartGit<T>,
  options: RepositoryLockOptions = {},
): Promise<T> {
  const isRestricted = await hostProcessesRestricted();
  const run = noticeMissingFolder(input, isRestricted, runGit);
  if (!isRestricted) return await run([...input.args], input.env);
  const { command, directory, gitFolder } = splitArguments(input.args, input.cwd ?? process.cwd());
  const { repository, env } = await duringChecks(async () => {
    const found = NO_REPOSITORY_COMMANDS.has(command) ? null : gitFolder ? await repositoryAt(gitFolder, null, await companyOfStart(gitFolder)) : await findServerRepository(directory);
    return { repository: found, env: await serverEnvironment(input.env, found, directory, readsLocalSource(input.args, command)) };
  });
  const start = (overrides: readonly Override[]) => {
    const prepared = withOverrides(overrides, input.args, env);
    return run(prepared.args, prepared.env);
  };
  if (!repository) return await start(FIXED_OVERRIDES);
  await duringChecks(() => assertOwnFolders(repository));
  const waiting = { onWait: say, ...options };
  for (let attempt = 1; ; attempt += 1) {
    const repositories = LOOKS_INTO_SUBMODULES.has(command) ? await duringChecks(() => withSubmodules(repository, env)) : [repository];
    const outcome = await withRepositoriesInUse(repositories.map(({ commonFolder }) => commonFolder), async () => {
      const overrides: Override[] = [...FIXED_OVERRIDES];
      const unclean: ServerRepository[] = [];
      await duringChecks(async () => {
        for (const current of repositories) {
          await assertOwnGitFolder(current);
          await assertOwnObjects(current);
          const result = await settingsOverrides(current);
          overrides.push(...result.overrides);
          if (result.mustClean) unclean.push(current);
        }
      });
      return unclean.length > 0 ? { unclean } : { value: await start(overrides) };
    }, waiting);
    if (!("unclean" in outcome) || !outcome.unclean) return outcome.value as T;
    if (attempt >= CLEANING_ATTEMPTS) throw new RepositoryBusyError(0);
    for (const current of outcome.unclean) await cleanRepository(current, waiting);
  }
}

export async function serverRepositoryFor(input: ServerGitInput): Promise<{ repository: ServerRepository | null; directory: string }> {
  const { directory, gitFolder } = splitArguments(input.args, input.cwd ?? process.cwd());
  return await duringChecks(async () => {
    const repository = gitFolder ? await repositoryAt(gitFolder, null, await companyOfStart(gitFolder)) : await findServerRepository(directory);
    if (repository) {
      await assertOwnFolders(repository);
      await assertOwnObjects(repository);
    }
    return { repository, directory };
  });
}

export async function plainRepositorySettings(repository: ServerRepository): Promise<RepositorySetting[]> {
  const settings = await readSettings(repository, path.join(repository.commonFolder, "config"));
  const hasOwn = isGitTrue(settings.findLast(({ key }) => key === "extensions.worktreeconfig")?.value ?? "");
  const own = hasOwn ? await readSettings(repository, path.join(repository.gitFolder, "config.worktree")) : [];
  return [...settings, ...own].filter((setting) => judge(setting) === "keep");
}

export async function prepareSeparateGit(input: ServerGitInput, folder: string, objects: string): Promise<{ args: string[]; env: NodeJS.ProcessEnv }> {
  const env = await serverEnvironment(input.env, null, folder, readsLocalSource(input.args, splitArguments(input.args, folder).command));
  return withOverrides(FIXED_OVERRIDES, input.args, { ...env, GIT_DIR: folder, GIT_OBJECT_DIRECTORY: objects });
}
