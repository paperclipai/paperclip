import { promises as fs } from "node:fs";
import path from "node:path";
import {
  createFolderWithinFolder, createLinkWithinFolder, findWithinFolder, isOutsideFolderError, listWithinFolder, OutsideFolderError,
  readFileWithinFolder, readLinkWithinFolder, removeWithinFolder, writeFileWithinFolder, type FolderEntry, type FolderLinks, type FolderRoot,
} from "@paperclipai/adapter-utils/folder-files";
import { hostProcessesRestricted } from "@paperclipai/adapter-utils/host-process-policy";
import { unprocessable } from "../errors.js";

export type ProjectFolder = { root: FolderRoot; relative: string };
export type SkillFolder = { directory: string; project: ProjectFolder | null };
export type LeftOutSkillFile = { path: string; reason: "outside" | "link" | "changed" };

const toPortable = (value: string) => value.split(path.sep).join("/");

const SYSTEM_LINKS: ReadonlySet<string> = new Set(process.platform === "darwin" ? ["/tmp", "/var", "/etc"] : []);
const MAX_LINKS = 40;

const LANDED = "\0";

type Step = { kind: "entry" | "link" | "missing" | "landed" | "end"; location: string; index: number };

const isInside = (folder: string, candidate: string) => {
  const relative = path.relative(folder, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
};
const segmentsOf = (value: string) => value.split(process.platform === "win32" ? /[\\/]/ : "/").filter((part) => part !== "" && part !== ".");
const isSameName = (left: string, right: string) => left.normalize("NFC").toLowerCase() === right.normalize("NFC").toLowerCase();

async function* stepsTo(directory: string): AsyncGenerator<Step> {
  let current = path.parse(directory).root;
  let links = 0;
  for (const [index, part] of segmentsOf(directory.slice(current.length)).entries()) {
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
        pending.unshift(...segmentsOf(target.slice(targetRoot.length)), LANDED);
        continue;
      }
      const real = stat ? await fs.realpath(location).catch(() => location) : location;
      current = isSameName(real, location) ? real : location;
      yield { kind: stat && !stat.isSymbolicLink() ? "entry" : "missing", location: current, index };
    }
    yield { kind: "end", location: current, index };
  }
}

async function findProjects(roots: string[]): Promise<{ places: Set<string>; starts: Set<string> }> {
  const projects = await Promise.all([...new Set(roots.map((root) => path.resolve(root)))].map(async (root) => {
    if (await fs.realpath(root).catch(() => null) === root) return { place: root, real: root, links: [] };
    let [place, real] = [root, root];
    const links: string[] = [];
    const last = segmentsOf(root).length - (process.platform === "win32" ? 2 : 1);
    let isPlaceKnown = false;
    for await (const step of stepsTo(root)) {
      if (step.kind === "link" && !SYSTEM_LINKS.has(step.location)) links.push(step.location);
      if (step.index === last && !isPlaceKnown) [place, isPlaceKnown] = [step.location, true];
      real = step.location;
    }
    return { place, real, links };
  }));
  const places = new Set(projects.flatMap(({ place, real }) => [place, real]));
  const isLinkedFromProject = (link: string) => [...places].some((place) => place !== link && isInside(place, link));
  return { places, starts: new Set(projects.filter(({ links }) => !links.some(isLinkedFromProject)).map(({ real }) => real)) };
}

type FoundProject = { project: ProjectFolder | null; hasLinks: boolean; isWrittenInProject: boolean };

