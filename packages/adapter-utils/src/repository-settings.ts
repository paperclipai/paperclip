import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export type RepositorySetting = { key: string; value: string };

const PLAIN_SETTINGS = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|eol|safecrlf|sharedrepository|abbrev|quotepath|longpaths|trustctime|checkstat|compression|loosecompression|bigfilethreshold|untrackedcache|preloadindex|whitespace|commentchar|commentstring|fscache|hidedotfiles|protecthfs|protectntfs|multipackindex|commitgraph|splitindex|deltabasecachelimit|sparsecheckout|sparsecheckoutcone)$/,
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
const REPOSITORY_LOCATION = /^(remote\..+\.(url|pushurl)|submodule\..+\.url)$/;

export function isPlainRepositoryLocation(value: string): boolean {
  return !value.startsWith("-") && !/^[A-Za-z0-9][A-Za-z0-9+.-]*::/.test(value);
}

export function isPlainRepositorySetting({ key, value }: RepositorySetting): boolean {
  if (REPOSITORY_LOCATION.test(key)) return isPlainRepositoryLocation(value);
  if (LFS_FILTER[key]) return LFS_FILTER[key].includes(value);
  return PLAIN_SETTINGS.some((pattern) => pattern.test(key));
}

export function parseRepositorySettings(output: string): RepositorySetting[] {
  return output.split("\0").filter(Boolean).map((record) => {
    const newline = record.indexOf("\n");
    const key = newline < 0 ? record : record.slice(0, newline);
    const first = key.indexOf(".");
    const last = key.lastIndexOf(".");
    const normalized = first < 0 ? key.toLowerCase()
      : key.slice(0, first).toLowerCase() + key.slice(first, last) + key.slice(last).toLowerCase();
    return { key: normalized, value: newline < 0 ? "true" : record.slice(newline + 1) };
  });
}

export async function readRepositorySettingsFile(file: string): Promise<RepositorySetting[] | null> {
  const stats = await fs.lstat(file).catch(() => null);
  if (!stats) return [];
  if (!stats.isFile() || stats.size > 1024 * 1024) return null;
  return await new Promise((resolve) => {
    execFile("git", ["config", "--file", file, "--no-includes", "--list", "--null"], {
      cwd: os.tmpdir(), timeout: 10_000, maxBuffer: 4 * 1024 * 1024,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull },
    }, (error, stdout) => resolve(error ? null : parseRepositorySettings(stdout)));
  });
}

function isPlainSettingIn(setting: RepositorySetting, repositoryDir: string, workspaceDir: string): boolean {
  if (setting.key !== "core.worktree") return isPlainRepositorySetting(setting);
  if (path.isAbsolute(setting.value)) return false;
  const relative = path.relative(workspaceDir, path.resolve(repositoryDir, setting.value));
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function isPlainRepositorySettingsFile(file: string, repositoryDir: string, workspaceDir: string): Promise<boolean> {
  const settings = await readRepositorySettingsFile(file);
  return settings !== null && settings.every((setting) => isPlainSettingIn(setting, repositoryDir, workspaceDir));
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;
}

export async function readPlainRepositorySettingsText(file: string, repositoryDir: string, workspaceDir: string): Promise<string | null> {
  const settings = await readRepositorySettingsFile(file);
  if (!settings) return null;
  return settings.filter((setting) => isPlainSettingIn(setting, repositoryDir, workspaceDir) && !/[\r\0]/.test(setting.value)).map(({ key, value }) => {
    const first = key.indexOf(".");
    const last = key.lastIndexOf(".");
    const subsection = first === last ? "" : ` "${key.slice(first + 1, last).replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
    return `[${key.slice(0, first)}${subsection}]\n\t${key.slice(last + 1)} = ${quote(value)}\n`;
  }).join("");
}
