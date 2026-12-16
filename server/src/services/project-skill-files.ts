import { promises as fs } from "node:fs";
import path from "node:path";
import {
  createFolderWithinFolder, createLinkWithinFolder, findWithinFolder, isOutsideFolderError, listWithinFolder, OutsideFolderError,
  readFileWithinFolder, readLinkWithinFolder, removeWithinFolder, writeFileWithinFolder, type FolderEntry, type FolderLinks, type FolderRoot,
} from "@paperclipai/adapter-utils/folder-files";
import { hostProcessesRestricted } from "@paperclipai/adapter-utils/host-process-policy";
import { unprocessable } from "../errors.js";

export type ProjectFolder = { root: FolderRoot; relative: string; links: FolderLinks };
export type SkillFolder = { directory: string; project: ProjectFolder | null };
export type LeftOutSkillFile = { path: string; isOutside: boolean };

const toPortable = (value: string) => value.split(path.sep).join("/");

export async function findProjectFolder(directory: string, roots: string[], links: FolderLinks): Promise<ProjectFolder | null> {
  const known = new Set<string>();
  for (const root of roots) {
    const resolved = path.resolve(root);
    known.add(resolved);
    known.add(await fs.realpath(resolved).catch(() => resolved));
  }
  const ancestors: string[] = [];
  for (let current = path.resolve(directory); ; current = path.dirname(current)) {
    ancestors.unshift(current);
    if (current === path.dirname(current)) break;
  }
  for (const ancestor of ancestors) {
    const canonical = await fs.realpath(ancestor).catch(() => ancestor);
    if (!known.has(ancestor) && !known.has(canonical)) continue;
    const parts = path.relative(ancestor, directory).split(path.sep).filter(Boolean);
    const limit = parts.map((_part, index) => parts.slice(0, index + 1)).findLast((prefix) =>
      known.has(path.join(ancestor, ...prefix)) || known.has(path.join(canonical, ...prefix))) ?? [];
    return { root: { path: canonical, limit: limit.join("/") }, relative: parts.join("/"), links };
  }
  return null;
}

function outsideEveryProject(directory: string): ProjectFolder {
  return { root: directory, relative: "..", links: "none" };
}

async function realPathBehindLinks(directory: string): Promise<string | null> {
  const parts = directory.split(path.sep);
  for (let length = 3; length <= parts.length; length += 1) {
    const stat = await fs.lstat(parts.slice(0, length).join(path.sep)).catch(() => null);
    if (stat?.isSymbolicLink()) return fs.realpath(directory).catch(() => directory);
  }
  return null;
}

export async function skillFolderInProject(
  directory: string, roots: string[], options: { links: FolderLinks; mustBeKnown: boolean },
): Promise<SkillFolder> {
  const project = await findProjectFolder(directory, roots, options.links);
  if (project) return { directory, project };
  const real = await realPathBehindLinks(directory);
  const realProject = real && await findProjectFolder(real, roots, options.links);
  if (realProject) return { directory: real, project: realProject };
  const isRefused = options.mustBeKnown || real !== null || await hostProcessesRestricted();
  return { directory, project: isRefused ? outsideEveryProject(directory) : null };
}

export function skillFileLinkError(error: unknown): unknown {
  if (!isOutsideFolderError(error)) return error;
  return error.leadsOutside
    ? unprocessable("This file points outside the project, so Paperclip doesn't use it.", { code: "skill_file_outside_project" })
    : unprocessable("This file is a link. Replace it with a real file to use it here.", { code: "skill_file_is_link" });
}

async function placeInProject({ root, relative, links }: ProjectFolder, name: string): Promise<[FolderRoot, string]> {
  const directory = links === "none" ? relative : (await findWithinFolder(root, relative, links)).relative;
  return [root, path.posix.join(directory, name)];
}

async function findInProject({ project }: SkillFolder, relative = "") {
  return findWithinFolder(...await placeInProject(project!, relative));
}

