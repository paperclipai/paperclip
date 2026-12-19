import { readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

// Start the native process so cancellation also stops the device login. The
// npm launcher would otherwise leave its child running when Windows kills it.
export function resolveWindowsDeviceLoginExecutable(command: string): string {
  if (path.basename(command).toLowerCase() === "codex.exe") return command;

  // resolveCodexCommand returns the package's real bin entry, not a shell shim.
  const root = path.resolve(path.dirname(command), "..");
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.codex;
  if (pkg.name !== "@openai/codex" || typeof bin !== "string" || path.resolve(root, bin) !== command) {
    throw new Error("Expected the installed Codex CLI entry point");
  }

  const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : null;
  if (!arch) throw new Error("Unsupported Codex architecture");
  const platformManifest = createRequire(command).resolve(`@openai/codex-win32-${process.arch}/package.json`);
  const platformRoot = path.dirname(realpathSync(platformManifest));
  const vendor = path.join(platformRoot, "vendor", `${arch}-pc-windows-msvc`);
  for (const layout of ["bin", "codex"]) {
    const candidate = path.join(vendor, layout, "codex.exe");
    if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue;
    const executable = realpathSync(candidate);
    const relative = path.relative(platformRoot, executable);
    if (path.isAbsolute(relative) || relative.startsWith(`..${path.sep}`)) {
      throw new Error("Codex executable escapes its platform package");
    }
    return executable;
  }
  throw new Error("Missing Windows Codex executable");
}
