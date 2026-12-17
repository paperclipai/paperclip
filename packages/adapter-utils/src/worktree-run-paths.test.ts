import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureDirectorySnapshot } from "./workspace-restore-merge.js";
import { worktreePathCommands } from "./worktree-run-paths.js";

describe("worktree paths for a run", () => {
  let root: string;
  let localDir: string;
  let runDir: string;
  const put = async (relative: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), text);
  };
  const prepare = async () => {
    const commands = await worktreePathCommands({ localDir, runDir, entries: (await captureDirectorySnapshot(localDir)).entries });
    await fs.cp(localDir, runDir, { recursive: true, verbatimSymlinks: true });
    for (const command of commands) await promisify(execFile)("sh", ["-c", command]);
    return commands;
  };
  const read = (relative: string) => fs.readFile(path.join(runDir, relative), "utf8");
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "worktree-run-paths-")));
    localDir = path.join(root, "workspace");
    runDir = path.join(root, "it's a \\n \"run\" $HOME");
    await fs.mkdir(localDir);
  });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));

  const name = (index: number) => `tree's ${"x".repeat(200)} ${index}`;

  it("name the folder of the run for every worktree in the workspace, also when they name an earlier folder", async () => {
    for (let index = 0; index < 60; index += 1) {
      await put(`workspace/${name(index)}/.git`, `gitdir: ${index % 2 ? `${localDir}/` : "../"}project/.git/worktrees/${name(index)}\n`);
      await put(`workspace/project/.git/worktrees/${name(index)}/gitdir`, `${index % 3 ? localDir : "/earlier/folder"}/${name(index)}/.git\n`);
    }
    expect((await prepare()).length).toBeGreaterThan(1);
    for (let index = 0; index < 60; index += 1) expect(await read(`${name(index)}/.git`)).toBe(`gitdir: ../project/.git/worktrees/${name(index)}\n`);
    for (let index = 0; index < 60; index += 1) expect(await read(`project/.git/worktrees/${name(index)}/gitdir`)).toBe(`${runDir}/${name(index)}/.git\n`);
  });

  it("let Git use a worktree in the run when the workspace has only absolute paths and is not there", async () => {
    const git = async (...args: string[]) => (await promisify(execFile)("git", ["-c", "user.name=Example", "-c", "user.email=example@example.test", ...args])).stdout.trim();
    await git("init", "-q", path.join(localDir, "project"));
    await git("-C", path.join(localDir, "project"), "commit", "-q", "--allow-empty", "-m", "first");
    await git("-C", path.join(localDir, "project"), "worktree", "add", "-q", "-b", "other", path.join(localDir, "nested/tree"));
    await fs.writeFile(path.join(localDir, "nested/tree/.git"), `gitdir: ${localDir}/project/.git/worktrees/tree\n`);
    await prepare();
    await fs.rename(localDir, path.join(root, "away"));
    await git("-C", path.join(runDir, "project"), "worktree", "prune");
    expect(await git("-C", path.join(runDir, "nested/tree"), "log", "-1", "--format=%s")).toBe("first");
  });

  it("stay as they are when the worktree is elsewhere, a link, too large or not a worktree", async () => {
    await put("outside", "/earlier/link/.git\n");
    const files = {
      "copy/.git": "gitdir: ../.git/worktrees/other\n",
      ".git/worktrees/other/gitdir": "/earlier/other/.git\n",
      "large/.git": "gitdir: ../.git/worktrees/large\n",
      ".git/worktrees/large/gitdir": `/${"x".repeat(8192)}/large/.git`,
      "module/.git": "gitdir: ../.git/modules/module\n",
      ".git/modules/module/gitdir": "/earlier/module/.git\n",
      "above/.git": "gitdir: ../../worktrees/above\n",
      "text/.git": "example",
      "link/.git": "gitdir: ../.git/worktrees/link\n",
      "alone/.git": "gitdir: ../.git/worktrees/alone\n",
    };
    for (const [name, text] of Object.entries(files)) await put(`workspace/${name}`, text);
    await put("worktrees/above/gitdir", "/earlier/above/.git\n");
    await fs.mkdir(path.join(localDir, ".git/worktrees/link"));
    await fs.symlink("../../../../outside", path.join(localDir, ".git/worktrees/link/gitdir"));
    expect(await prepare()).toEqual([]);
    for (const [name, text] of Object.entries(files)) expect(await read(name)).toBe(text);
  });
});
