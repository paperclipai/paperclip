import { constants, promises as fs } from "node:fs";
import path from "node:path";

export type FolderRoot = string | { path: string; limit: string };
export type FolderLinks = "inside" | "none";
export type FolderEntry = { name: string; kind: "file" | "folder" | "link" | "other" };
export type FolderFile = { bytes: Buffer; mode: number; modifiedAt: Date };

export class OutsideFolderError extends Error {
  readonly code = "OUTSIDE_FOLDER";
  constructor(readonly relativePath: string, readonly leadsOutside = true) {
    super(leadsOutside ? `${relativePath} points outside its folder.` : `${relativePath} is a link.`);
    this.name = "OutsideFolderError";
  }
}

export function isOutsideFolderError(error: unknown): error is OutsideFolderError {
  return error instanceof OutsideFolderError;
}

const HANDLE_PATHS = process.platform === "linux" ? "/proc/self/fd" : null;
const CAN_OPEN_FOLDERS = process.platform !== "win32";
const NO_FOLLOW = process.platform === "win32" ? 0 : constants.O_NOFOLLOW ?? 0;
const FOLDER_FLAGS = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | NO_FOLLOW;

type OpenFolder = { handle: fs.FileHandle | null; location: string };
const entryPath = ({ handle, location }: OpenFolder, name: string) =>
  path.join(HANDLE_PATHS && handle ? `${HANDLE_PATHS}/${handle.fd}` : location, name);

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

function partsOf(relative: string): string[] {
  const parts = relative.split("/").filter((part) => part !== "" && part !== ".");
  const isForeign = process.platform === "win32" && /[\\:]/.test(relative);
  if (path.isAbsolute(relative) || relative.includes("\0") || parts.includes("..") || isForeign) throw new OutsideFolderError(relative);
  return parts;
}

const rootPath = (root: FolderRoot) => typeof root === "string" ? root : root.path;
const limitOf = (root: FolderRoot) => typeof root === "string" ? [] : partsOf(root.limit);

async function linkError(root: FolderRoot, parts: string[]): Promise<OutsideFolderError> {
  const [from, target] = await Promise.all([rootPath(root), path.join(rootPath(root), ...parts)].map((entry) => fs.realpath(entry).catch(() => null)));
  return new OutsideFolderError(parts.join("/"), !from || !target || !isWithin(path.join(from, ...limitOf(root)), target));
}

async function assertUnmoved({ handle, location }: OpenFolder, relative: string): Promise<void> {
  if (HANDLE_PATHS && handle) return;
  const [opened, current, resolved] = await Promise.all([
    handle?.stat({ bigint: true }),
    fs.lstat(location, { bigint: true }).catch(() => null),
    fs.realpath(location).catch(() => null),
  ]);
  if (current === null || resolved !== location || (opened && (opened.dev !== current.dev || opened.ino !== current.ino))) {
    throw new OutsideFolderError(relative);
  }
}

async function openFolder(parent: OpenFolder, name: string, linked: () => Promise<OutsideFolderError>): Promise<OpenFolder> {
  const target = entryPath(parent, name);
  const isLink = async () => (await fs.lstat(target)).isSymbolicLink();
  if (await isLink()) throw await linked();
  const location = path.join(parent.location, name);
  if (!CAN_OPEN_FOLDERS) return { handle: null, location };
  const handle = await fs.open(target, FOLDER_FLAGS).catch(async (error) => {
    throw await isLink().catch(() => false) ? await linked() : error;
  });
  return { handle, location };
}

async function inFolder<T>(root: FolderRoot, parts: string[], create: boolean, use: (folder: OpenFolder) => Promise<T>): Promise<T> {
  const location = await fs.realpath(rootPath(root));
  let folder: OpenFolder = { handle: CAN_OPEN_FOLDERS ? await fs.open(location, FOLDER_FLAGS) : null, location };
  try {
    for (const [index, part] of parts.entries()) {
      if (create) {
        await assertUnmoved(folder, parts.join("/"));
        await fs.mkdir(entryPath(folder, part)).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      }
      const next = await openFolder(folder, part, () => linkError(root, parts.slice(0, index + 1)));
      await folder.handle?.close();
      folder = next;
    }
    await assertUnmoved(folder, parts.join("/"));
    return await use(folder);
  } finally {
    await folder.handle?.close();
  }
}

async function locate(root: FolderRoot, relative: string, links: FolderLinks): Promise<string[]> {
  const [parts, limit] = [partsOf(relative), limitOf(root)];
  if (links === "none") {
    if (limit.some((part, index) => parts[index] !== part)) throw new OutsideFolderError(relative);
    return parts;
  }
  await inFolder(root, limit, false, async () => {});
  const canonicalRoot = await fs.realpath(rootPath(root));
  const resolved = await fs.realpath(path.join(canonicalRoot, ...parts)).catch(async (error: NodeJS.ErrnoException) => {
    let current = canonicalRoot;
    for (const part of parts) {
      current = path.join(current, part);
      const stat = await fs.lstat(current).catch(() => null);
      if (stat?.isSymbolicLink() && !await fs.realpath(current).catch(() => null)) throw new OutsideFolderError(relative);
    }
    throw error;
  });
  if (!isWithin(path.join(canonicalRoot, ...limit), resolved)) throw new OutsideFolderError(relative);
  return path.relative(canonicalRoot, resolved).split(path.sep).filter(Boolean);
}

