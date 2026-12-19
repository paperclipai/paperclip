import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";

export type RepositorySetting = { key: string; value: string };

const PLAIN_SETTINGS = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|eol|safecrlf|sharedrepository|abbrev|quotepath|longpaths|trustctime|checkstat|compression|loosecompression|bigfilethreshold|untrackedcache|preloadindex|whitespace|commentchar|commentstring|fscache|hidedotfiles|multipackindex|commitgraph|splitindex|deltabasecachelimit|sparsecheckout|sparsecheckoutcone)$/,
  /^extensions\.(objectformat|refstorage|worktreeconfig|partialclone|relativeworktrees)$/,
  /^init\.defaultbranch$/,
  /^user\.(name|email)$/,
  /^remote\..+\.(fetch|push|tagopt|prune|prunetags|mirror|promisor|partialclonefilter|skipdefaultupdate|skipfetchall|gh-resolved)$/,
  /^branch\..+\.(remote|merge|rebase|description|pushremote|vscode-merge-base|gh-merge-base)$/,
  /^branch\.(autosetupmerge|autosetuprebase|sort)$/,
  /^submodule\.(.+\.)?(active|branch|ignore|shallow)$/,
  /^(pull\.(rebase|ff)|push\.(default|autosetupremote|followtags)|fetch\.(prune|prunetags|parallel)|rebase\.(autostash|autosquash|updaterefs)|merge\.(ff|conflictstyle)|rerere\.enabled)$/,
  /^(gc\.(auto|autodetach|autopacklimit)|maintenance\.(auto|strategy)|index\.(version|threads)|pack\.threads|feature\.(manyfiles|experimental))$/,
  /^(color|advice|status|column)\..+$/,
  /^lfs\.(repositoryformatversion|.+\.(access|locksverify))$/,
];
const LFS_FILTER: Record<string, readonly string[]> = {
  "filter.lfs.clean": ["git-lfs clean -- %f"],
  "filter.lfs.smudge": ["git-lfs smudge -- %f", "git-lfs smudge --skip -- %f"],
  "filter.lfs.process": ["git-lfs filter-process", "git-lfs filter-process --skip"],
  "filter.lfs.required": ["true"],
};
export const MAX_SETTINGS_BYTES = 16 * 1024 * 1024;
const GIT_TRUE = /^(true|yes|on|\s*[+-]?(0x0*[1-9a-f][\da-f]*|0+[1-7][0-7]*|[1-9]\d*)[kmg]?)$/i;
const GIT_FALSE = /^(|false|no|off|\s*[+-]?(0x)?0+[kmg]?)$/i;

export const isGitTrue = (value: string) => GIT_TRUE.test(value);
export const isGitBoolean = (value: string) => GIT_TRUE.test(value) || GIT_FALSE.test(value);

const PATH_PROTECTION = /^core\.protect(hfs|ntfs)$/;
const REPOSITORY_LOCATION = /^(remote\..+\.(url|pushurl)|submodule\..+\.url)$/;

const NETWORK_ADDRESS = /^(?!-)(?:(?:https?|ssh):\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:(?!:))/i;

export function isNetworkAddress(address: string): boolean {
  return NETWORK_ADDRESS.test(address);
}

export function isPlainRepositoryLocation(value: string): boolean {
  return !value.startsWith("-") && !/^[A-Za-z0-9][A-Za-z0-9+.-]*::/.test(value);
}

export function isPlainRepositorySetting({ key, value }: RepositorySetting): boolean {
  if (REPOSITORY_LOCATION.test(key)) return isPlainRepositoryLocation(value);
  if (PATH_PROTECTION.test(key)) return isGitTrue(value);
  if (LFS_FILTER[key]) return LFS_FILTER[key].includes(value);
  return PLAIN_SETTINGS.some((pattern) => pattern.test(key));
}

export function parseRepositorySettings(output: string): RepositorySetting[] {
  return output.split("\0").filter(Boolean).map((record) => {
    const end = record.indexOf("\n");
    return end < 0 ? { key: record, value: "true" } : { key: record.slice(0, end), value: record.slice(end + 1) };
  });
}

type SettingsOutput = { settings: RepositorySetting[]; exitCode: number | null };

async function listSettings(file: string, what: string[], timeoutMs: number, maxBuffer: number): Promise<SettingsOutput> {
  return await new Promise((resolve) => {
    execFile("git", ["config", "--file", file, "--no-includes", "--null", ...what], {
      cwd: os.tmpdir(), timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull },
    }, (error, stdout) => {
      const exitCode = !error ? 0 : typeof error.code === "number" && !error.killed ? error.code : null;
      resolve({ settings: error ? [] : parseRepositorySettings(stdout), exitCode });
    });
  });
}

