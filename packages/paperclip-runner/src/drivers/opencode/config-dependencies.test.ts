import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { markOpenCodeConfigDependenciesInstalled, OPENCODE_CONFIG_DEPENDENCY } from "./config-dependencies.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function configDirectory() {
  const root = await mkdtemp(join(tmpdir(), "paperclip-opencode-config-"));
  roots.push(root);
  return root;
}

// OpenCode reads a missing or unreadable file as an empty object.
const readJson = async (path: string): Promise<Record<string, any>> => {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return {}; }
};

/**
 * OpenCode 1.18.34's `Npm.install` decision for a config directory, which it
 * calls with `add: ["@opencode-ai/plugin"]` on every project bootstrap. True
 * means OpenCode runs npm's Arborist inside `opencode serve`.
 */
async function openCodeWouldInstallConfigDependencies(directory: string): Promise<boolean> {
  const exists = await stat(join(directory, "node_modules")).then(() => true, () => false);
  if (!exists) return true;
  const fields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
  const manifest = await readJson(join(directory, "package.json"));
  const root = (await readJson(join(directory, "package-lock.json"))).packages?.[""] ?? {};
  const wanted = new Set([...fields.flatMap((field) => Object.keys(manifest[field] ?? {})), OPENCODE_CONFIG_DEPENDENCY]);
  const locked = new Set(fields.flatMap((field) => Object.keys(root[field] ?? {})));
  return [...wanted].some((name) => !locked.has(name));
}

describe("OpenCode config dependencies", () => {
  it("stops OpenCode from installing its plugin package into a fresh config directory", async () => {
    const directory = await configDirectory();
    expect(await openCodeWouldInstallConfigDependencies(directory)).toBe(true);

    await markOpenCodeConfigDependenciesInstalled(directory);

    expect(await openCodeWouldInstallConfigDependencies(directory)).toBe(false);
    expect((await stat(join(directory, "package-lock.json"))).mode & 0o777).toBe(0o600);
  });

  it("is repeatable and keeps a lock that a completed install already wrote", async () => {
    const directory = await configDirectory();
    await mkdir(join(directory, "node_modules"));
    const installed = `${JSON.stringify({ name: "opencode", lockfileVersion: 3, packages: { "": { dependencies: { [OPENCODE_CONFIG_DEPENDENCY]: "1.18.34" } } } }, null, 2)}\n`;
    await writeFile(join(directory, "package-lock.json"), installed);

    await markOpenCodeConfigDependenciesInstalled(directory);
    await markOpenCodeConfigDependenciesInstalled(directory);

    expect(await readFile(join(directory, "package-lock.json"), "utf8")).toBe(installed);
    expect(await openCodeWouldInstallConfigDependencies(directory)).toBe(false);
  });

  it("replaces a lock that would still make OpenCode install, such as one left by an interrupted install", async () => {
    const directory = await configDirectory();
    await mkdir(join(directory, "node_modules"));
    await writeFile(join(directory, "package-lock.json"), "{\"lockfileVersion\":3,\"packages\":{\"\":{}}}");
    expect(await openCodeWouldInstallConfigDependencies(directory)).toBe(true);

    await markOpenCodeConfigDependenciesInstalled(directory);

    expect(await openCodeWouldInstallConfigDependencies(directory)).toBe(false);
  });
});