export async function isSkillPathOutside(folder: SkillFolder, relative = ""): Promise<boolean> {
  return folder.project !== null && await findInProject(folder, relative).then(() => false, isOutsideFolderError);
}

export async function assertSkillPathInside(folder: SkillFolder, relative: string): Promise<void> {
  if (!folder.project) return;
  await findInProject(folder, relative).catch((error) => {
    if (isOutsideFolderError(error)) throw skillFileLinkError(error);
  });
}

async function kindOf(folder: SkillFolder, relative = ""): Promise<FolderEntry["kind"] | null> {
  if (folder.project) return findInProject(folder, relative).then(({ kind }) => kind, () => null);
  const stat = await fs.stat(path.join(folder.directory, relative)).catch(() => null);
  return stat && (stat.isDirectory() ? "folder" : stat.isFile() ? "file" : "other");
}

export async function isUsableSkillFolder(folder: SkillFolder): Promise<boolean> {
  return await kindOf(folder) === "folder" && (await kindOf(folder, "SKILL.md") === "file" || await isSkillPathOutside(folder, "SKILL.md"));
}

export async function readSkillFolderFile({ directory, project }: SkillFolder, relative: string): Promise<{ bytes: Buffer; mode: number }> {
  if (project) return readFileWithinFolder(...await placeInProject(project, relative));
  const target = path.resolve(directory, relative);
  return { bytes: await fs.readFile(target), mode: (await fs.stat(target)).mode };
}

export async function listSkillFolderEntries({ directory, project }: SkillFolder, relative = ""): Promise<FolderEntry[]> {
  if (project) return listWithinFolder(...await placeInProject(project, relative));
  const entries = await fs.readdir(path.join(directory, relative), { withFileTypes: true });
  return entries.map((entry) => ({ name: entry.name,
    kind: entry.isSymbolicLink() ? "link" : entry.isDirectory() ? "folder" : entry.isFile() ? "file" : "other" }));
}

const refuseOutside = (error: unknown): never => {
  throw skillFileLinkError(error);
};

async function changeablePath(folder: SkillFolder, relative: string): Promise<[FolderRoot, string] | null> {
  return folder.project && placeInProject(folder.project, relative).catch(refuseOutside);
}

export async function assertSkillFileChangeable(folder: SkillFolder, relative: string): Promise<void> {
  const target = await changeablePath(folder, relative);
  if (target) await findWithinFolder(...target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") refuseOutside(error);
  });
}

export async function writeSkillFolderFile(folder: SkillFolder, relative: string, bytes: Uint8Array, mode: number): Promise<void> {
  const inProject = await changeablePath(folder, relative);
  if (inProject) return writeFileWithinFolder(...inProject, bytes, mode).catch(refuseOutside);
  const target = path.resolve(folder.directory, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, bytes);
  await fs.chmod(target, mode);
}

export async function removeFromSkillFolder(folder: SkillFolder, relative: string, options: { recursive?: boolean; force?: boolean }): Promise<void> {
  const inProject = await changeablePath(folder, relative);
  if (inProject) return removeWithinFolder(...inProject, options).catch(refuseOutside);
  await fs.rm(path.resolve(folder.directory, relative), options);
}

async function copyOut(root: FolderRoot, relative: string, backup: string, kind: FolderEntry["kind"]): Promise<void> {
  if (kind === "link") return fs.symlink(await readLinkWithinFolder(root, relative), backup);
  if (kind === "file") {
    const { bytes, mode, modifiedAt } = await readFileWithinFolder(root, relative);
    await fs.writeFile(backup, bytes, { flag: "wx" });
    await fs.chmod(backup, mode);
    return fs.utimes(backup, modifiedAt, modifiedAt);
  }
  if (kind !== "folder") return;
  await fs.mkdir(backup);
  for (const entry of await listWithinFolder(root, relative)) {
    await copyOut(root, `${relative}/${entry.name}`, path.join(backup, entry.name), entry.kind);
  }
}

