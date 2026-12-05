import { lstat, statfs } from "node:fs/promises";
import path from "node:path";

export async function assertLocalWorkspaceCapacity(directory: string) {
  let capacity;
  for (;;) {
    try {
      capacity = await statfs(directory, { bigint: true });
      break;
    } catch (error) {
      const parent = path.dirname(directory);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === directory) throw error;
      directory = parent;
    }
  }
  const { bavail, bsize, files, ffree } = capacity;
  let resource: string;
  if (bavail * bsize <= 0n) {
    resource = "free bytes";
  } else if (files > 0n && ffree >= 0n && ffree < 2n) {
    resource = "free inodes";
  } else {
    return;
  }
  throw Object.assign(new Error(`Insufficient ${resource} on the workspace filesystem at ${directory}`), { code: "ENOSPC" });
}


export async function assertLocalWorkspaceCapacityIfMissing(directory: string) {
  try {
    await lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await assertLocalWorkspaceCapacity(directory);
  }
}
