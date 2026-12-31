import fs from "node:fs/promises";
import path from "node:path";

export const ACP_BRIDGE_BUNDLE_PACKAGE = "@paperclipai/server";

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function isExecutable(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findAncestorPackageDir(startDir: string, packageName: string): Promise<string | null> {
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, "node_modules", ...packageName.split("/"));
    if (await pathExists(path.join(candidate, "package.json"))) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function readBinPath(packageDir: string, binName: string): Promise<string | null> {
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(packageDir, "package.json"), "utf8")) as {
      name?: unknown;
      bin?: unknown;
    };
    const bin = manifest.bin;
    const relative = typeof bin === "string"
      ? bin
      : bin && typeof bin === "object" && typeof (bin as Record<string, unknown>)[binName] === "string"
        ? (bin as Record<string, string>)[binName]
        : null;
    return relative ? path.resolve(packageDir, relative) : null;
  } catch {
    return null;
  }
}

export async function resolveBundledAcpBridgeBin(input: {
  startDir: string;
  packageName: string;
  binName: string;
  bundlePackage?: string;
  platform?: NodeJS.Platform;
}): Promise<string | null> {
  const platform = input.platform ?? process.platform;
  const bundleDir = await findAncestorPackageDir(input.startDir, input.bundlePackage ?? ACP_BRIDGE_BUNDLE_PACKAGE);
  if (!bundleDir) return null;
  const nestedModules = path.join(bundleDir, "node_modules");
  const bridgeDir = path.join(nestedModules, ...input.packageName.split("/"));
  if (!(await pathExists(path.join(bridgeDir, "package.json")))) return null;
  const binLink = path.join(nestedModules, ".bin", platform === "win32" ? `${input.binName}.cmd` : input.binName);
  if (await pathExists(binLink)) return binLink;
  if (platform === "win32") return null;
  const binPath = await readBinPath(bridgeDir, input.binName);
  if (binPath && (await isExecutable(binPath))) return binPath;
  return null;
}
