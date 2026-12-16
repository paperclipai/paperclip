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
const PATH_PROTECTION = /^core\.protect(hfs|ntfs)$/;
const REPOSITORY_LOCATION = /^(remote\..+\.(url|pushurl)|submodule\..+\.url)$/;

export function isPlainRepositoryLocation(value: string): boolean {
  return !value.startsWith("-") && !/^[A-Za-z0-9][A-Za-z0-9+.-]*::/.test(value);
}

export function isPlainRepositorySetting({ key, value }: RepositorySetting): boolean {
  if (REPOSITORY_LOCATION.test(key)) return isPlainRepositoryLocation(value);
  if (PATH_PROTECTION.test(key)) return /^(true|yes|on|1)$/i.test(value);
  if (LFS_FILTER[key]) return LFS_FILTER[key].includes(value);
  return PLAIN_SETTINGS.some((pattern) => pattern.test(key));
}

export function parseRepositorySettings(output: string): RepositorySetting[] {
  return output.split("\0").filter(Boolean).map((record) => {
    const end = record.indexOf("\n");
    return end < 0 ? { key: record, value: "true" } : { key: record.slice(0, end), value: record.slice(end + 1) };
  });
}

export async function readRepositorySettingsFile(file: string, timeoutMs = 10_000, maxBytes = 1024 * 1024): Promise<RepositorySetting[] | null> {
  const stats = await fs.lstat(file).catch(() => null);
  if (!stats?.isFile() || stats.size > maxBytes) return null;
  return await new Promise((resolve) => {
    execFile("git", ["config", "--file", file, "--no-includes", "--list", "--null"], {
      cwd: os.tmpdir(), timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * maxBytes,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull },
    }, (error, stdout) => resolve(error ? null : parseRepositorySettings(stdout)));
  });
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