async function findProject(directory: string, roots: string[], links: FolderLinks): Promise<FoundProject> {
  const { places, starts } = await findProjects(roots);
  const written = path.resolve(directory);
  const parts = segmentsOf(written.slice(path.parse(written).root.length));
  let start: string | null = null;
  let innermost = "";
  let first: { index: number; tail: string[] } | null = null;
  let [hasLinks, hasLinksInProject] = [false, false];
  const isInProject = (location: string) => [...places].some((place) => isInside(place, location));
  const portable = (folder: string) => toPortable(path.relative(start!, folder));
  const found = (relative: string): FoundProject => ({ hasLinks, isWrittenInProject: first?.tail.length === 0,
    project: { root: { path: start!, limit: portable(innermost) }, relative } });
  const refused = (): FoundProject => ({ hasLinks, isWrittenInProject: first?.tail.length === 0, project: outsideEveryProject(written) });
  let current = path.parse(written).root;
  if (starts.has(current)) [start, innermost, first] = [current, current, { index: -1, tail: [] }];
  for await (const { kind, location, index } of stepsTo(written)) {
    if (kind === "link") {
      if (first && links === "none") return found([...first.tail, ...parts.slice(first.index + 1)].join("/"));
      if (start !== null && (isInside(innermost, location) ? places.has(location) : isInProject(location))) return refused();
      hasLinks ||= !SYSTEM_LINKS.has(location);
      hasLinksInProject ||= start !== null;
      continue;
    }
    current = location;
    if (start === null) {
      if (starts.has(location)) start = innermost = location;
    } else if (places.has(location) && isInside(innermost, location)) innermost = location;
    if (kind === "missing" && hasLinksInProject) return refused();
    if (start === null || (kind !== "landed" && kind !== "end")) continue;
    if (!isInside(innermost, location)) return refused();
    if (kind === "landed") continue;
    first ??= { index, tail: segmentsOf(path.relative(start, location)) };
  }
  return start === null ? { project: null, hasLinks, isWrittenInProject: false } : found(portable(current));
}

export async function findProjectFolder(directory: string, roots: string[], links: FolderLinks): Promise<ProjectFolder | null> {
  return (await findProject(directory, roots, links)).project;
}

export async function isWrittenInProject(directory: string, roots: string[]): Promise<boolean> {
  return (await findProject(directory, roots, "inside")).isWrittenInProject;
}

function outsideEveryProject(directory: string): ProjectFolder {
  return { root: directory, relative: ".." };
}

export async function skillFolderInProject(
  directory: string, roots: string[], options: { links: FolderLinks; mustBeKnown: boolean },
): Promise<SkillFolder> {
  const { project, hasLinks } = await findProject(directory, roots, options.links);
  const isRefused = !project && (options.mustBeKnown || hasLinks || await hostProcessesRestricted());
  return { directory, project: isRefused ? outsideEveryProject(directory) : project };
}

export function skillFileLinkError(error: unknown): unknown {
  if (!isOutsideFolderError(error)) return error;
  return error.leadsOutside
    ? unprocessable("This file points outside the project, so Paperclip doesn't use it.", { code: "skill_file_outside_project" })
    : unprocessable("This file is a link. Replace it with a real file to use it here.", { code: "skill_file_is_link" });
}

function placeInProject({ root, relative }: ProjectFolder, name: string): [FolderRoot, string] {
  return [root, path.posix.join(relative, name)];
}

async function findInProject({ project }: SkillFolder, relative = "") {
  return findWithinFolder(...placeInProject(project!, relative));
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
  if (project) return readFileWithinFolder(...placeInProject(project, relative));
  const target = path.resolve(directory, relative);
  return { bytes: await fs.readFile(target), mode: (await fs.stat(target)).mode };
}

export async function listSkillFolderEntries({ directory, project }: SkillFolder, relative = ""): Promise<FolderEntry[]> {
  if (project) return listWithinFolder(...placeInProject(project, relative));
  const entries = await fs.readdir(path.join(directory, relative), { withFileTypes: true });
  return entries.map((entry) => ({ name: entry.name,
    kind: entry.isSymbolicLink() ? "link" : entry.isDirectory() ? "folder" : entry.isFile() ? "file" : "other" }));
}

const refuseOutside = (error: unknown): never => {
  throw skillFileLinkError(error);
};

function changeablePath(folder: SkillFolder, relative: string): [FolderRoot, string] | null {
  return folder.project && placeInProject(folder.project, relative);
}

export async function assertSkillFileChangeable(folder: SkillFolder, relative: string): Promise<void> {
  const target = changeablePath(folder, relative);
  if (target) await findWithinFolder(...target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") refuseOutside(error);
  });
}

export async function writeSkillFolderFile(folder: SkillFolder, relative: string, bytes: Uint8Array, mode: number): Promise<void> {
  const inProject = changeablePath(folder, relative);
  if (inProject) return writeFileWithinFolder(...inProject, bytes, mode).catch(refuseOutside);
  const target = path.resolve(folder.directory, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, bytes);
  await fs.chmod(target, mode);
}

