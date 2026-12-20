import { randomUUID } from "node:crypto";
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

export async function readFileHead(handle: fs.FileHandle, maxBytes: number): Promise<Buffer> {
  const buffer = Buffer.alloc(maxBytes);
  let length = 0;
  while (length < maxBytes) {
    const { bytesRead } = await handle.read(buffer, length, maxBytes - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

export async function readFileWithinFolder(
  root: FolderRoot, relative: string, links: FolderLinks = "none", maxBytes?: number,
): Promise<FolderFile> {
  return inParentFolder(root, relative, { links }, async (parent, name, linked) => {
    const handle = await openFile(parent, name, constants.O_RDONLY, linked);
    try {
      const stat = await handle.stat();
      const bytes = maxBytes === undefined ? await handle.readFile() : await readFileHead(handle, maxBytes);
      return { bytes, mode: stat.mode, modifiedAt: stat.mtime };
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

export async function replaceFileWithinFolder(root: FolderRoot, relative: string, bytes: Uint8Array, mode: number): Promise<void> {
  await inParentFolder(root, relative, { create: true }, async (parent, name, linked) => {
    const temporary = `${name}.tmp-${process.pid}-${randomUUID()}`;
    const handle = await openFile(parent, temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, linked);
    try {
      await handle.writeFile(bytes);
      await handle.chmod(mode);
      await assertUnmoved(parent, relative);
      await fs.rename(entryPath(parent, temporary), entryPath(parent, name));
    } catch (error) {
      await assertUnmoved(parent, relative);
      await fs.rm(entryPath(parent, temporary), { force: true });
      throw error;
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

export type FolderPermissions = { relative: string; mode: number; dev: string; ino: string };

async function permissionsOf(folder: OpenFolder, relative: string): Promise<FolderPermissions> {
  const stat = await (folder.handle ? folder.handle.stat({ bigint: true }) : fs.lstat(folder.location, { bigint: true }));
  return { relative, mode: Number(stat.mode) & 0o7777, dev: String(stat.dev), ino: String(stat.ino) };
}

export async function readFolderPermissions(root: FolderRoot, relative: string): Promise<FolderPermissions> {
  return await inFolder(root, await locate(root, relative, "none"), false, (folder) => permissionsOf(folder, relative));
}

export async function setFolderMode(root: FolderRoot, { relative, dev, ino }: FolderPermissions, mode: number): Promise<void> {
  await inFolder(root, await locate(root, relative, "none"), false, async (folder) => {
    const current = await permissionsOf(folder, relative);
    if (current.dev !== dev || current.ino !== ino || current.mode === mode) return;
    await (folder.handle ? folder.handle.chmod(mode) : fs.chmod(folder.location, mode));
  }).catch((error: NodeJS.ErrnoException) => {
    if (!isOutsideFolderError(error) && error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
}

export async function copyFolderWithinFolder(source: string, root: FolderRoot, relative: string): Promise<void> {
  const from = await fs.realpath(source);
  const target = path.join(await fs.realpath(rootPath(root)), ...partsOf(relative));
  if (isWithin(from, target) || isWithin(target, from)) throw new Error(`${relative} can't be a copy of ${source}, because that would copy a folder into itself.`);
  const copy = async (current: string): Promise<void> => {
    await createFolderWithinFolder(root, path.posix.join(relative, current));
    for (const { name, kind } of await listWithinFolder(source, current)) {
      const entry = path.posix.join(current, name);
      if (kind === "folder") await copy(entry);
      if (kind !== "file") continue;
      const { bytes, mode } = await readFileWithinFolder(source, entry);
      await writeFileWithinFolder(root, path.posix.join(relative, entry), bytes, mode & 0o777);
    }
  };
  await copy("");
}

const MAX_LINKS = 40;

const LANDED = "\0";

export type PathStep = { kind: "entry" | "link" | "missing" | "landed" | "end"; location: string; index: number };

export const pathSegments = (value: string) => value.split(process.platform === "win32" ? /[\\/]/ : "/").filter((part) => part !== "" && part !== ".");
const isSameName = (left: string, right: string) => left.normalize("NFC").toLowerCase() === right.normalize("NFC").toLowerCase();

export async function* followPath(directory: string): AsyncGenerator<PathStep> {
  let current = path.parse(directory).root;
  let links = 0;
  for (const [index, part] of pathSegments(directory.slice(current.length)).entries()) {
    const pending = [part];
    for (let name = pending.shift(); name !== undefined; name = pending.shift()) {
      if (name === LANDED) {
        yield { kind: "landed", location: current, index };
        continue;
      }
      if (name === "..") {
        current = path.dirname(current);
        continue;
      }
      const location = path.join(current, name);
      const stat = await fs.lstat(location).catch(() => null);
      const target = stat?.isSymbolicLink() && links++ < MAX_LINKS ? await fs.readlink(location).catch(() => null) : null;
      if (target !== null) {
        yield { kind: "link", location, index };
        const targetRoot = path.isAbsolute(target) ? path.parse(target).root : "";
        if (targetRoot) current = path.resolve(targetRoot);
        pending.unshift(...pathSegments(target.slice(targetRoot.length)), LANDED);
        continue;
      }
      const real = stat ? await fs.realpath(location).catch(() => location) : location;
      current = isSameName(real, location) ? real : location;
      yield { kind: stat && !stat.isSymbolicLink() ? "entry" : "missing", location: current, index };
    }
    yield { kind: "end", location: current, index };
  }
}

export async function readInstructionsFile(
  run: { context: Record<string, unknown>; config: Record<string, unknown> }, filePath: string,
): Promise<string> {
  const workspace = run.context.paperclipWorkspace as { cwd?: unknown } | null | undefined;
  const folders: string[] = [];
  for (const folder of [workspace?.cwd, run.config.cwd]) {
    if (typeof folder === "string" && path.isAbsolute(folder)) folders.push(await fs.realpath(folder).catch(() => path.resolve(folder)));
  }
  let root: string | undefined;
  let current = path.resolve(filePath);
  for await (const { kind, location } of followPath(current)) {
    if (kind === "link") continue;
    current = location;
    root ??= folders.find((folder) => isWithin(folder, location));
    if (root && (kind === "landed" || kind === "end") && !isWithin(root, location)) throw new OutsideFolderError(filePath);
  }
  if (!root) return fs.readFile(filePath, "utf8");
  return (await readFileWithinFolder(root, path.relative(root, current).split(path.sep).join("/"))).bytes.toString("utf8");
}
