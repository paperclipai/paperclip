import { promises as fs } from "node:fs";
import path from "node:path";
import { isOutsideFolderError, readFolderPermissions, setFolderMode, type FolderPermissions } from "./folder-files.js";
import { nameSome } from "./restored-repositories.js";

export const isNotPermitted = (error: unknown) => ["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException)?.code ?? "");

const parentOf = (relative: string) => relative.slice(0, Math.max(0, relative.lastIndexOf("/")));

async function isFolder(file: string): Promise<boolean> {
  return (await fs.lstat(file).catch(() => null))?.isDirectory() ?? false;
}

export async function assertFolderCanBeDeleted(folder: string): Promise<void> {
  await fs.access(folder, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) if (entry.isDirectory()) await assertFolderCanBeDeleted(path.join(folder, entry.name));
}

export class ReadOnlyFolders {
  private opened: FolderPermissions[] = [];
  private notRestored: FolderPermissions[] = [];
  private openedFor: string | null = null;
  constructor(private readonly root: string, private readonly journal: string) {}

  async restoreEarlier(): Promise<void> {
    const text = await fs.readFile(this.journal, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (text === null) return;
    for (const line of text.split("\n")) {
      try { if (line) this.opened.push(JSON.parse(line) as FolderPermissions); } catch { break; }
    }
    await this.close();
  }

  async write(relative: string, work: () => Promise<void>): Promise<void> {
    if (this.openedFor !== parentOf(relative)) await this.close();
    try {
      return await work();
    } catch (error) {
      if (!isNotPermitted(error)) throw error;
      await this.close();
      if (!await this.open(relative).catch((failure: unknown) => { if (isOutsideFolderError(failure) || isNotPermitted(failure)) return false; throw failure; })) throw error;
      await work();
    }
  }

  async close(): Promise<void> {
    for (const permissions of [...this.opened].reverse()) {
      await setFolderMode(this.root, permissions, permissions.mode).catch((error: unknown) => {
        if (!isNotPermitted(error)) throw error;
        this.notRestored.push(permissions);
      });
    }
    if (this.opened.length > 0) {
      if (this.notRestored.length > 0) await this.note(this.notRestored);
      else await fs.rm(this.journal, { force: true });
    }
    this.opened = [];
    this.openedFor = null;
  }

  private async open(relative: string): Promise<boolean> {
    let parent = parentOf(relative);
    while (parent && !await fs.lstat(path.join(this.root, parent)).catch(() => null)) parent = parentOf(parent);
    const locked = (await Promise.all([parent, ...await this.foldersIn(relative)].map((folder) => readFolderPermissions(this.root, folder))))
      .filter(({ mode }) => (mode & 0o300) !== 0o300);
    if (locked.length === 0) return false;
    await this.note([...this.notRestored, ...locked]);
    this.opened = locked;
    this.openedFor = parentOf(relative);
    for (const permissions of locked) await setFolderMode(this.root, permissions, permissions.mode | 0o700);
    return true;
  }

  private async note(folders: FolderPermissions[]): Promise<void> {
    const temporary = `${this.journal}.new`;
    const file = await fs.open(temporary, "w", 0o600);
    try {
      await file.writeFile(folders.map((permissions) => `${JSON.stringify(permissions)}\n`).join(""));
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(temporary, this.journal);
  }

  private async foldersIn(relative: string): Promise<string[]> {
    if (!await isFolder(path.join(this.root, relative))) return [];
    const found = [relative];
    for (const folder of found) {
      for (const entry of await fs.readdir(path.join(this.root, folder), { withFileTypes: true })) if (entry.isDirectory()) found.push(`${folder}/${entry.name}`);
    }
    return found;
  }
}

export function describeUnwrittenFiles(entries: readonly string[], unreplaced: readonly string[] = []): string | null {
  const reasons = [
    ...entries.length > 0 ? [`could not change some files in the workspace, because it has no permission: ${nameSome(entries)}.`] : [],
    ...unreplaced.length > 0 ? [`did not replace some folders with the file or link from the run, because they have files that Paperclip does not copy, for example installed packages: ${nameSome(unreplaced)}.`] : [],
  ];
  return reasons.length === 0 ? null : `[paperclip] ${reasons.map((reason) => `Paperclip ${reason}`).join(" ")} The local versions stay. It copied all other files.\n`;
}
