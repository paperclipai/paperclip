import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function linkPluginDevSdk() {
  const sdkSource = join(root, "packages/adapter-utils");
  const targetDir = join(root, "node_modules/@paperclipai");
  const target = join(targetDir, "adapter-utils");

  if (!existsSync(sdkSource)) return;
  mkdirSync(targetDir, { recursive: true });
  if (existsSync(target)) return;

  try {
    symlinkSync(sdkSource, target, process.platform === "win32" ? "junction" : "dir");
  } catch {
    // best-effort
  }
}
