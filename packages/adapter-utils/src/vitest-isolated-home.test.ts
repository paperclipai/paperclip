import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const setupFile = path.join(repoRoot, "packages/adapter-utils/vitest.isolated-home.ts");

describe("adapter test home isolation", () => {
  it("runs each test file with a temporary HOME and no tool home overrides", () => {
    const tmp = fs.realpathSync(os.tmpdir());
    expect(fs.realpathSync(os.homedir()).startsWith(tmp + path.sep)).toBe(true);
    expect(process.env.USERPROFILE).toBe(process.env.HOME);
    for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "CURSOR_HOME", "GEMINI_HOME", "GROK_HOME", "HERMES_HOME", "KIMI_CODE_HOME", "PAPERCLIP_HOME", "XDG_CONFIG_HOME"]) {
      expect(process.env[name], name).toBeUndefined();
    }
  });

  it("is loaded by adapter-utils and every adapter project in the root config", async () => {
    const root = (await import(pathToFileURL(path.join(repoRoot, "vitest.config.ts")).href)).default;
    const projects = (root.test.projects as string[]).filter(
      (p) => p === "packages/adapter-utils" || p.startsWith("packages/adapters/"),
    );
    expect(projects.length).toBeGreaterThan(5);
    for (const project of projects) {
      const configPath = path.join(repoRoot, project, "vitest.config.ts");
      expect(fs.existsSync(configPath), configPath).toBe(true);
      const config = (await import(pathToFileURL(configPath).href)).default;
      const setupFiles = [config.test?.setupFiles ?? []].flat() as string[];
      expect(setupFiles.map((f) => path.resolve(repoRoot, project, f)), project).toContain(setupFile);
    }
  });
});