async function inParentFolder<T>(
  root: FolderRoot, relative: string, options: { create?: boolean; links?: FolderLinks },
  use: (parent: OpenFolder, name: string, linked: () => Promise<OutsideFolderError>) => Promise<T>,
): Promise<T> {
  const parts = await locate(root, relative, options.links ?? "none");
  const name = parts.at(-1);
  if (name === undefined) throw new OutsideFolderError(relative);
  return inFolder(root, parts.slice(0, -1), options.create ?? false, (parent) => use(parent, name, () => linkError(root, parts)));
}

async function openFile(
  parent: OpenFolder, name: string, flags: number, linked: () => Promise<OutsideFolderError>,
): Promise<fs.FileHandle> {
  const target = entryPath(parent, name);
  let openFlags = flags | NO_FOLLOW | (constants.O_NONBLOCK ?? 0);
  if (!NO_FOLLOW) {
    const existing = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (existing?.isSymbolicLink()) throw await linked();
    if (flags & constants.O_CREAT) openFlags = existing ? openFlags & ~constants.O_CREAT : openFlags | constants.O_EXCL;
  }
  const handle = await fs.open(target, openFlags).catch(async (error: NodeJS.ErrnoException) => {
    throw error.code === "ELOOP" || error.code === "EMLINK" ? await linked() : error;
  });
  try {
    if (!HANDLE_PATHS) await assertUnmoved({ handle, location: path.join(parent.location, name) }, name);
    const stat = await handle.stat();
    if (!stat.isFile()) throw Object.assign(new Error(`${name} is not a file.`), { code: stat.isDirectory() ? "EISDIR" : "EINVAL" });
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function entriesOf(folder: OpenFolder, relative: string): Promise<FolderEntry[]> {
  const entries = await fs.readdir(entryPath(folder, "."), { withFileTypes: true });
  await assertUnmoved(folder, relative);
  return entries.map((entry) => ({ name: entry.name,
    kind: entry.isSymbolicLink() ? "link" : entry.isDirectory() ? "folder" : entry.isFile() ? "file" : "other" }));
}

export async function findWithinFolder(root: FolderRoot, relative: string, links: FolderLinks = "none"): Promise<{ relative: string; kind: FolderEntry["kind"] }> {
  const parts = await locate(root, relative, links);
  const name = parts.at(-1);
  if (name === undefined) return { relative: "", kind: "folder" };
  return inFolder(root, parts.slice(0, -1), false, async (parent) => {
    const stat = await fs.lstat(entryPath(parent, name));
    if (stat.isSymbolicLink()) throw await linkError(root, parts);
    return { relative: parts.join("/"), kind: stat.isDirectory() ? "folder" : stat.isFile() ? "file" : "other" };
  });
}

export async function readFileWithinFolder(root: FolderRoot, relative: string, links: FolderLinks = "none"): Promise<FolderFile> {
  return inParentFolder(root, relative, { links }, async (parent, name, linked) => {
    const handle = await openFile(parent, name, constants.O_RDONLY, linked);
    try {
      const stat = await handle.stat();
      return { bytes: await handle.readFile(), mode: stat.mode, modifiedAt: stat.mtime };
    } finally {
      await handle.close();
    }
  });
}

export async function listWithinFolder(root: FolderRoot, relative: string, links: FolderLinks = "none"): Promise<FolderEntry[]> {
  return inFolder(root, await locate(root, relative, links), false, (folder) => entriesOf(folder, relative));
}

export async function readLinkWithinFolder(root: FolderRoot, relative: string): Promise<string> {
  return inParentFolder(root, relative, {}, (parent, name) => fs.readlink(entryPath(parent, name)));
}

export async function createFolderWithinFolder(root: FolderRoot, relative: string): Promise<void> {
  await inFolder(root, partsOf(relative), true, async () => {});
}

export async function createLinkWithinFolder(root: FolderRoot, relative: string, target: string): Promise<void> {
  await inParentFolder(root, relative, { create: true }, (parent, name) => fs.symlink(target, entryPath(parent, name)));
}

export async function writeFileWithinFolder(
  root: FolderRoot, relative: string, bytes: Uint8Array, mode: number, modifiedAt?: Date,
): Promise<void> {
  await inParentFolder(root, relative, { create: true }, async (parent, name, linked) => {
    const handle = await openFile(parent, name, constants.O_WRONLY | constants.O_CREAT, linked);
    try {
      await handle.truncate(0);
      await handle.writeFile(bytes);
      await handle.chmod(mode);
      if (modifiedAt) await handle.utimes(modifiedAt, modifiedAt);
    } finally {
      await handle.close();
    }
  });
}

async function removeEntry(parent: OpenFolder, name: string, linked: () => Promise<OutsideFolderError>): Promise<void> {
  const target = entryPath(parent, name);
  if (!(await fs.lstat(target)).isDirectory()) {
    await assertUnmoved(parent, name);
    return fs.unlink(target);
  }
  const folder = await openFolder(parent, name, linked);
  try {
    for (const entry of await entriesOf(folder, name)) await removeEntry(folder, entry.name, linked);
  } finally {
    await folder.handle?.close();
  }
  await assertUnmoved(parent, name);
  await fs.rmdir(target);
}

export async function removeWithinFolder(root: FolderRoot, relative: string, options: { recursive?: boolean; force?: boolean } = {}): Promise<void> {
  await inParentFolder(root, relative, {}, async (parent, name, linked) => {
    const stat = await fs.lstat(entryPath(parent, name)).catch((error: NodeJS.ErrnoException) => {
      if (options.force && error.code === "ENOENT") return null;
      throw error;
    });
    if (stat?.isSymbolicLink()) throw await linked();
    if (stat?.isDirectory() && !options.recursive) throw Object.assign(new Error(`${relative} is a folder.`), { code: "EISDIR" });
    if (stat) await removeEntry(parent, name, linked);
  });
}
