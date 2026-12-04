import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { realpathSync, statSync } from "node:fs";

function inside(parent: string, child: string): boolean {
  const value = relative(parent, child);
  return value === "" || (value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value));
}

function real(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

function target(path: string): string {
  const rest: string[] = [];
  let current = resolve(path);
  for (;;) {
    const found = real(current);
    if (found !== undefined) return join(found, ...rest.reverse());
    const parent = dirname(current);
    if (parent === current) return resolve(path);
    rest.push(basename(current));
    current = parent;
  }
}

const MACOS_MINIMAL_READ_ROOTS = [
  "/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/libexec", "/usr/lib", "/usr/share",
  "/usr/local/lib", "/opt/homebrew/lib", "/etc", "/private/etc", "/var/db", "/private/var/db",
  "/Library/Apple", "/Library/Preferences", "/Library/Filesystems/NetFSPlugins",
  "/System/Library/Frameworks", "/System/Library/PrivateFrameworks", "/System/Library/SubFrameworks",
  "/System/iOSSupport/System/Library/Frameworks", "/System/iOSSupport/System/Library/PrivateFrameworks",
  "/System/iOSSupport/System/Library/SubFrameworks", "/Applications", "/private/tmp", "/private/var/tmp",
];

function closest(roots: string[], path: string): number {
  let best = -1;
  for (const root of roots) if (root.length > best && inside(root, path)) best = root.length;
  return best;
}

export function codexSandboxReadablePath(
  path: string,
  grantedRoots: string[],
  deniedRoots: string[] = [],
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "darwin") return path;
  const canonical = (roots: string[]) => [...new Set(roots.filter(isAbsolute).flatMap(root => [resolve(root), target(root)]))];
  const granted = canonical([...MACOS_MINIMAL_READ_ROOTS, ...grantedRoots]);
  const denied = canonical(deniedRoots);
  const fileFolders = new Set(canonical(grantedRoots).filter(isFile).map(file => dirname(file)));
  return path.split(":").filter(entry => {
    if (!isAbsolute(entry)) return true;
    const checked = target(entry);
    const deniedLength = closest(denied, checked);
    return closest(granted, checked) > deniedLength || (fileFolders.has(checked) && deniedLength < checked.length);
  }).join(":");
}