export async function removeFromSkillFolder(folder: SkillFolder, relative: string, options: { recursive?: boolean; force?: boolean }): Promise<void> {
  const inProject = changeablePath(folder, relative);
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
  const inProject = changeablePath(folder, relative);
  if (!inProject) {
    const target = path.resolve(folder.directory, relative);
    const [from, to] = direction === "save" ? [target, backup] : [backup, target];
    return fs.cp(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  }
  const [root, target] = inProject;
  await (direction === "restore" ? copyBack(root, target, backup)
    : findWithinFolder(root, target).then(({ kind }) => copyOut(root, target, backup, kind))).catch(refuseOutside);
}

function leftOutReason(error: unknown): LeftOutSkillFile["reason"] | null {
  if (isOutsideFolderError(error)) return error.leadsOutside ? "outside" : "link";
  return ["ENOENT", "ENOTDIR", "EISDIR", "EINVAL"].includes(String((error as NodeJS.ErrnoException)?.code)) ? "changed" : null;
}

export function leaveOutSkillFile(leftOut: LeftOutSkillFile[], relative: string, error: unknown): void {
  const reason = leftOutReason(error);
  if (!reason) throw error;
  if (!leftOut.some((file) => file.path === relative)) leftOut.push({ path: relative, reason });
}

export async function walkSkillFolder(
  folder: SkillFolder, current: string, files: string[], links: string[], leftOut?: LeftOutSkillFile[],
): Promise<void> {
  const entries = await listSkillFolderEntries(folder, current).catch((error) => {
    if (!leftOut) throw error;
    leaveOutSkillFile(leftOut, current || ".", error);
    return [];
  });
  for (const { name, kind } of entries) {
    if (name === ".git" || name === "node_modules") continue;
    const relative = current ? `${current}/${name}` : name;
    if (kind === "folder") await walkSkillFolder(folder, relative, files, links, leftOut);
    else if (kind === "file") files.push(relative);
    else if (kind === "link") links.push(relative);
  }
}

async function leftOutLink(folder: SkillFolder, relative: string): Promise<LeftOutSkillFile> {
  const error = await findInProject(folder, relative).then(() => null, (reason) => reason);
  return { path: relative, reason: leftOutReason(error) === "link" ? "link" : "outside" };
}

export async function listSkillFolder(
  folder: SkillFolder, subdirectories: readonly string[] | null, leftOut: LeftOutSkillFile[] = [], isRun = false,
): Promise<string[] | null> {
  if (await isSkillPathOutside(folder, "SKILL.md")) leftOut.push(await leftOutLink(folder, "SKILL.md"));
  else if (await kindOf(folder, "SKILL.md") !== "file") {
    if (!isRun) return null;
    leftOut.push({ path: "SKILL.md", reason: "changed" });
  }
  const files = ["SKILL.md"];
  const links: string[] = [];
  const changed = isRun ? leftOut : undefined;
  if (!subdirectories) await walkSkillFolder(folder, "", files, links, changed);
  else for (const name of subdirectories) {
    if (await isSkillPathOutside(folder, name)) links.push(name);
    else if (await kindOf(folder, name) === "folder") await walkSkillFolder(folder, name, files, links, changed);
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

const LEFT_OUT_REASONS: Record<LeftOutSkillFile["reason"], string> = {
  outside: "it points outside the project", link: "it is a link", changed: "it changed while Paperclip read the skill",
};

export function describeLeftOutSkillFiles(skillName: string, leftOut: LeftOutSkillFile[]): string {
  const names = leftOut.slice(0, 20).map(({ path: name, reason }) => `${name === "." ? "its folder" : name} (${LEFT_OUT_REASONS[reason]})`);
  const more = leftOut.length > names.length ? `, and ${leftOut.length - names.length} more` : "";
  const saved = leftOut.some(({ path: name }) => name === "SKILL.md") ? " For SKILL.md, the run uses the text that Paperclip saved earlier." : "";
  const advice = leftOut.some(({ reason }) => reason !== "changed") ? " Replace each link with a real file or folder to use it." : "";
  return `Skill "${skillName}": this run does not use ${names.join(", ")}${more}.${saved}${advice}`;
}
