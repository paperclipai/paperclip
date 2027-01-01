import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CREATE_SETUP_DIRECTORY_SCRIPT, READ_PROVIDER_CHECKPOINT_SCRIPT, READ_REFRESHED_FILE_SCRIPT } from "./remote-file-checks.js";

const run = (script: string, ...args: string[]) => new Promise<{ code: number; text: string }>(resolve => {
  execFile("sh", ["-c", script, "test", ...args], (error, stdout) =>
    resolve({ code: error ? Number(error.code) : 0, text: Buffer.from(stdout, "base64").toString("utf8") }));
});

describe("remote file checks stop on the first failed check", () => {
  let root: string;
  let outside: string;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "remote-file-checks-")));
    outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "file"), "outside", { mode: 0o600 });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it.each([
    ["a file", 0, "saved"], ["nothing", 3, ""], ["a link", 1, ""], ["a broken link", 1, ""], ["a folder", 1, ""],
  ] as const)("reads a checkpoint only from a file: %s", async (kind, code, text) => {
    const file = join(root, "state.json");
    if (kind === "a file") await writeFile(file, "saved");
    if (kind === "a link") await symlink(join(outside, "file"), file);
    if (kind === "a broken link") await symlink(join(outside, "missing"), file);
    if (kind === "a folder") await mkdir(file);
    expect(await run(READ_PROVIDER_CHECKPOINT_SCRIPT, file)).toEqual({ code, text });
  });

  it.each([["nothing", true], ["a folder", true], ["a link", false], ["a file", false]] as const)(
    "creates the setup folder only in a folder: %s", async (kind, created) => {
      const parent = join(root, "runtime");
      if (kind === "a folder") await mkdir(parent);
      if (kind === "a link") await symlink(outside, parent);
      if (kind === "a file") await writeFile(parent, "");
      const target = join(parent, "setup");
      const { code } = await run(CREATE_SETUP_DIRECTORY_SCRIPT, parent, target, join(target, "a"), join(target, "b"), join(target, "c"));
      expect(code === 0).toBe(created);
      expect(await readdir(outside)).toEqual(["file"]);
      if (created) expect(await readdir(target)).toEqual(["a", "b", "c"]);
    });

  it.each([
    ["a private file", 0, "refreshed"], ["nothing", 66, ""],
    ["a linked file", 1, ""], ["a linked folder", 1, ""], ["a folder below a link", 1, ""], ["a file that others can read", 1, ""],
    ["a large file", 1, ""],
  ] as const)("reads a refreshed file only from private folders: %s", async (kind, code, text) => {
    const top = join(root, "runtime");
    const folder = join(top, "home");
    const file = join(folder, "file");
    if (kind === "a folder below a link") {
      await mkdir(join(outside, "home"));
      await writeFile(join(outside, "home", "file"), "outside", { mode: 0o600 });
      await symlink(outside, top);
    } else {
      await mkdir(top);
      if (kind === "a linked folder") await symlink(outside, folder);
      else await mkdir(folder);
    }
    if (kind === "a linked file") await symlink(join(outside, "file"), file);
    else if (!["nothing", "a linked folder", "a folder below a link"].includes(kind))
      await writeFile(file, kind === "a large file" ? "x".repeat(65_537) : "refreshed", { mode: 0o600 });
    if (kind === "a file that others can read") await chmod(file, 0o644);
    expect(await run(READ_REFRESHED_FILE_SCRIPT, file)).toEqual({ code, text });
  });
});
