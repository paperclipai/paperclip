import type { BigIntStats } from "node:fs";
import { readFile, readlink, realpath, stat, statfs, type FileHandle } from "node:fs/promises";
import { isAbsolute } from "node:path";

export const TRUSTED_LAUNCH_ROOT_ENV = "PAPERCLIP_TRUSTED_LAUNCH_ROOT";

const EROFS_SUPER_MAGIC_V1 = 0xe0f5e1e2n;
const SQUASHFS_MAGIC = 0x73717368n;

export interface TrustedLaunchRootProbe {
  readonly immutableMount: (targetPath: string) => Promise<boolean>;
  readonly resolveDescriptorPath?: (handle: FileHandle, fallbackPath?: string) => Promise<string | null>;
}

export interface VerifiedTrustedLaunchRoot {
  readonly path: string;
  readonly dev: bigint;
  readonly immutableMount: (targetPath: string) => Promise<boolean>;
  readonly resolveDescriptorPath: (handle: FileHandle, fallbackPath?: string) => Promise<string | null>;
}

let cachedEnvKey: string | undefined;
let cachedEnvRootPromise: Promise<VerifiedTrustedLaunchRoot | null> | null = null;
let testProbeOverride: TrustedLaunchRootProbe | null = null;

export function setTrustedLaunchRootProbeForTests(probe: TrustedLaunchRootProbe | null): void {
  testProbeOverride = probe;
  cachedEnvKey = undefined;
  cachedEnvRootPromise = null;
}

export function resetTrustedLaunchRootCacheForTests(): void {
  cachedEnvKey = undefined;
  cachedEnvRootPromise = null;
}

