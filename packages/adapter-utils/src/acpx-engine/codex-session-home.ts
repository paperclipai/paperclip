import { lstat, mkdir, readlink, rmdir, symlink } from "node:fs/promises";
import path from "node:path";

export async function linkManagedCodexSessionHistory(home: string, stateDir: string, scope: string) {
  const root = path.join(stateDir, "managed-codex-sessions");
  const scoped = path.join(root, scope);
  for (const dir of [root, scoped, path.join(scoped, "sessions"), path.join(scoped, "archived_sessions")]) {
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const stat = await lstat(dir);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) {
      throw new Error("Managed Codex session history must use private directories");
    }
  }
  for (const name of ["sessions", "archived_sessions"]) {
    const link = path.join(home, name);
    const destination = path.join(scoped, name);
    const existing = await lstat(link).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (existing?.isSymbolicLink() && await readlink(link) === destination) continue;
    if (existing?.isDirectory()) await rmdir(link);
    await symlink(destination, link, "dir");
  }
}
