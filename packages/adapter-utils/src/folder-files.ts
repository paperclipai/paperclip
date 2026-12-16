import { constants, promises as fs } from "node:fs";
import path from "node:path";

export type FolderLinks = "inside" | "none";

export class OutsideFolderError extends Error {
  readonly code = "OUTSIDE_FOLDER";
  constructor(readonly relativePath: string, readonly leadsOutside = true) {
    super(`${relativePath || "The folder"} is a link, or it leads outside its folder.`);
  }
}

export function isOutsideFolderError(error: unknown): error is OutsideFolderError {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "OUTSIDE_FOLDER";
}

const HANDLE_PATHS = process.platform === "linux" ? "/proc/self/fd" : null;
const CAN_OPEN_FOLDERS = process.platform !== "win32";

export function isWithinFolder(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

function partsOf(relative: string): string[] {
  const parts = relative.split("/").filter((part) => part !== "" && part !== ".");
  if (path.isAbsolute(relative) || relative.includes("\0") || parts.includes("..")) throw new OutsideFolderError(relative);
  return parts;
}

async function assertNoLinks(root: string, parts: string[]): Promise<void> {
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    if (!(await fs.lstat(current)).isSymbolicLink()) continue;
    const target = await fs.realpath(path.join(root, ...parts)).catch(() => null);
    throw new OutsideFolderError(parts.join("/"), target === null || !isWithinFolder(root, target));
  }
}

export async function resolveWithinFolder(root: string, relative: string, links: FolderLinks = "none"): Promise<string> {
  const parts = partsOf(relative);
  const canonicalRoot = await fs.realpath(root);
  const lexical = path.join(canonicalRoot, ...parts);
  if (links === "none") await assertNoLinks(canonicalRoot, parts);
  const resolved = await fs.realpath(lexical);
  if (!isWithinFolder(canonicalRoot, resolved)) throw new OutsideFolderError(relative);
  return resolved;
}

async function isAt(handle: fs.FileHandle, location: string): Promise<boolean> {
  if (HANDLE_PATHS) return await fs.readlink(`${HANDLE_PATHS}/${handle.fd}`) === location;
  const [opened, current, resolved] = await Promise.all([
    handle.stat({ bigint: true }),
    fs.lstat(location, { bigint: true }).catch(() => null),
    fs.realpath(location).catch(() => null),
  ]);
  return current !== null && resolved === location && opened.dev === current.dev && opened.ino === current.ino;
}

async function openAt(location: string, flags: number, relative: string): Promise<fs.FileHandle> {
  return fs.open(location, flags | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
    throw error.code === "ELOOP" || error.code === "EMLINK" ? new OutsideFolderError(relative) : error;
  });
}

export async function readFileWithinFolder(
  root: string, relative: string, links: FolderLinks = "none",
): Promise<{ bytes: Buffer; mode: number }> {
  const location = await resolveWithinFolder(root, relative, links);
  const handle = await openAt(location, constants.O_RDONLY | constants.O_NONBLOCK, relative);
  try {
    const stat = await handle.stat();
    if (!await isAt(handle, location)) throw new OutsideFolderError(relative);
    if (!stat.isFile()) throw Object.assign(new Error(`${relative} is not a file.`), { code: stat.isDirectory() ? "EISDIR" : "EINVAL" });
    return { bytes: await handle.readFile(), mode: stat.mode };
  } finally {
    await handle.close();
  }
}

export async function withParentFolder<T>(
  root: string, relative: string, options: { create?: boolean }, use: (target: string) => Promise<T>,
): Promise<T> {
  const parts = partsOf(relative);
  const name = parts.pop();
  if (name === undefined) throw new OutsideFolderError(relative);
  const flags = constants.O_RDONLY | constants.O_DIRECTORY;
  let location = await fs.realpath(root);
  let handle = CAN_OPEN_FOLDERS ? await openAt(location, flags, relative) : null;
  const inCurrent = (entry: string) => path.join(HANDLE_PATHS && handle ? `${HANDLE_PATHS}/${handle.fd}` : location, entry);
  try {
    for (const part of parts) {
      const folder = inCurrent(part);
      if (options.create) {
        await fs.mkdir(folder).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      }
      if ((await fs.lstat(folder)).isSymbolicLink()) throw new OutsideFolderError(relative);
      if (handle) {
        const next = await openAt(folder, flags, relative);
        await handle.close();
        handle = next;
      }
      location = path.join(location, part);
    }
    if (handle ? !await isAt(handle, location) : await fs.realpath(location) !== location) throw new OutsideFolderError(relative);
    return await use(inCurrent(name));
  } finally {
    await handle?.close();
  }
}

export async function writeFileWithinFolder(root: string, relative: string, bytes: Uint8Array, mode: number): Promise<void> {
  await withParentFolder(root, relative, { create: true }, async (target) => {
    const handle = await openAt(target, constants.O_WRONLY | constants.O_CREAT | constants.O_NONBLOCK, relative);
    try {
      if (!(await handle.stat()).isFile()) throw Object.assign(new Error(`${relative} is not a file.`), { code: "EINVAL" });
      await handle.truncate(0);
      await handle.writeFile(bytes);
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
  });
}

export async function removeWithinFolder(root: string, relative: string, options: { recursive?: boolean; force?: boolean } = {}): Promise<void> {
  await withParentFolder(root, relative, {}, async (target) => {
    const stat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (options.force && error.code === "ENOENT") return null;
      throw error;
    });
    if (stat?.isSymbolicLink()) throw new OutsideFolderError(relative);
    if (stat) await fs.rm(target, options);
  });
}
