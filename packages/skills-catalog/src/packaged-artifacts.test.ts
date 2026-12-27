import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { catalogManifest } from "./index.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function packageCommand(tool: "npm" | "pnpm", ...args: string[]): [string, string[]] {
  return process.platform === "win32" ? ["cmd.exe", ["/d", "/c", tool, ...args]] : [tool, args];
}

function readPackMetadata(packDestination: string) {
  const output = execFileSync(...packageCommand("npm", "pack", "--json"), {
    cwd: packageRoot,
    encoding: "utf8",
    env: { ...process.env, npm_config_pack_destination: packDestination },
  });
  const result = JSON.parse(output);
  const metadata = Array.isArray(result) ? result[0] : result?.[catalogManifest.packageName];
  if (typeof metadata?.filename !== "string" || !Array.isArray(metadata.files)) {
    throw new Error(`Unexpected npm pack output from ${packageRoot}: ${output}`);
  }
  expect(existsSync(path.join(packDestination, metadata.filename))).toBe(true);
  return metadata as { filename: string; files: Array<{ path: string; size: number }> };
}

describe("skills catalog package artifacts", () => {
  const cleanup: string[] = [];

  function createPackDestination() {
    const destination = mkdtempSync(path.join(tmpdir(), "paperclip skills & catalog pack-"));
    cleanup.push(destination);
    return destination;
  }

  afterEach(async () => {
    await Promise.all(cleanup.map((entry) => rm(entry, { force: true, recursive: true })));
    cleanup.length = 0;
  });

  it("packs dist manifest and catalog files for npm artifact consumers", () => {
    let metadata = readPackMetadata(createPackDestination());

    if (!metadata.files.some((entry) => entry.path === "dist/generated/catalog.json")) {
      execFileSync(...packageCommand("pnpm", "--filter", "@paperclipai/skills-catalog", "build"), {
        cwd: packageRoot,
        stdio: "ignore",
      });
      metadata = readPackMetadata(createPackDestination());
    }

    const paths = metadata.files.map((entry) => entry.path);

    expect(paths).toContain("dist/generated/catalog.json");
    expect(paths).toContain("generated/catalog.json");
    expect(paths).toContain("catalog/bundled/software-development/github-pr-workflow/SKILL.md");
    expect(paths).toContain("catalog/optional/browser/agent-browser/SKILL.md");
    expect(paths).toContain("package.json");
    const sizes = new Map(metadata.files.map((entry) => [entry.path, entry.size]));
    for (const skill of catalogManifest.skills) {
      if (skill.source) continue;
      for (const file of skill.files) {
        const packedPath = `${skill.path}/${file.path}`;
        expect(sizes.get(packedPath), packedPath).toBe(file.sizeBytes);
      }
    }
  }, 120_000);
});