async function copyBack(root: FolderRoot, relative: string, backup: string): Promise<void> {
  const stat = await fs.lstat(backup);
  if (stat.isDirectory()) {
    await createFolderWithinFolder(root, relative);
    for (const name of await fs.readdir(backup)) await copyBack(root, `${relative}/${name}`, path.join(backup, name));
    return;
  }
  if (!stat.isSymbolicLink()) return writeFileWithinFolder(root, relative, await fs.readFile(backup), stat.mode & 0o777, stat.mtime);
  await createLinkWithinFolder(root, relative, await fs.readlink(backup)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
}

export async function copySkillFolderEntry(folder: SkillFolder, relative: string, backup: string, direction: "save" | "restore"): Promise<void> {
  const inProject = await changeablePath(folder, relative);
  if (!inProject) {
    const target = path.resolve(folder.directory, relative);
    const [from, to] = direction === "save" ? [target, backup] : [backup, target];
    return fs.cp(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  }
  const [root, target] = inProject;
  await (direction === "restore" ? copyBack(root, target, backup)
    : findWithinFolder(root, target).then(({ kind }) => copyOut(root, target, backup, kind))).catch(refuseOutside);
}

export async function walkSkillFolder(folder: SkillFolder, current: string, files: string[], links: string[]): Promise<void> {
  for (const { name, kind } of await listSkillFolderEntries(folder, current)) {
    if (name === ".git" || name === "node_modules") continue;
    const relative = current ? `${current}/${name}` : name;
    if (kind === "folder") await walkSkillFolder(folder, relative, files, links);
    else if (kind === "file") files.push(relative);
    else if (kind === "link") links.push(relative);
  }
}

async function leftOutLink(folder: SkillFolder, relative: string): Promise<LeftOutSkillFile> {
  const error = await findInProject(folder, relative).then(() => null, (reason) => reason);
  return { path: relative, isOutside: !(error instanceof OutsideFolderError) || error.leadsOutside };
}

export async function listSkillFolder(
  folder: SkillFolder, subdirectories: readonly string[] | null, leftOut: LeftOutSkillFile[] = [],
): Promise<string[] | null> {
  if (await isSkillPathOutside(folder, "SKILL.md")) leftOut.push(await leftOutLink(folder, "SKILL.md"));
  else if (await kindOf(folder, "SKILL.md") !== "file") return null;
  const files = ["SKILL.md"];
  const links: string[] = [];
  if (!subdirectories) await walkSkillFolder(folder, "", files, links);
  else for (const name of subdirectories) {
    if (await isSkillPathOutside(folder, name)) links.push(name);
    else if (await kindOf(folder, name) === "folder") await walkSkillFolder(folder, name, files, links);
  }
  if (folder.project) for (const link of links) if (link !== "SKILL.md") leftOut.push(await leftOutLink(folder, link));
  return [...new Set(files)];
}

export function skillLinksError(name: string, links: LeftOutSkillFile[]): unknown {
  const names = links.slice(0, 20).map((link) => link.path).join(", ");
  return unprocessable(`The skill in ${name} contains links: ${names}. Replace each link with a real file or folder, then import it again.`,
    { code: "skill_contains_links" });
}

export function describeLeftOutSkillFolder(skillName: string): string {
  return `Skill "${skillName}": its folder points outside the project, so this run uses the version that Paperclip saved earlier.`;
}

export function describeLeftOutSkillFiles(skillName: string, leftOut: LeftOutSkillFile[]): string {
  const names = leftOut.slice(0, 20).map(({ path: name, isOutside }) =>
    `${name} (${isOutside ? "it points outside the project" : "it is a link"})`);
  const more = leftOut.length > names.length ? `, and ${leftOut.length - names.length} more` : "";
  const saved = leftOut.some(({ path: name }) => name === "SKILL.md") ? " For SKILL.md, the run uses the text that Paperclip saved earlier." : "";
  return `Skill "${skillName}": this run does not use ${names.join(", ")}${more}.${saved} Replace each link with a real file or folder to use it.`;
}