function unescapeMountInfoField(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

export function isImmutableMountInfoForPath(mountinfo: string, targetPath: string): boolean {
  if (!isAbsolute(targetPath) || targetPath.includes("\0")) return false;
  let bestMountPointLength = -1;
  let bestImmutable = false;
  for (const rawLine of mountinfo.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const fields = line.split(" ");
    const separatorIndex = fields.indexOf("-");
    if (separatorIndex < 6 || separatorIndex + 3 >= fields.length) continue;
    const mountPoint = unescapeMountInfoField(fields[4]!);
    const matchesPath =
      mountPoint === "/"
        ? targetPath.startsWith("/")
        : targetPath === mountPoint || targetPath.startsWith(`${mountPoint}/`);
    if (!matchesPath || mountPoint.length < bestMountPointLength) continue;
    const mountOptions = fields[5]!.split(",");
    const fsType = unescapeMountInfoField(fields[separatorIndex + 1]!);
    const superOptions = fields[separatorIndex + 3]!.split(",");
    const immutableFs = fsType === "erofs" || fsType === "squashfs";
    const mountRoExec = mountOptions.includes("ro") && !mountOptions.includes("noexec");
    const superRoExec = superOptions.includes("ro") && !superOptions.includes("noexec");
    bestMountPointLength = mountPoint.length;
    bestImmutable = immutableFs && mountRoExec && superRoExec;
  }
  return bestMountPointLength >= 0 && bestImmutable;
}

async function isImmutableExecMountOnLinux(targetPath: string): Promise<boolean> {
  if (process.platform !== "linux") return false;
  try {
    const stats = await statfs(targetPath, { bigint: true });
    const fsType = stats.type & 0xffffffffn;
    if (fsType !== EROFS_SUPER_MAGIC_V1 && fsType !== SQUASHFS_MAGIC) return false;
    const mountinfo = await readFile("/proc/self/mountinfo", "utf8");
    return isImmutableMountInfoForPath(mountinfo, targetPath);
  } catch {
    return false;
  }
}

async function resolveLinuxDescriptorPath(handle: FileHandle): Promise<string | null> {
  if (process.platform !== "linux") return null;
  try {
    return await readlink(`/proc/self/fd/${handle.fd}`);
  } catch {
    return null;
  }
}

function isStrictlyInsideRoot(rootPath: string, candidatePath: string): boolean {
  if (!isAbsolute(candidatePath) || candidatePath.includes("\0")) return false;
  if (candidatePath.split("/").includes("..")) return false;
  if (rootPath === "/") return candidatePath.startsWith("/") && candidatePath.length > 1;
  return candidatePath.startsWith(`${rootPath}/`);
}

function isInsideOrEqualRoot(rootPath: string, candidatePath: string): boolean {
  if (candidatePath === rootPath) return true;
  return isStrictlyInsideRoot(rootPath, candidatePath);
}

export async function openTrustedLaunchRoot(
  rootPath: string | undefined = process.env[TRUSTED_LAUNCH_ROOT_ENV],
  probe: TrustedLaunchRootProbe | null = testProbeOverride,
): Promise<VerifiedTrustedLaunchRoot | null> {
  if (!rootPath || !isAbsolute(rootPath) || rootPath.includes("\0")) return null;
  if (probe === null && process.platform !== "linux") return null;
  const immutableMount = probe?.immutableMount ?? isImmutableExecMountOnLinux;
  const resolveDescriptorPath = probe?.resolveDescriptorPath ?? resolveLinuxDescriptorPath;
  try {
    const canonical = await realpath(rootPath);
    if (canonical !== rootPath) return null;
    const info = await stat(canonical, { bigint: true });
    if (!info.isDirectory()) return null;
    if (!(await immutableMount(canonical))) return null;
    return {
      path: canonical,
      dev: info.dev,
      immutableMount,
      resolveDescriptorPath,
    };
  } catch {
    return null;
  }
}

export function getTrustedLaunchRoot(): Promise<VerifiedTrustedLaunchRoot | null> {
  const configured = process.env[TRUSTED_LAUNCH_ROOT_ENV];
  if (!configured) {
    cachedEnvKey = undefined;
    cachedEnvRootPromise = null;
    return Promise.resolve(null);
  }
  if (cachedEnvRootPromise !== null && cachedEnvKey === configured) {
    return cachedEnvRootPromise;
  }
  cachedEnvKey = configured;
  cachedEnvRootPromise = openTrustedLaunchRoot(configured, testProbeOverride);
  return cachedEnvRootPromise;
}

export async function admitOpenFileOnTrustedLaunchRoot(
  handle: FileHandle,
  statInfo: BigIntStats,
  fallbackPath?: string,
  explicitRoot?: VerifiedTrustedLaunchRoot | null,
): Promise<boolean> {
  const root = explicitRoot !== undefined ? explicitRoot : await getTrustedLaunchRoot();
  if (root === null) return false;
  if (!statInfo.isFile() || (statInfo.mode & 0o022n) !== 0n || statInfo.dev !== root.dev) {
    return false;
  }
  try {
    const heldPath = await root.resolveDescriptorPath(handle, fallbackPath);
    if (heldPath === null || !isStrictlyInsideRoot(root.path, heldPath)) return false;
    return await root.immutableMount(heldPath);
  } catch {
    return false;
  }
}

export async function admitDirectoryOnTrustedLaunchRoot(
  dirPath: string,
  explicitRoot?: VerifiedTrustedLaunchRoot | null,
): Promise<VerifiedTrustedLaunchRoot | null> {
  const root = explicitRoot !== undefined ? explicitRoot : await getTrustedLaunchRoot();
  if (root === null) return null;
  if (!isAbsolute(dirPath) || dirPath.includes("\0")) return null;
  try {
    const canonical = await realpath(dirPath);
    if (canonical !== dirPath || !isInsideOrEqualRoot(root.path, canonical)) return null;
    const info = await stat(canonical, { bigint: true });
    if (!info.isDirectory() || (info.mode & 0o022n) !== 0n || info.dev !== root.dev) return null;
    if (!(await root.immutableMount(canonical))) return null;
    return root;
  } catch {
    return null;
  }
}
