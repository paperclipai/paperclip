import { isAbsolute, join, resolve } from "node:path";

/** Host folders that every provider sandbox on the Runner opens, whichever harness runs. */

/** Absolute paths other than the filesystem root, normalized. */
export function absoluteRoots(paths: readonly unknown[]): string[] {
  return paths.filter((path): path is string => typeof path === "string" && isAbsolute(path) && resolve(path) !== "/")
    .map((path) => resolve(path));
}

export function usesExternalRunnerSandbox(source: NodeJS.ProcessEnv): boolean {
  return source.PAPERCLIP_RUNNER_EXTERNAL_SANDBOX === "1";
}

export function gitFilesystemRoots(source: NodeJS.ProcessEnv): { read: string[]; write: string[] } {
  const read: string[] = [];
  const write: string[] = [];
  try {
    const roots: unknown = JSON.parse(source.PAPERCLIP_GIT_METADATA_ROOTS ?? "[]");
    if (Array.isArray(roots)) write.push(...absoluteRoots(roots));
  } catch { /* Older controllers do not project Git metadata roots. */ }
  if (source.PAPERCLIP_GITHUB_AUTH_MODE === "host" && source.PAPERCLIP_GITHUB_HOST_HOME) {
    for (const relative of [".gitconfig", ".git-credentials", ".config/git", ".config/gh", ".ssh"]) {
      read.push(join(source.PAPERCLIP_GITHUB_HOST_HOME, relative));
    }
    read.push(...absoluteRoots([source.GH_CONFIG_DIR, source.GIT_CONFIG_GLOBAL, source.GIT_CONFIG_SYSTEM, source.SSH_AUTH_SOCK]));
  }
  return { read: [...new Set(read)], write: [...new Set(write)] };
}

export function trustedRuntimeReadOnlyRoots(
  environment: NodeJS.ProcessEnv | undefined,
): string[] {
  const path = environment?.PATH ?? "";
  const roots = new Set<string>();
  for (const entry of path.split(process.platform === "win32" ? ";" : ":")) {
    if (entry === "/opt/homebrew" || entry.startsWith("/opt/homebrew/")) {
      roots.add("/opt/homebrew");
    } else if (entry === "/usr/local" || entry.startsWith("/usr/local/")) {
      roots.add("/usr/local");
    } else if (entry === "/opt/local" || entry.startsWith("/opt/local/")) {
      roots.add("/opt/local");
    } else if (entry === "/nix/store" || entry.startsWith("/nix/store/")) {
      roots.add("/nix/store");
    }
  }
  return [...roots];
}
