import { promises as fs } from "node:fs";
import path from "node:path";
import { isOutsideFolderError, readFolderPermissions, setFolderMode, type FolderPermissions } from "./folder-files.js";

const MAX_NAMED = 100;
const MAX_NAME_LENGTH = 60;

export const isNotPermitted = (error: unknown) => ["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException)?.code ?? "");

const parentOf = (relative: string) => relative.slice(0, Math.max(0, relative.lastIndexOf("/")));

async function isFolder(file: string): Promise<boolean> {
  return (await fs.lstat(file).catch(() => null))?.isDirectory() ?? false;
}

export class ReadOnlyFolders {
  private opened: FolderPermissions[] = [];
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
    for (const permissions of [...this.opened].reverse()) await setFolderMode(this.root, permissions, permissions.mode);
    if (this.opened.length > 0) await fs.rm(this.journal, { force: true });
    this.opened = [];
    this.openedFor = null;
  }

  private async open(relative: string): Promise<boolean> {
    let parent = parentOf(relative);
    while (parent && !await fs.lstat(path.join(this.root, parent)).catch(() => null)) parent = parentOf(parent);
    const locked = (await Promise.all([parent, ...await this.foldersIn(relative)].map((folder) => readFolderPermissions(this.root, folder))))
      .filter(({ mode }) => (mode & 0o300) !== 0o300);
    if (locked.length === 0) return false;
    const file = await fs.open(this.journal, "w", 0o600);
    try {
      await file.writeFile(locked.map((permissions) => `${JSON.stringify(permissions)}\n`).join(""));
      await file.sync();
    } finally {
      await file.close();
    }
    this.opened = locked;
    this.openedFor = parentOf(relative);
    for (const permissions of locked) await setFolderMode(this.root, permissions, permissions.mode | 0o700);
    return true;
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

export function describeUnwrittenFiles(entries: readonly string[]): string | null {
  if (entries.length === 0) return null;
  const named = entries.slice(0, MAX_NAMED).map((relative) => JSON.stringify(relative.length > MAX_NAME_LENGTH * 2 ? `${relative.slice(0, MAX_NAME_LENGTH)}...${relative.slice(-MAX_NAME_LENGTH)}` : relative));
  const more = entries.length - named.length;
  return `[paperclip] Paperclip could not change some files in the workspace, because it has no permission: ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}. The local versions stay. It copied all other files.\n`;
}
