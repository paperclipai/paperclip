import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod, link, lstat, mkdir, open, readdir, rename, rm, rmdir, symlink, unlink, writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { NativeRuntimeContextSnapshot } from "../contracts/runtime-context.js";

const MARKER = ".paperclip-skill-set.json";
const PIN = ".paperclip-skill-set-pin";
const DIGEST = /^[a-f0-9]{64}$/;
const MAX_SETS = 32;
const MAX_SET_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const COPY_LINK_ERRORS = new Set(["EXDEV", "EPERM", "ENOTSUP"]);

async function populateSkill(
  source: string,
  target: string,
  linkFile: typeof link,
): Promise<void> {
  if (!(await lstat(source)).isDirectory()) throw new Error("runtime context asset root must be a directory");
  await mkdir(target, { mode: 0o700 });
  const entries = await readdir(source, { withFileTypes: true });
  for (let offset = 0; offset < entries.length; offset += 16) {
    const results = await Promise.allSettled(entries.slice(offset, offset + 16).map(async entry => {
      const from = join(source, entry.name);
      const to = join(target, entry.name);
      const info = await lstat(from, { bigint: true });
      if (info.isDirectory()) return populateSkill(from, to, linkFile);
      if (!info.isFile()) throw new Error(`unsafe runtime context asset: ${from}`);
      const mode = Number(info.mode & 0o7777n);
      if ((mode & ~0o555) === 0) {
        try {
          await linkFile(from, to);
          const staged = await lstat(to, { bigint: true });
          if (!staged.isFile() || staged.dev !== info.dev || staged.ino !== info.ino || staged.mode !== info.mode) {
            throw new Error("runtime context asset changed while linking");
          }
          return;
        } catch (error) {
          if (!COPY_LINK_ERRORS.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
        }
      }
      const input = await open(from, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const opened = await input.stat({ bigint: true });
        if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.mode !== info.mode
          || opened.size !== info.size || opened.mtimeNs !== info.mtimeNs) throw new Error("runtime context asset changed before copying");
        const content = await input.readFile();
        const after = await input.stat({ bigint: true });
        if (after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) throw new Error("runtime context asset changed while copying");
        await writeFile(to, content, { flag: "wx", mode: mode & 0o555 });
      } finally {
        await input.close();
      }
    }));
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  }
  await chmod(target, 0o555);
}

async function makeDirectoriesWritable(root: string): Promise<void> {
  const directory = await open(root, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_DIRECTORY ?? 0));
  try {
    if (!(await directory.stat()).isDirectory()) throw new Error("unsafe skill set directory");
    await directory.chmod(0o700);
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory()) await makeDirectoriesWritable(join(root, entry.name));
    }
  } finally {
    await directory.close();
  }
}

async function removeSet(root: string): Promise<void> {
  await makeDirectoriesWritable(root);
  await rm(root, { recursive: true, force: true });
}

async function withSetLock<T>(set: string, action: () => Promise<T>): Promise<T> {
  // Serialize publication, pruning and pin acquisition across Runner processes.
  // The lock is an open operation marker, and contention can use the private
  // copy path. Tree building and deletion happen outside this critical section.
  const lock = `${set}.lock`;
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt === 3) throw error;
      await delay(15);
    }
  }
  try {
    return await action();
  } finally {
    await rmdir(lock).catch(() => undefined);
  }
}