export async function readRepositorySettingsFile(file: string, timeoutMs = 10_000, maxBytes = MAX_SETTINGS_BYTES): Promise<RepositorySetting[] | null> {
  const stats = await fs.lstat(file).catch(() => null);
  if (!stats?.isFile() || stats.size > maxBytes) return null;
  const { settings, exitCode } = await listSettings(file, ["--list"], timeoutMs, 4 * maxBytes);
  return exitCode === 0 ? settings : null;
}

export async function isRepositorySettingsFileDamaged(file: string, timeoutMs = 30_000, maxBytes = MAX_SETTINGS_BYTES): Promise<boolean> {
  const stats = await fs.lstat(file);
  if (!stats.isFile() || stats.size > maxBytes) return true;
  const { exitCode } = await listSettings(file, ["--list"], timeoutMs, 4 * maxBytes);
  return exitCode !== null && exitCode !== 0;
}

export async function readRepositoryIncludes(file: string, timeoutMs: number): Promise<string[] | null> {
  const { settings, exitCode } = await listSettings(file, ["--get-regexp", "^include(if\\..*)?\\.path$"], timeoutMs, 64 * 1024 * 1024);
  return exitCode === null ? null : settings.map(({ value }) => value);
}

export function reachesSettingsSection(text: string, isComplete: boolean): boolean {
  let position = text.startsWith("\uFEFF") ? 1 : 0;
  while (position < text.length) {
    const character = text[position]!;
    if (" \t\r\n".includes(character)) position += 1;
    else if (character === "#" || character === ";") {
      const end = text.indexOf("\n", position);
      if (end < 0) return !isComplete;
      position = end + 1;
    } else if (character === "[") {
      const header = /\[[A-Za-z0-9.-]*(\]|[ \t]+"|[ \t]*$)/y;
      header.lastIndex = position;
      return header.test(text);
    } else {
      const key = /[A-Za-z][A-Za-z0-9-]*[ \t]*\r?(=|\n|$)/y;
      key.lastIndex = position;
      const found = key.exec(text);
      if (!found) return false;
      position = key.lastIndex;
      if (found[1] !== "=") continue;
      let end = text.indexOf("\n", position);
      while (end >= 0 && /\\\r?$/.test(text.slice(Math.max(position, end - 2), end))) end = text.indexOf("\n", end + 1);
      if (end < 0) return !isComplete;
      position = end + 1;
    }
  }
  return !isComplete;
}

async function readStart(file: string, length: number): Promise<{ text: string; size: number } | null> {
  const handle = await fs.open(file).catch(() => null);
  if (!handle) return null;
  try {
    const { size } = await handle.stat();
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(Math.min(size, length)), 0, Math.min(size, length), 0);
    return { text: buffer.toString("utf8", 0, bytesRead), size };
  } finally {
    await handle.close();
  }
}

export async function mayBeSettingsFile(file: string, maxBytes: number): Promise<boolean> {
  for (const length of [4 * 1024, 256 * 1024, maxBytes]) {
    const start = await readStart(file, length);
    if (!start) return true;
    const isComplete = start.size <= length;
    if (!reachesSettingsSection(start.text, isComplete)) return false;
    if (isComplete || reachesSettingsSection(start.text, true)) return true;
  }
  return true;
}

export async function hasOnlyPlainSettings(file: string, timeoutMs: number, maxBytes: number): Promise<boolean> {
  const stats = await fs.lstat(file).catch(() => null);
  if (!stats?.isFile() || stats.size > maxBytes || timeoutMs <= 0) return false;
  const { settings, exitCode } = await listSettings(file, ["--list"], timeoutMs, 4 * maxBytes);
  return exitCode !== null && settings.every(isPlainRepositorySetting);
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;
}

export function formatRepositorySettings(settings: readonly RepositorySetting[]): string {
  return settings.filter(({ value }) => !/[\r\0]/.test(value)).map(({ key, value }) => {
    const first = key.indexOf(".");
    const last = key.lastIndexOf(".");
    const subsection = first === last ? "" : ` "${key.slice(first + 1, last).replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
    return `[${key.slice(0, first)}${subsection}]\n\t${key.slice(last + 1)} = ${quote(value)}\n`;
  }).join("");
}
