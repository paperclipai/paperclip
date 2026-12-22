import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveNpmCommand, runNpm } from "../lib/npm-command.js";

describe("npm command", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip npm-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function addNpm(name: string) {
    const directory = path.join(root, name);
    const npmCli = path.join(directory, "node_modules", "npm", "bin", "npm-cli.js");
    fs.mkdirSync(path.dirname(npmCli), { recursive: true });
    fs.writeFileSync(npmCli, "");
    fs.writeFileSync(path.join(directory, "npm.cmd"), "");
    return { directory, npmCli };
  }

  it("starts npm by name outside Windows", () => {
    expect(resolveNpmCommand(["install", "pkg"], { platform: "linux" })).toEqual({
      command: "npm",
      args: ["install", "pkg"],
    });
  });

  it("starts the npm on PATH with Node on Windows", () => {
    const beside = addNpm("node");
    const updated = addNpm("updated");
    const execPath = path.join(beside.directory, "node.exe");

    expect(
      resolveNpmCommand(["install", "pkg"], {
        platform: "win32",
        execPath,
        searchPath: [path.join(root, "empty"), updated.directory, beside.directory].join(path.delimiter),
      }),
    ).toEqual({ command: execPath, args: [updated.npmCli, "install", "pkg"] });
  });

  it("falls back to the npm beside Node on Windows", () => {
    const beside = addNpm("node");
    const execPath = path.join(beside.directory, "node.exe");

    expect(resolveNpmCommand(["--version"], { platform: "win32", execPath, searchPath: "" })).toEqual({
      command: execPath,
      args: [beside.npmCli, "--version"],
    });
  });

  it("explains a missing npm on Windows", () => {
    expect(() =>
      resolveNpmCommand(["--version"], {
        platform: "win32",
        execPath: path.join(root, "node.exe"),
        searchPath: root,
      }),
    ).toThrow("npm was not found");
  });

  it("runs npm on this system", async () => {
    const { stdout } = await runNpm(["--version"], { cwd: root, timeout: 60_000 });
    expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  }, 60_000);
});
