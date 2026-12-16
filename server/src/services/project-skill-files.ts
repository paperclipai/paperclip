import { promises as fs } from "node:fs";
import path from "node:path";
import {
  isOutsideFolderError, isWithinFolder, OutsideFolderError, readFileWithinFolder, removeWithinFolder, resolveWithinFolder, withParentFolder,
  writeFileWithinFolder, type FolderLinks,
} from "@paperclipai/adapter-utils/folder-files";
import { unprocessable } from "../errors.js";

export type ProjectFolder = { root: string; relative: string; links: FolderLinks };
export type SkillFolder = { directory: string; project: ProjectFolder | null };
export type LeftOutSkillFile = { path: string; isOutside: boolean };

const toPortable = (value: string) => value.split(path.sep).join("/");
const below = (folder: ProjectFolder, relative: string) => path.posix.join(folder.relative, relative);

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
    if (known.has(ancestor) || known.has(await fs.realpath(ancestor).catch(() => ancestor))) {
      return { root: ancestor, relative: toPortable(path.relative(ancestor, directory)), links };
    }
  }
  return null;
}

export function skillFileLinkError(error: unknown): unknown {
  if (!isOutsideFolderError(error)) return error;
  return error.leadsOutside
    ? unprocessable("This file points outside the project, so Paperclip doesn't use it.", { code: "skill_file_outside_project" })
    : unprocessable("This file is a link. Replace it with a real file to use it here.", { code: "skill_file_is_link" });
}

export async function resolveSkillDirectory({ directory, project }: SkillFolder): Promise<string | null> {
  if (!project) return directory;
  return resolveWithinFolder(project.root, project.relative, project.links).catch(() => null);
}

export async function assertSkillPathInside({ project }: SkillFolder, relative: string): Promise<void> {
  if (!project) return;
  await resolveWithinFolder(project.root, below(project, relative), project.links).catch((error) => {
    if (isOutsideFolderError(error)) throw skillFileLinkError(error);
  });
}

export async function isUsableSkillFolder(folder: SkillFolder): Promise<boolean> {
  const directory = await resolveSkillDirectory(folder);
  if (!directory) return false;
  if (await isSkillPathOutside(folder, "SKILL.md")) return true;
  return Boolean((await fs.stat(path.join(directory, "SKILL.md")).catch(() => null))?.isFile());
}

export async function isSkillPathOutside({ project }: SkillFolder, relative = ""): Promise<boolean> {
  if (!project) return false;
  return resolveWithinFolder(project.root, below(project, relative), project.links).then(() => false, isOutsideFolderError);
}

export async function readSkillFolderFile({ directory, project }: SkillFolder, relative: string): Promise<{ bytes: Buffer; mode: number }> {
  if (project) return readFileWithinFolder(project.root, below(project, relative), project.links);
  const target = path.resolve(directory, relative);
  return { bytes: await fs.readFile(target), mode: (await fs.stat(target)).mode };
}

async function changeableRoot({ project }: SkillFolder): Promise<string | null> {
  return project && await resolveWithinFolder(project.root, project.relative, project.links);
}

const refuseOutside = (error: unknown): never => {
  throw skillFileLinkError(error);
};

export async function assertSkillFileChangeable(folder: SkillFolder, relative: string): Promise<void> {
  if (!folder.project) return;
  await changeableRoot(folder).then((root) => resolveWithinFolder(root!, relative)).catch((error) => {
    if (isOutsideFolderError(error)) throw skillFileLinkError(error);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
}

export async function writeSkillFolderFile(folder: SkillFolder, relative: string, bytes: Uint8Array, mode: number): Promise<void> {
  const root = await changeableRoot(folder).catch(refuseOutside);
  if (root) return writeFileWithinFolder(root, relative, bytes, mode).catch(refuseOutside);
  const target = path.resolve(folder.directory, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, bytes);
  await fs.chmod(target, mode);
}

export async function removeFromSkillFolder(folder: SkillFolder, relative: string, options: { recursive?: boolean; force?: boolean }): Promise<void> {
  const root = await changeableRoot(folder).catch(refuseOutside);
  if (root) return removeWithinFolder(root, relative, options).catch(refuseOutside);
  await fs.rm(path.resolve(folder.directory, relative), options);
}

export async function copySkillFolderEntry(folder: SkillFolder, relative: string, backup: string, direction: "save" | "restore"): Promise<void> {
  const copy = (target: string) => {
    const [from, to] = direction === "save" ? [target, backup] : [backup, target];
    return fs.cp(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  };
  const root = await changeableRoot(folder).catch(refuseOutside);
  if (!root) return copy(path.resolve(folder.directory, relative));
  await withParentFolder(root, relative, { create: direction === "restore" }, async (target) => {
    if ((await fs.lstat(target).catch(() => null))?.isSymbolicLink()) throw new OutsideFolderError(relative);
    await copy(target);
  }).catch(refuseOutside);
}

async function leftOutLink({ project }: SkillFolder, directory: string, absolutePath: string): Promise<LeftOutSkillFile> {
  const root = await fs.realpath(project!.root);
  const target = await fs.realpath(absolutePath).catch(() => null);
  return { path: toPortable(path.relative(directory, absolutePath)), isOutside: target === null || !isWithinFolder(root, target) };
}

export async function listSkillFolder(
  folder: SkillFolder, subdirectories: readonly string[] | null, leftOut: LeftOutSkillFile[] = [],
): Promise<string[] | null> {
  const { project } = folder;
  const directory = project ? await resolveWithinFolder(project.root, project.relative, project.links) : folder.directory;
  if (project && await isSkillPathOutside(folder, "SKILL.md")) leftOut.push(await leftOutLink(folder, directory, path.join(directory, "SKILL.md")));
  else if (!(await fs.stat(path.join(directory, "SKILL.md")).catch(() => null))?.isFile()) return null;
  const files = new Set(["SKILL.md"]);
  const walk = async (current: string): Promise<void> => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const absolutePath = path.join(current, entry.name);
      const relative = toPortable(path.relative(directory, absolutePath));
      if (entry.isDirectory()) await walk(absolutePath);
      else if (entry.isFile()) files.add(relative);
      else if (project && entry.isSymbolicLink() && relative !== "SKILL.md") leftOut.push(await leftOutLink(folder, directory, absolutePath));
    }
  };
  if (!subdirectories) await walk(directory);
  else for (const name of subdirectories) {
    const start = path.join(directory, name);
    if (project && await isSkillPathOutside(folder, name)) leftOut.push(await leftOutLink(folder, directory, start));
    else if ((await fs.stat(start).catch(() => null))?.isDirectory()) await walk(start);
  }
  return [...files];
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
