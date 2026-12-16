import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureDirectorySnapshot, mergeDirectoryWithBaseline } from "./workspace-restore-merge.js";

const git = async (...args: string[]) => (await promisify(execFile)("git", args, {
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull },
})).stdout.trim();

let root: string;
let local: string;
let incoming: string;
let seed: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "restored-repositories-"));
  [local, incoming, seed] = ["local", "incoming", "seed"].map((name) => path.join(root, name)) as [string, string, string];
  await fs.mkdir(local);
  await fs.writeFile(path.join(local, "notes.txt"), "notes");
  await git("init", "-q", seed);
  await git("-C", seed, "-c", "user.name=Example", "-c", "user.email=example@example.test", "commit", "-q", "--allow-empty", "-m", "first");
  await fs.rm(path.join(seed, ".git", "hooks"), { recursive: true, force: true });
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function restore(change: (directory: string) => Promise<void>) {
  const baseline = await captureDirectorySnapshot(local, { exclude: [] });
  await fs.rm(incoming, { recursive: true, force: true });
  await fs.cp(local, incoming, { recursive: true, verbatimSymlinks: true });
  await change(incoming);
  const reported: string[] = [];
  await mergeDirectoryWithBaseline({ baseline, sourceDir: incoming, targetDir: local, onWithheldRepositoryEntries: (paths) => { reported.push(...paths); } });
  return reported;
}
const exists = (relative: string) => fs.lstat(path.join(local, relative)).then(() => true, () => false);
const place = async (directory: string, at: string) => {
  await fs.mkdir(path.join(directory, at), { recursive: true });
  await fs.cp(path.join(seed, ".git"), path.join(directory, at), { recursive: true });
};
const at = (directory: string, name: string) => directory === "." ? name : `${directory}/${name}`;

