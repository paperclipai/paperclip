import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveBundledAcpBridgeBin } from "./acp-bridge-command.js";

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "acp-bridge-command-"));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function writePackage(dir: string, name: string, bin: Record<string, string>, executable = true) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", bin }));
  for (const file of Object.values(bin)) {
    const target = path.join(dir, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, "#!/usr/bin/env node\n");
    await fs.chmod(target, executable ? 0o755 : 0o644);
  }
}

async function linkBin(nodeModules: string, binName: string, target: string) {
  await fs.mkdir(path.join(nodeModules, ".bin"), { recursive: true });
  await fs.symlink(path.relative(path.join(nodeModules, ".bin"), target), path.join(nodeModules, ".bin", binName));
}

const BRIDGES = [
  { packageName: "@agentclientprotocol/codex-acp", binName: "codex-acp" },
  { packageName: "@agentclientprotocol/claude-agent-acp", binName: "claude-agent-acp" },
] as const;

/** The npm layout of a packaged install: adapters beside the server, a bridge hoisted to the root. */
async function npmInstall(options: { serverBinLinks?: boolean; nestedBridges?: boolean; executable?: boolean } = {}) {
  const { serverBinLinks = true, nestedBridges = true, executable = true } = options;
  const rootModules = path.join(root, "install", "node_modules");
  const adapterDir = path.join(rootModules, "@paperclipai", "adapter-codex-local");
  await fs.mkdir(adapterDir, { recursive: true });
  await fs.writeFile(path.join(adapterDir, "package.json"), JSON.stringify({ name: "@paperclipai/adapter-codex-local" }));
  const serverDir = path.join(rootModules, "@paperclipai", "server");
  await fs.mkdir(serverDir, { recursive: true });
  await fs.writeFile(path.join(serverDir, "package.json"), JSON.stringify({ name: "@paperclipai/server" }));
  for (const bridge of BRIDGES) {
    const hoisted = path.join(rootModules, ...bridge.packageName.split("/"));
    await writePackage(hoisted, bridge.packageName, { [bridge.binName]: "dist/index.js" });
    await linkBin(rootModules, bridge.binName, path.join(hoisted, "dist/index.js"));
    if (!nestedBridges) continue;
    const serverModules = path.join(serverDir, "node_modules");
    const nested = path.join(serverModules, ...bridge.packageName.split("/"));
    await writePackage(nested, bridge.packageName, { [bridge.binName]: "dist/index.js" }, executable);
    if (serverBinLinks) await linkBin(serverModules, bridge.binName, path.join(nested, "dist/index.js"));
  }
  return { adapterDir, serverDir, rootModules };
}

describe("resolveBundledAcpBridgeBin", () => {
  it.each(BRIDGES)("prefers the server's bundled $binName over the hoisted copy", async (bridge) => {
    const { adapterDir, serverDir } = await npmInstall();
    await expect(resolveBundledAcpBridgeBin({ startDir: adapterDir, ...bridge }))
      .resolves.toBe(path.join(serverDir, "node_modules", ".bin", bridge.binName));
  });

  it("finds the bundle from adapter-utils and from nested package directories", async () => {
    const { serverDir, rootModules } = await npmInstall();
    const deep = path.join(rootModules, "@paperclipai", "adapter-utils", "dist", "acpx-engine");
    await fs.mkdir(deep, { recursive: true });
    await expect(resolveBundledAcpBridgeBin({ startDir: deep, ...BRIDGES[0] }))
      .resolves.toBe(path.join(serverDir, "node_modules", ".bin", "codex-acp"));
  });

  it("uses the bundled package's bin file when npm made no bin link", async () => {
    const { adapterDir, serverDir } = await npmInstall({ serverBinLinks: false });
    await expect(resolveBundledAcpBridgeBin({ startDir: adapterDir, ...BRIDGES[0] }))
      .resolves.toBe(path.join(serverDir, "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js"));
  });

  it("never returns the hoisted copy when the server has no nested bridge", async () => {
    const { adapterDir } = await npmInstall({ nestedBridges: false });
    await expect(resolveBundledAcpBridgeBin({ startDir: adapterDir, ...BRIDGES[0] })).resolves.toBeNull();
  });

  it("rejects a bundled bin file that is not executable", async () => {
    const { adapterDir } = await npmInstall({ serverBinLinks: false, executable: false });
    await expect(resolveBundledAcpBridgeBin({ startDir: adapterDir, ...BRIDGES[0] })).resolves.toBeNull();
  });

  it("returns null in the pnpm workspace, where the adapter's own patched dependency applies", async () => {
    const repo = path.join(root, "repo");
    const adapterDir = path.join(repo, "packages", "adapters", "codex-local");
    const own = path.join(adapterDir, "node_modules", "@agentclientprotocol", "codex-acp");
    await writePackage(own, "@agentclientprotocol/codex-acp", { "codex-acp": "dist/index.js" });
    await linkBin(path.join(adapterDir, "node_modules"), "codex-acp", path.join(own, "dist/index.js"));
    await fs.mkdir(path.join(repo, "server"), { recursive: true });
    await fs.writeFile(path.join(repo, "server", "package.json"), JSON.stringify({ name: "@paperclipai/server" }));
    await expect(resolveBundledAcpBridgeBin({ startDir: adapterDir, ...BRIDGES[0] })).resolves.toBeNull();
  });

  it("uses the .cmd shim on Windows", async () => {
    const { adapterDir, serverDir } = await npmInstall({ serverBinLinks: false });
    const shim = path.join(serverDir, "node_modules", ".bin", "codex-acp.cmd");
    await fs.mkdir(path.dirname(shim), { recursive: true });
    await fs.writeFile(shim, "@echo off\n");
    await expect(resolveBundledAcpBridgeBin({ startDir: adapterDir, ...BRIDGES[0], platform: "win32" }))
      .resolves.toBe(shim);
    await fs.rm(shim);
    await expect(resolveBundledAcpBridgeBin({ startDir: adapterDir, ...BRIDGES[0], platform: "win32" }))
      .resolves.toBeNull();
  });
});
