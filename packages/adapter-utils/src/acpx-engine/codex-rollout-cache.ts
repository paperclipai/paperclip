import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, writeFile } from "node:fs/promises";
import path from "node:path";

const maxRolloutBytes = 8 * 1024 * 1024;
const maxCachedBytes = 64 * 1024 * 1024;
const maxCachedSessions = 32;
const cacheLifetimeMs = 30 * 60 * 1000;
const maxEntries = 8192;
type Rollout = { directories: string[]; name: string };
type CacheEntry = Rollout & { bytes: Buffer; timer: ReturnType<typeof setTimeout>; startupClaim?: symbol };
export type ManagedCodexRolloutClaim = { consume: () => void; release: () => void };

async function findRollout(home: string, id: string): Promise<Rollout | undefined> {
  let remaining = maxEntries;
  const search = async (directories: string[]): Promise<Rollout | undefined> => {
    const dir = path.join(home, ...directories);
    const stat = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat?.isDirectory()) return;
    for await (const entry of await opendir(dir)) {
      if (--remaining < 0) return;
      if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(`-${id}.jsonl`)) {
        return { directories, name: entry.name };
      }
      if (entry.isDirectory() && directories.length < 4 &&
        (directories.length === 1 ? /^\d{4}$/ : /^\d{2}$/).test(entry.name)) {
        const found = await search([...directories, entry.name]);
        if (found) return found;
      }
    }
  };
  return await search(["sessions"]) ?? await search(["archived_sessions"]);
}

export function createManagedCodexRolloutCache() {
  const entries = new Map<string, CacheEntry>();
  let size = 0;
  const remove = (key: string) => {
    const entry = entries.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    entries.delete(key);
    size -= entry.bytes.length;
  };
  return {
    invalidate(scope: string, id: string) {
      remove(`${scope}:${id}`);
    },
    async capture(home: string, scope: string, id: string): Promise<boolean> {
      if (!/^[\da-z-]{1,80}$/i.test(id)) return false;
      const key = `${scope}:${id}`;
      remove(key);
      const file = await findRollout(home, id);
      if (!file) return false;
      const handle = await open(path.join(home, ...file.directories, file.name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || stat.size > maxRolloutBytes) return false;
        const bytes = Buffer.alloc(stat.size);
        const { bytesRead } = await handle.read(bytes);
        if (bytesRead !== stat.size || (await handle.stat()).size !== stat.size) return false;
        remove(key);
        while (entries.size >= maxCachedSessions || size + bytes.length > maxCachedBytes) {
          const oldest = entries.keys().next().value;
          if (oldest === undefined) break;
          remove(oldest);
        }
        const timer = setTimeout(() => remove(key), cacheLifetimeMs);
        timer.unref();
        entries.set(key, { ...file, bytes, timer });
        size += bytes.length;
        return true;
      } finally {
        await handle.close();
      }
    },
    async restoreForStartup(home: string, scope: string, id: string): Promise<ManagedCodexRolloutClaim | undefined> {
      const key = `${scope}:${id}`;
      const entry = entries.get(key);
      if (!entry || entry.startupClaim) return;
      // Keep the original in the bounded cache with its existing expiry, but
      // do not let an overlapping run restore the same snapshot.
      const token = entry.startupClaim = Symbol();
      const consume = () => {
        if (entries.get(key)?.startupClaim === token) remove(key);
      };
      try {
        let destination = home;
        for (const component of entry.directories) {
          destination = path.join(destination, component);
          await mkdir(destination, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "EEXIST") throw error;
          });
          if (!(await lstat(destination)).isDirectory()) {
            consume();
            return;
          }
        }
        await writeFile(path.join(destination, entry.name), entry.bytes, { flag: "wx", mode: 0o600 });
      } catch (error) {
        consume();
        throw error;
      }
      return {
        consume,
        release: () => {
          const current = entries.get(key);
          if (current?.startupClaim === token) delete current.startupClaim;
        },
      };
    },
  };
}