describe("Git data in restored files", () => {
  it.each([".", ".git", "fixtures/sample.git", "project/.git"])("keeps a repository with ordinary settings at %s", async (place_) => {
    const reported = await restore(async (directory) => {
      await place(directory, place_);
      const config = path.join(directory, place_, "config");
      await git("config", "-f", config, "remote.origin.url", "https://example.test/repository.git");
      for (const [key, value] of [["branch.main.merge", "refs/heads/main"], ["user.name", "Example"], ["user.email", "example@example.test"],
        ["core.autocrlf", "input"], ["core.untrackedCache", "true"], ["pull.rebase", "true"], ["filter.lfs.clean", "git-lfs clean -- %f"],
        ["filter.lfs.smudge", "git-lfs smudge -- %f"], ["filter.lfs.required", "true"], ["lfs.https://example.test/repository.git/info/lfs.access", "basic"]] as const) await git("config", "-f", config, key, value);
      await git("config", "-f", config, "filter.lfs.process", "git-lfs filter-process");
      await fs.mkdir(path.join(directory, place_, "hooks"));
      await fs.writeFile(path.join(directory, place_, "hooks", "pre-commit.sample"), "sample");
    });
    expect(reported).toEqual([]);
    expect(await git("--git-dir", path.join(local, place_), "log", "-1", "--format=%s")).toBe("first");
    expect(await fs.readFile(path.join(local, place_, "config"), "utf8")).toContain("https://example.test/repository.git");
  });

  it.each([
    ["core.fsmonitor", "example"], ["core.hooksPath", "hooks"], ["core.sshCommand", "example"], ["core.pager", "example"], ["core.editor", "example"],
    ["core.worktree", "../../../.."], ["filter.example.clean", "example"], ["filter.lfs.process", "example"], ["diff.example.command", "example"],
    ["diff.example.textconv", "example"], ["diff.external", "example"], ["merge.example.driver", "example"], ["credential.helper", "example"],
    ["include.path", "other"], ["includeIf.gitdir:/.path", "other"], ["gpg.program", "example"], ["alias.example", "example"],
    ["url.example.insteadOf", "https://example.test/"], ["remote.origin.uploadpack", "example"], ["remote.origin.receivepack", "example"],
    ["remote.origin.url", "ext::example"], ["lfs.customtransfer.example.path", "example"], ["gc.recentObjectsHook", "example"],
  ])("does not copy back the setting %s = %s and keeps the other files", async (key, value) => {
    for (const directory of ["fixtures/sample.git", ".git"]) {
      const reported = await restore(async (target) => {
        await place(target, directory);
        const config = path.join(target, directory, "config");
        await git("config", "-f", config, key, value);
        await git("config", "-f", config, "remote.second \"name\".url", "https://example.test/a\\b\"c;d#e.git");
        await fs.writeFile(path.join(target, "added.txt"), "added");
      });
      expect(reported).toEqual([at(directory, "config")]);
      const settings = await git("config", "-f", path.join(local, directory, "config"), "--list");
      expect(settings.toLowerCase()).not.toContain(`${key.toLowerCase()}=${value}`);
      expect(settings).toContain("remote.second \"name\".url=https://example.test/a\\b\"c;d#e.git");
      expect(settings).toContain("core.repositoryformatversion=0");
      expect(await exists(at(directory, "HEAD"))).toBe(true);
      expect(await exists("added.txt")).toBe(true);
    }
  });

  it("does not copy back hooks, in any letter case, and keeps a project folder with the same name", async () => {
    const reported = await restore(async (directory) => {
      await place(directory, "fixtures/sample.git");
      await place(directory, "second/.GIT");
      for (const folder of ["fixtures/sample.git/hooks", "second/.GIT/HOOKS", "src/hooks"]) await fs.mkdir(path.join(directory, folder), { recursive: true });
      await fs.writeFile(path.join(directory, "fixtures/sample.git/hooks/post-checkout"), "example");
      await fs.writeFile(path.join(directory, "second/.GIT/HOOKS/post-checkout"), "example");
      await fs.writeFile(path.join(directory, "src/hooks/example.ts"), "example");
      await fs.writeFile(path.join(directory, "src/config"), "example");
    });
    expect(reported).toEqual(["fixtures/sample.git/hooks/post-checkout", "second/.GIT/HOOKS/post-checkout"]);
    expect(await exists("src/hooks/example.ts")).toBe(true);
    expect(await exists("src/config")).toBe(true);
  });

  it("keeps the local settings when a run changes them to unknown ones", async () => {
    await place(local, "fixtures/sample.git");
    const config = path.join(local, "fixtures/sample.git/config");
    const before = await fs.readFile(config, "utf8");
    expect(await restore((directory) => git("config", "-f", path.join(directory, "fixtures/sample.git/config"), "core.pager", "example").then(() => {})))
      .toEqual(["fixtures/sample.git/config"]);
    expect(await fs.readFile(config, "utf8")).toBe(before);
  });

  it("leaves unchanged local settings and later commits alone", async () => {
    await place(local, "project/.git");
    await git("config", "-f", path.join(local, "project/.git/config"), "core.pager", "example");
    expect(await restore((directory) => fs.writeFile(path.join(directory, "project/.git/refs/heads/second"), "example"))).toEqual([]);
    expect(await exists("project/.git/refs/heads/second")).toBe(true);
    expect(await fs.readFile(path.join(local, "project/.git/config"), "utf8")).toContain("example");
  });

  it("does not complete a repository around unknown settings from an earlier run", async () => {
    expect(await restore((directory) => fs.writeFile(path.join(directory, "config"), "[core]\n\tpager = example\n"))).toEqual([]);
    const reported = await restore((directory) => fs.cp(path.join(seed, ".git", "objects"), path.join(directory, "objects"), { recursive: true })
      .then(() => fs.cp(path.join(seed, ".git", "refs"), path.join(directory, "refs"), { recursive: true }))
      .then(() => fs.copyFile(path.join(seed, ".git", "HEAD"), path.join(directory, "HEAD"))));
    expect(reported).toEqual(["HEAD", "objects", "refs"]);
    for (const name of reported) expect(await exists(name)).toBe(false);
  });

  it.each([["gitdir: ../outside", true], ["gitdir: /outside", true], ["gitdir: ../modules/example", false]])("checks a .git file with %s", async (content, withheld) => {
    const reported = await restore(async (directory) => {
      await fs.mkdir(path.join(directory, "modules/example"), { recursive: true });
      await fs.mkdir(path.join(directory, "child"));
      await fs.writeFile(path.join(directory, "child/.git"), content === "gitdir: ../outside" ? "gitdir: ../../outside" : content);
    });
    expect(reported).toEqual(withheld ? ["child/.git"] : []);
  });

  it("keeps a worktree folder that points to its own repository", async () => {
    const reported = await restore(async (directory) => {
      await place(directory, ".git");
      await fs.mkdir(path.join(directory, ".git/worktrees/second"), { recursive: true });
      await fs.copyFile(path.join(seed, ".git/HEAD"), path.join(directory, ".git/worktrees/second/HEAD"));
      await fs.writeFile(path.join(directory, ".git/worktrees/second/commondir"), "../..\n");
      await fs.writeFile(path.join(directory, ".git/worktrees/second/gitdir"), "/example/second/.git\n");
    });
    expect(reported).toEqual([]);
  });
});
