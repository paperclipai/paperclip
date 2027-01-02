import fs from "node:fs/promises";
import path from "node:path";

export async function isExpectedSymlink(target: string, source: string): Promise<boolean> {
  const existing = await fs.lstat(target).catch(() => null);
  if (!existing?.isSymbolicLink()) return false;

  const linkedPath = await fs.readlink(target).catch(() => null);
  if (!linkedPath) return false;

  return path.resolve(path.dirname(target), linkedPath) === path.resolve(source);
}

export async function isExpectedHardLink(target: string, source: string): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const [targetStat, sourceStat] = await Promise.all([
    fs.lstat(target, { bigint: true }).catch(() => null),
    fs.stat(source, { bigint: true }).catch(() => null),
  ]);
  if (!targetStat?.isFile() || !sourceStat) return false;
  return targetStat.dev === sourceStat.dev && targetStat.ino === sourceStat.ino;
}

async function createWindowsHardLink(target: string, source: string): Promise<boolean> {
  try {
    await fs.link(await fs.realpath(source), target);
    return true;
  } catch {
    return isExpectedHardLink(target, source);
  }
}

export async function createExpectedSymlink(target: string, source: string): Promise<void> {
  try {
    await fs.symlink(source, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code === "EEXIST" &&
      (await isExpectedSymlink(target, source) || await isExpectedHardLink(target, source))
    ) return;
    const symlinkDenied = process.platform === "win32" && (code === "EPERM" || code === "EACCES");
    if (symlinkDenied && await createWindowsHardLink(target, source)) return;
    throw error;
  }
}
