import { lstat } from "node:fs/promises";
import path from "node:path";

export const COMPACT_SEED_DIRECTORY = "wa";

/** Staging discovery requires a nonempty repository prefix before .clone-. */
export function managedClonePrefix(cwd: string, platform = process.platform) {
  return platform === "win32" ? "r.clone-" : `${path.basename(cwd)}.clone-`;
}

async function exists(target: string) {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Retain the company and issue keys used by source locks. Base 36 preserves
 * all 128 bits of the attempt UUID on case-insensitive file systems. */
export function compactSeedKey(attempt: string) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(attempt)) return null;
  return BigInt("0x" + attempt.replaceAll("-", "")).toString(36).padStart(25, "0");
}

export async function compactSeedAttempt(root: string, company: string, issue: string, attempt: string) {
  const key = compactSeedKey(attempt);
  if (!key) return null;
  const compact = path.join(root, COMPACT_SEED_DIRECTORY, company, issue, key);
  const standard = path.join(root, "isolated-workspace-attempts", company, issue, attempt);
  const [hasCompact, hasStandard] = await Promise.all([exists(compact), exists(standard)]);
  if (hasCompact && hasStandard) throw new Error("Ambiguous workspace seed directories");
  return hasCompact || (process.platform === "win32" && !hasStandard) ? key : null;
}

/** Apply before initialization, even with isolated global settings. Keeping
 * the option out of .git/config preserves the restore and migration contract. */
export function workspaceGitOptions(platform = process.platform) {
  return platform === "win32" ? ["-c", "core.longpaths=true"] : [];
}