async function pruneSets(parent: string, current: string): Promise<void> {
  const candidates = (await Promise.all((await readdir(parent, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && DIGEST.test(entry.name))
    .map(async entry => {
      const set = join(parent, entry.name);
      const marker = await lstat(join(set, MARKER)).catch(() => null);
      return { set, at: marker?.mtimeMs ?? (await lstat(set).catch(() => null))?.mtimeMs ?? 0, pinned: (marker?.nlink ?? 0) > 1 };
    }))).sort((a, b) => a.at - b.at);
  let count = candidates.length;
  const cutoff = Date.now() - MAX_SET_AGE_MS;
  for (const candidate of candidates) {
    if (candidate.set === current || candidate.pinned || (candidate.at >= cutoff && count <= MAX_SETS)) continue;
    const trash = join(parent, `.prune-${randomUUID()}`);
    const moved = await withSetLock(candidate.set, async () => {
      const marker = await lstat(join(candidate.set, MARKER)).catch(() => null);
      if (marker && (marker.nlink > 1 || marker.mtimeMs !== candidate.at)) return false;
      await rename(candidate.set, trash);
      return true;
    }).catch(() => false);
    if (moved) {
      count--;
      await removeSet(trash).catch(() => undefined);
    }
  }
}

export async function unlinkSharedSkillHome(skillsHome: string): Promise<void> {
  await unlink(skillsHome);
  await rm(join(dirname(skillsHome), PIN), { force: true });
}

export async function linkSharedSkillHome(
  skills: NativeRuntimeContextSnapshot["skills"],
  skillsHome: string,
  safeTarget: (root: string, runtimeName: string) => string,
  linkFile = link,
): Promise<boolean> {
  const bundles = dirname(resolve(skills[0]!.bundle.rootPath));
  // Only use Paperclip's canonical immutable asset storage. Other sources
  // retain the private staging path, even if they happen to be siblings.
  if (basename(bundles) !== "bundles" || !skills.every(({ bundle }) => DIGEST.test(bundle.digest)
    && resolve(bundle.rootPath) === join(bundles, bundle.digest))) return false;
  if (!(await lstat(bundles)).isDirectory()) return false;

  const sorted = [...skills].sort((a, b) => a.runtimeName < b.runtimeName ? -1 : a.runtimeName > b.runtimeName ? 1 : 0);
  const inputs = sorted.map(({ runtimeName, bundle }) => [runtimeName, bundle.digest, bundle.manifestDigest]);
  const digest = createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
  const parent = join(dirname(bundles), "skill-sets");
  const set = join(parent, digest);
  if (sorted.some(({ runtimeName }) => runtimeName.split("/")[0]!.toLowerCase() === MARKER)) return false;
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (!(await lstat(parent)).isDirectory()) return false;

  // If integrity verification repaired a bundle under the same digest, old
  // hardlinks can still name its replaced inodes. Compare root identities
  // with the marker before serving that set. This is one stat per skill.
  const roots = await Promise.all(sorted.map(async ({ bundle }) => {
    const root = await lstat(bundle.rootPath, { bigint: true });
    if (!root.isDirectory()) throw new Error("runtime context asset root must be a directory");
    return `${root.dev}:${root.ino}:${root.birthtimeNs}`;
  }));
  const marker = JSON.stringify({ version: 1, inputs, roots });
  const checkAndLink = async (): Promise<boolean> => {
    const info = await lstat(set).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) return false;
    if (!info.isDirectory()) throw new Error("invalid sealed skill set directory");
    const markerPath = join(set, MARKER);
    const handle = await open(markerPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ELOOP") return null;
        throw error;
      });
    if (!handle) return false;
    try {
      const stat = await handle.stat();
      const mode = stat.mode & 0o7777;
      if ((info.mode & 0o7777) !== 0o555 || !stat.isFile() || (mode & ~0o444) !== 0 || (mode & 0o400) === 0
        || stat.size !== Buffer.byteLength(marker) || await handle.readFile("utf8") !== marker) return false;
      const pin = join(dirname(skillsHome), PIN);
      await link(markerPath, pin);
      try {
        const now = new Date();
        await handle.utimes(now, now);
        await symlink(set, skillsHome, "dir");
      } catch (error) {
        await rm(pin, { force: true });
        throw error;
      }
      return true;
    } finally {
      await handle.close();
    }
  };

  let retired: string | undefined;
  if (await withSetLock(set, async () => {
    if (await checkAndLink()) return true;
    const info = await lstat(set).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (info) {
      const previousMarker = await lstat(join(set, MARKER)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (previousMarker && previousMarker.nlink > 1 && previousMarker.isFile()) throw new Error("invalid skill set still in use");
      const trash = join(parent, `.prune-${randomUUID()}`);
      await rename(set, trash);
      retired = trash;
    }
    return false;
  })) return true;
  if (retired) await removeSet(retired).catch(() => undefined);
  const staging = join(parent, `.staging-${randomUUID()}`);
  await mkdir(staging, { mode: 0o700 });
  let published = false;
  try {
    const namespaces = new Set<string>();
    for (const skill of sorted) {
      const target = safeTarget(staging, skill.runtimeName);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      for (let ancestor = dirname(target); ancestor !== staging; ancestor = dirname(ancestor)) namespaces.add(ancestor);
      await populateSkill(skill.bundle.rootPath, target, linkFile);
    }
    for (const namespace of [...namespaces].sort((a, b) => b.length - a.length)) await chmod(namespace, 0o555);
    await writeFile(join(staging, MARKER), marker, { flag: "wx", mode: 0o444 });
    await chmod(staging, 0o555);
    await withSetLock(set, async () => {
      if (await checkAndLink()) return;
      await rename(staging, set);
      published = true;
      if (!await checkAndLink()) throw new Error("published skill set failed validation");
    });
  } finally {
    if (!published) await removeSet(staging).catch(() => undefined);
  }
  if (published) await pruneSets(parent, set).catch(() => undefined);
  return true;
}
