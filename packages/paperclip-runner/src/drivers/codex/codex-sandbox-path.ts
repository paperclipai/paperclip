import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { existsSync, realpathSync } from "node:fs";

function inside(parent: string, child: string): boolean {
  const value = relative(parent, child);
  return value === "" || (value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value));
}

function target(path: string): string {
  const rest: string[] = [];
  let current = resolve(path);
  for (;;) {
    if (existsSync(current)) return join(realpathSync(current), ...rest.reverse());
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
  "/System/iOSSupport/System/Library/SubFrameworks",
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
  return path.split(":").filter(entry => {
    if (!isAbsolute(entry)) return true;
    const checked = target(entry);
    return closest(granted, checked) > closest(denied, checked);
  }).join(":");
}
