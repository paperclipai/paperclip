import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatRepositorySettings, readRepositorySettingsFile } from "./repository-settings.js";
import { describeRestoredRepositories, listRestoredRepositoryChanges, planRestoredRepositories, type RestoredRepositoryChanges, type RestoredRepositoryPlan, type RestoredSettingsLimits } from "./restored-repositories.js";
import { captureDirectorySnapshot, mergeDirectoryWithBaseline, type DirectorySnapshot } from "./workspace-restore-merge.js";

const git = async (...args: string[]) => (await promisify(execFile)("git", args, {
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull },
})).stdout.trim();

let root: string;
let local: string;
let incoming: string;
let seed: string;
let messages: string[] = [];
let changes: RestoredRepositoryChanges | undefined;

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

type Sent = "all files" | "only changed files";
const SENT: Sent[] = ["all files", "only changed files"];
let sent: Sent = "all files";

async function removeUnchangedFiles(directory: string, baseline: DirectorySnapshot, source: DirectorySnapshot) {
  const changed = [...source.entries].filter(([relative, entry]) => JSON.stringify(entry) !== JSON.stringify(baseline.entries.get(relative))).map(([relative]) => relative);
  for (const [relative, entry] of [...source.entries].reverse()) {
    if (changed.includes(relative)) continue;
    if (entry.kind !== "dir") await fs.rm(path.join(directory, relative));
    else if (!changed.some((name) => name.startsWith(`${relative}/`))) await fs.rm(path.join(directory, relative), { recursive: true });
  }
}

async function restore(change: (directory: string) => Promise<void>, meanwhile?: (directory: string) => Promise<void>, runDir?: string) {
  const baseline = await captureDirectorySnapshot(local, { exclude: [] });
  await fs.rm(incoming, { recursive: true, force: true });
  await fs.cp(local, incoming, { recursive: true, verbatimSymlinks: true });
  await change(incoming);
  await meanwhile?.(local);
  messages = [];
  const source = sent === "only changed files" ? await captureDirectorySnapshot(incoming, { exclude: [] }) : null;
  const sourceDir = source ? path.join(root, "changed") : incoming;
  if (source) {
    await fs.rm(sourceDir, { recursive: true, force: true });
    await fs.cp(incoming, sourceDir, { recursive: true, verbatimSymlinks: true });
    await removeUnchangedFiles(sourceDir, baseline, source);
  }
  await mergeDirectoryWithBaseline({ baseline, sourceDir, targetDir: local, ...source ? { snapshots: { source } } : {}, checkRepositories: true, runDir, onRepositoryFilesLeftOut: (message, all) => { messages.push(message); changes = all; } });
  return namesIn(messages);
}
const namesIn = (texts: string[]) => texts.flatMap((text) => [...text.matchAll(/"([^"]+)"/g)].map((match) => match[1]!)).sort();
async function restoreWithoutBaseline() {
  messages = [];
  await mergeDirectoryWithBaseline({ baseline: await captureDirectorySnapshot(local), sourceDir: incoming, targetDir: local, checkRepositories: true, onRepositoryFilesLeftOut: (message, all) => { messages.push(message); changes = all; } });
  return namesIn(messages);
}
const exists = (relative: string) => fs.lstat(path.join(local, relative)).then(() => true, () => false);
const place = async (directory: string, at: string) => {
  await fs.mkdir(path.join(directory, at), { recursive: true });
  await fs.cp(path.join(seed, ".git"), path.join(directory, at), { recursive: true });
};
const at = (directory: string, name: string) => directory === "." ? name : `${directory}/${name}`;

describe.each(SENT)("when the run sends %s", (mode) => {
beforeEach(() => { sent = mode; });

describe("Git data in restored files", () => {
  it.each([".", ".git", "fixtures/sample.git", "project/.git"])("keeps a repository with ordinary settings at %s", async (place_) => {
    const reported = await restore(async (directory) => {
      await place(directory, place_);
      const config = path.join(directory, place_, "config");
      await git("config", "-f", config, "remote.origin.url", "https://example.test/repository.git");
      for (const [key, value] of [["branch.main.merge", "refs/heads/main"], ["user.name", "Example"], ["user.email", "example@example.test"],
        ["core.autocrlf", "input"], ["core.untrackedCache", "true"], ["core.protectHFS", "true"], ["core.protectNTFS", "true"], ["pull.rebase", "true"], ["filter.lfs.clean", "git-lfs clean -- %f"],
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
    ["core.worktree", "../../../.."], ["core.protectHFS", "false"], ["core.protectNTFS", "0"], ["filter.example.clean", "example"], ["filter.lfs.process", "example"], ["diff.example.command", "example"],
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
    const tellsCaseApart = !await exists("second/.git");
    expect(reported).toEqual(["fixtures/sample.git/hooks", ...tellsCaseApart ? [] : ["second/.GIT/HOOKS"]]);
    expect(await exists("second/.GIT/HOOKS/post-checkout")).toBe(tellsCaseApart);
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
    expect(messages[0]).toContain("left out all of them");
    for (const name of reported) expect(await exists(name)).toBe(false);
  });

  it.each([
    { place: "the repository folder itself", folder: "tools" },
    { place: "the workspace root, as a repository", folder: "." },
    { place: "a folder that a hooks link names and that contains the repository", folder: "hooked" },
    { place: "the workspace root, named by a hooks link", folder: ".", linksHooks: true },
  ])("copies new project files in $place when it leaves out all Git changes", async ({ folder, linksHooks }) => {
    await place(local, "shared.git");
    const repository = folder === "hooked" ? "hooked/inner.git" : linksHooks ? "inner.git" : folder;
    if (folder === "hooked" || linksHooks) {
      await place(local, repository);
      await fs.symlink("..", path.join(local, repository, "hooks"));
    } else {
      await fs.mkdir(path.join(local, repository), { recursive: true });
      await fs.copyFile(path.join(seed, ".git/HEAD"), path.join(local, repository, "HEAD"));
      await fs.writeFile(path.join(local, repository, "commondir"), `${path.relative(repository, "shared.git")}\n`);
    }
    await fs.mkdir(path.join(local, "unfinished"));
    await fs.writeFile(path.join(local, "unfinished/config"), "[core]\n\tpager = example\n");
    const reported = await restore(async (directory) => {
      for (const part of ["objects", "refs", "HEAD"]) await fs.cp(path.join(seed, ".git", part), path.join(directory, "unfinished", part), { recursive: true });
      await fs.writeFile(path.join(directory, folder, "example.txt"), "example");
      await fs.mkdir(path.join(directory, folder, "source"));
      await fs.writeFile(path.join(directory, folder, "source/example.txt"), "example");
      if (folder === "hooked" || linksHooks) await fs.writeFile(path.join(directory, folder, "post-checkout"), "example");
    });
    expect(messages[0]).toContain("left out all of them");
    expect(reported).toEqual([...folder === "hooked" || linksHooks ? [at(folder, "post-checkout")] : [], "unfinished/HEAD", "unfinished/objects", "unfinished/refs"].sort());
    for (const name of ["example.txt", "source/example.txt"]) expect(await fs.readFile(path.join(local, folder, name), "utf8")).toBe("example");
    expect(await exists(at(folder, "post-checkout"))).toBe(false);
  });

  it.each([["gitdir: ../outside", true], ["gitdir: /outside", true], ["gitdir: ../modules/example", false]])("checks a .git file with %s", async (content, withheld) => {
    const reported = await restore(async (directory) => {
      await fs.mkdir(path.join(directory, "modules/example"), { recursive: true });
      await fs.mkdir(path.join(directory, "child"));
      await fs.writeFile(path.join(directory, "child/.git"), content === "gitdir: ../outside" ? "gitdir: ../../outside" : content);
    });
    expect(reported).toEqual(withheld ? ["child/.git"] : []);
  });

  describe("objects that a repository borrows", () => {
    const put = async (file: string, text: string) => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, text);
    };
    const borrow = (directory: string, text: string, store = "project/.git/objects") => put(path.join(directory, store, "info/alternates"), text);
    const subjects = () => git("--git-dir", path.join(local, "project/.git"), "log", "--all", "--format=%s");
    let outside: string;
    beforeEach(async () => {
      outside = path.join(root, "outside/.git");
      await git("init", "-q", path.dirname(outside));
      await git("-C", path.dirname(outside), "-c", "user.name=Example", "-c", "user.email=example@example.test", "commit", "-q", "--allow-empty", "-m", "outside");
    });

    it.each(["a new repository", "an existing repository"])("are left out when they are outside the workspace, in %s", async (kind) => {
      if (kind === "an existing repository") await place(local, "project/.git");
      const commit = await git("--git-dir", outside, "rev-parse", "HEAD");
      expect(await restore(async (directory) => {
        if (kind === "a new repository") await place(directory, "project/.git");
        await borrow(directory, `# objects\n${outside}/objects\n`);
        await put(path.join(directory, "project/.git/refs/heads/other"), `${commit}\n`);
        await put(path.join(directory, "project/new.txt"), "new");
      })).toEqual(["project/.git/objects/info/alternates"]);
      await expect(subjects()).rejects.toThrow();
      await expect(git("--git-dir", path.join(local, "project/.git"), "cat-file", "-e", commit)).rejects.toThrow();
      expect(await fs.readFile(path.join(local, "project/new.txt"), "utf8")).toBe("new");
    });

    it("are kept when they are in the workspace", async () => {
      expect(await restore(async (directory) => {
        await place(directory, "project/.git");
        await fs.rename(path.join(directory, "project/.git/objects"), path.join(directory, "store"));
        await fs.mkdir(path.join(directory, "project/.git/objects"));
        await borrow(directory, "../../../store\n");
      })).toEqual([]);
      expect(await subjects()).toBe("first");
    });

    it.each([
      ["through a second store", async (directory: string) => { await borrow(directory, "../../../store\n"); await borrow(directory, `${outside}/objects\n`, "store"); }, ["store/info/alternates"]],
      ["through a link", async (directory: string) => { await borrow(directory, "../../../link\n"); await fs.symlink(path.join(outside, "objects"), path.join(directory, "link")); }, ["link", "project/.git/objects/info/alternates"]],
      ["with a quoted name", (directory: string) => borrow(directory, `${JSON.stringify(`${outside}/objects`)}\n`), ["project/.git/objects/info/alternates"]],
      ["in a long list", (directory: string) => borrow(directory, `${"../../../none\n".repeat(40)}${outside}/objects\n`), ["project/.git/objects/info/alternates"]],
    ] as const)("are left out when they are outside the workspace %s", async (_name, change, expected) => {
      const reported = await restore(async (directory) => {
        await place(directory, "project/.git");
        await change(directory);
      });
      expect(reported.length).toBeGreaterThan(0);
      for (const name of reported) expect(expected).toContain(name);
      expect(await git("--git-dir", path.join(local, "project/.git"), "count-objects", "-v")).not.toContain("outside");
    });
  });

  describe("absolute paths in the folder of the run", () => {
    const commit = (directory: string, subject: string) => git("-C", directory, "-c", "user.name=Example", "-c", "user.email=example@example.test", "commit", "-q", "--allow-empty", "-m", subject);
    const history = (directory: string, name: string) => git("-C", path.join(directory, name), "log", "--format=%s");
    const text = (name: string) => fs.readFile(path.join(local, name), "utf8");
    const run = async (change: (directory: string) => Promise<unknown>) => {
      const folder = await fs.realpath(root).then((real) => path.join(real, "incoming"));
      return await restore(async () => { await change(folder); }, undefined, folder);
    };

    it("lead to the same place in the workspace, so shared clones and worktrees keep their commits on both sides", async () => {
      expect(await run(async (folder) => {
        await git("clone", "-q", seed, path.join(folder, "project"));
        await git("clone", "-q", "--shared", path.join(folder, "project"), path.join(folder, "clone"));
        await git("clone", "-q", "--shared", path.join(folder, "clone"), path.join(folder, "nested/second"));
        await git("-C", path.join(folder, "project"), "worktree", "add", "-q", "-b", "other", path.join(folder, "nested/tree"));
        for (const name of ["clone", "nested/second", "nested/tree"]) await commit(path.join(folder, name), `work in ${name}`);
      })).toEqual([]);
      expect(await text("nested/tree/.git")).toBe("gitdir: ../../project/.git/worktrees/tree\n");
      expect(await text("clone/.git/objects/info/alternates")).toBe("../../../project/.git/objects\n");
      const check = async (directory: string, ...subjects: string[]) => {
        for (const name of ["clone", "nested/second", "nested/tree"]) {
          expect(await history(directory, name)).toBe([...subjects.map((subject) => `${subject} in ${name}`), `work in ${name}`, "first"].join("\n"));
          await git("-C", path.join(directory, name), "fsck", "--full", "--strict");
        }
      };
      await check(local);
      expect(await run(async (folder) => {
        await check(folder);
        for (const name of ["clone", "nested/second", "nested/tree"]) await commit(path.join(folder, name), `more in ${name}`);
      })).toEqual([]);
      await check(local, "more");
    });

    it("are left out when a link in them leads outside, line by line", async () => {
      const outside = path.join(root, "outside");
      await fs.cp(seed, outside, { recursive: true });
      expect(await run(async (folder) => {
        await git("clone", "-q", seed, path.join(folder, "project"));
        await git("clone", "-q", "--shared", path.join(folder, "project"), path.join(folder, "clone"));
        await fs.symlink(outside, path.join(folder, "link"));
        await fs.appendFile(path.join(folder, "clone/.git/objects/info/alternates"), `${folder}/link/.git/objects\n${outside}/.git/objects\n/example/objects\n`);
        await fs.mkdir(path.join(folder, "tree"));
        await fs.writeFile(path.join(folder, "tree/.git"), `gitdir: ${folder}/link/.git\n`);
      })).toEqual(["clone/.git/objects/info/alternates", "tree/.git"]);
      expect(await text("clone/.git/objects/info/alternates")).toBe("../../../project/.git/objects\n");
      expect(await history(local, "clone")).toBe("first");
    });

    it.each(["absolute", "relative"])("are followed link by link when they also go up (%s)", async (kind) => {
      const real = await fs.realpath(local);
      await fs.cp(seed, path.join(root, "outside"), { recursive: true });
      await fs.mkdir(path.join(local, "a/b/c"), { recursive: true });
      await fs.symlink("../../..", path.join(local, "a/b/c/up"));
      const start = kind === "absolute" ? real : `../../${path.basename(real)}`;
      expect(await restore(async (directory) => {
        await fs.mkdir(path.join(directory, "tree"));
        await fs.writeFile(path.join(directory, "tree/.git"), `gitdir: ${start}/a/b/c/up/../outside/.git\n`);
      })).toEqual(["tree/.git"]);
    });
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

  it("restores an ordinary project folder that only has some names in common with a repository", async () => {
    const add = (value: string) => async (directory: string) => {
      for (const folder of ["data/objects", "data/refs"]) await fs.mkdir(path.join(directory, folder), { recursive: true });
      await fs.writeFile(path.join(directory, "data/objects/one.json"), "{}");
      await fs.writeFile(path.join(directory, "data/config"), value);
    };
    expect(await restore(add("{\"first\":true}"))).toEqual([]);
    expect(await restore(add("{\"second\":true}"))).toEqual([]);
    expect(await fs.readFile(path.join(local, "data/config"), "utf8")).toBe("{\"second\":true}");
  });

  it("checks settings from an earlier run when another entry is left out too", async () => {
    await restore(async (directory) => {
      await fs.mkdir(path.join(directory, "project/.git"), { recursive: true });
      await fs.writeFile(path.join(directory, "project/.git/config"), "[core]\n\tfsmonitor = example\n");
    });
    const reported = await restore(async (directory) => {
      const settings = await fs.readFile(path.join(directory, "project/.git/config"));
      await place(directory, "project/.git");
      await fs.writeFile(path.join(directory, "project/.git/config"), settings);
      await fs.mkdir(path.join(directory, "project/.git/hooks"));
      await fs.writeFile(path.join(directory, "project/.git/hooks/post-checkout"), "example");
    });
    expect(reported).toEqual(["HEAD", "hooks", "logs/HEAD", "logs/refs", "objects", "refs"].map((name) => `project/.git/${name}`));
  });

  it("completes a repository when the same run replaces unknown settings from an earlier run", async () => {
    await restore(async (directory) => {
      await fs.mkdir(path.join(directory, "project/.git"), { recursive: true });
      await fs.writeFile(path.join(directory, "project/.git/config"), "[core]\n\tpager = example\n");
    });
    expect(await restore((directory) => place(directory, "project/.git"))).toEqual([]);
    expect(await git("--git-dir", path.join(local, "project/.git"), "log", "-1", "--format=%s")).toBe("first");
  });

  it("keeps the ordinary settings of a new worktree settings file", async () => {
    const reported = await restore(async (directory) => {
      await place(directory, "project/.git");
      await fs.writeFile(path.join(directory, "project/.git/config.worktree"), "[core]\n\tsparseCheckout = true\n\tpager = example\n");
    });
    expect(reported).toEqual(["project/.git/config.worktree"]);
    expect(await git("config", "-f", path.join(local, "project/.git/config.worktree"), "--list")).toBe("core.sparsecheckout=true");
  });
});

describe("folders that Git opens as a repository", () => {
  const PARTS = ["HEAD", "objects", "refs", "commondir"] as const;
  const subsets = Array.from({ length: 2 ** PARTS.length }, (_, bits) => PARTS.filter((_part, index) => bits & (1 << index)));
  const addParts = async (directory: string, parts: readonly string[]) => {
    const target = path.join(directory, "project/data");
    await fs.mkdir(target, { recursive: true });
    for (const part of parts) {
      if (part === "commondir") await fs.writeFile(path.join(target, part), "../shared\n");
      else await fs.cp(path.join(seed, ".git", part), path.join(target, part), { recursive: true });
    }
  };

  it.each([...subsets.map((parts) => [parts, "valid"] as const), [["HEAD", "objects", "refs"], "invalid"] as const])("agrees with Git about a folder with %j and a %s HEAD", async (parts, head) => {
    const reported = await restore(async (directory) => {
      await place(directory, "project/shared");
      await addParts(directory, parts);
      if (head === "invalid") await fs.writeFile(path.join(directory, "project/data/HEAD"), "example\n");
      await fs.writeFile(path.join(directory, "project/data/config"), "[core]\n\tpager = example\n");
    });
    const opens = await git("--git-dir", path.join(incoming, "project/data"), "rev-parse", "--git-dir").then(() => true, () => false);
    expect(reported).toEqual(opens ? ["project/data/config"] : []);
  });

  const orders = <T>(values: readonly T[]): T[][] => values.length < 2 ? [[...values]]
    : values.flatMap((value, index) => orders([...values.slice(0, index), ...values.slice(index + 1)]).map((rest) => [value, ...rest]));

  it.each(["own objects", "shared objects"].flatMap((layout) => orders(["settings", "HEAD", "objects", "hook"]).map((order) => [layout, order] as const)))(
    "runs no program when a repository with %s arrives in the order %j", async (layout, order) => {
      const marker = path.join(root, "marker");
      const common = layout === "own objects" ? "project/.git" : "project/shared";
      const steps: Record<string, (directory: string) => Promise<void>> = {
        settings: async (directory) => {
          await fs.mkdir(path.join(directory, common), { recursive: true });
          const program = `echo ran >> '${marker}'`;
          await fs.writeFile(path.join(directory, common, "config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tfsmonitor = "${program}"\n[filter "example"]\n\tclean = "${program}; cat"\n`);
          await fs.writeFile(path.join(directory, "project/.gitattributes"), "* filter=example\n");
        },
        HEAD: async (directory) => {
          await fs.mkdir(path.join(directory, "project/.git"), { recursive: true });
          await fs.copyFile(path.join(seed, ".git/HEAD"), path.join(directory, "project/.git/HEAD"));
          if (common !== "project/.git") await fs.writeFile(path.join(directory, "project/.git/commondir"), "../shared\n");
        },
        objects: async (directory) => {
          for (const name of ["objects", "refs"]) await fs.cp(path.join(seed, ".git", name), path.join(directory, common, name), { recursive: true });
        },
        hook: async (directory) => {
          await fs.mkdir(path.join(directory, common, "hooks"), { recursive: true });
          for (const name of ["post-index-change", "post-checkout", "reference-transaction"]) {
            await fs.writeFile(path.join(directory, common, "hooks", name), `#!/bin/sh\necho ran >> '${marker}'\n`, { mode: 0o755 });
          }
        },
      };
      await fs.mkdir(path.join(local, "project"));
      for (const [index, step] of order.entries()) {
        await restore(async (directory) => {
          await steps[step]!(directory);
          await fs.writeFile(path.join(directory, "project/notes.txt"), `notes ${index}`);
        });
        for (const args of [["status"], ["add", "."], ["checkout", "-q", "-b", `step-${index}`]]) await git("-C", path.join(local, "project"), ...args).catch(() => "");
        expect(await fs.readFile(path.join(local, "project/notes.txt"), "utf8")).toBe(`notes ${index}`);
      }
      expect(await fs.lstat(marker).then(() => true, () => false)).toBe(false);
    }, 60_000);

  it("checks the shared repository again when a worktree starts to point to it", async () => {
    await place(local, "project/first");
    await fs.mkdir(path.join(local, "project/.git"), { recursive: true });
    await fs.copyFile(path.join(seed, ".git/HEAD"), path.join(local, "project/.git/HEAD"));
    await fs.writeFile(path.join(local, "project/.git/commondir"), "../first\n");
    await restore(async (directory) => {
      await place(directory, "project/second");
      await fs.rm(path.join(directory, "project/second/HEAD"));
      await fs.writeFile(path.join(directory, "project/second/config"), "[core]\n\tpager = example\n");
    });
    expect(await restore((directory) => fs.writeFile(path.join(directory, "project/.git/commondir"), "../second\n"))).toEqual(["project/.git/commondir"]);
  });
});

describe("links in restored repositories", () => {
  const orders = <T>(values: readonly T[]): T[][] => values.length < 2 ? [[...values]]
    : values.flatMap((value, index) => orders([...values.slice(0, index), ...values.slice(index + 1)]).map((rest) => [value, ...rest]));

  it.each([".git", "commondir", "core.worktree", ".git link"].flatMap((pointer) => [[["link", "pointer"]], [["pointer", "link"]], [["both"]]].map(([order]) => [pointer, order!] as const)))(
    "do not let %s leave the workspace through a symbolic link, in the order %j", async (pointer, order) => {
      const outside = path.join(root, "outside");
      await fs.cp(path.join(seed, ".git"), path.join(outside, "repository"), { recursive: true });
      await git("config", "-f", path.join(outside, "repository/config"), "core.pager", "outside");
      const link = (directory: string) => fs.symlink(outside, path.join(directory, "project/link"));
      const addPointer = async (directory: string) => {
        if (pointer === ".git") await fs.writeFile(path.join(directory, "project/.git"), "gitdir: link/repository\n");
        else if (pointer === ".git link") await fs.symlink("link/repository", path.join(directory, "project/.git"));
        else {
          await place(directory, "project/.git");
          if (pointer === "commondir") {
            await fs.rm(path.join(directory, "project/.git/objects"), { recursive: true });
            await fs.writeFile(path.join(directory, "project/.git/commondir"), "../link/repository\n");
          } else await git("config", "-f", path.join(directory, "project/.git/config"), "core.worktree", "../link");
        }
      };
      await fs.mkdir(path.join(local, "project"));
      let reported: string[] = [];
      for (const step of order) {
        reported = await restore(async (directory) => {
          if (step !== "pointer") await link(directory);
          if (step !== "link") await addPointer(directory);
        });
      }
      expect(reported).toEqual(order.at(-1) === "link" ? ["project/link"] : [{ ".git": "project/.git", ".git link": "project/.git", commondir: "project/.git/commondir", "core.worktree": "project/.git/config" }[pointer]]);
      expect(await git("-C", path.join(local, "project"), "config", "--get", "core.pager").catch(() => "")).toBe("");
      expect(path.relative(root, await git("-C", path.join(local, "project"), "rev-parse", "--show-toplevel").catch(() => ""))).not.toContain("outside");
    });

  it("keep working when they stay in the workspace", async () => {
    expect(await restore(async (directory) => {
      await place(directory, "modules/example");
      await fs.mkdir(path.join(directory, "project"));
      await fs.symlink("../modules", path.join(directory, "project/link"));
      await fs.writeFile(path.join(directory, "project/.git"), "gitdir: link/example\n");
      await git("config", "-f", path.join(directory, "modules/example/config"), "core.worktree", "../../project");
    })).toEqual([]);
    expect(await git("-C", path.join(local, "project"), "log", "-1", "--format=%s")).toBe("first");
  });
});

describe("files that a run deletes from a repository", () => {
  const prepare = async () => {
    await place(local, "project/.git");
    await git("config", "-f", path.join(local, "project/.git/config"), "core.pager", "example");
    await fs.mkdir(path.join(local, "project/.git/hooks"));
    await fs.writeFile(path.join(local, "project/.git/hooks/pre-commit"), "example");
  };
  const remove = (...names: string[]) => async (directory: string) => {
    for (const name of names) await fs.rm(path.join(directory, name), { recursive: true });
  };

  it("keeps the local settings and hooks while the repository stays", async () => {
    await prepare();
    expect(await restore(remove("project/.git/config", "project/.git/hooks", "notes.txt"))).toEqual(["project/.git/config", "project/.git/hooks"]);
    expect(messages[0]).toContain("the local files stay");
    expect(await fs.readFile(path.join(local, "project/.git/config"), "utf8")).toContain("example");
    expect(await exists("project/.git/hooks/pre-commit")).toBe(true);
    expect(await exists("notes.txt")).toBe(false);
  });

  it.each(["project/.git", "project"])("deletes everything when the run deletes %s", async (directory) => {
    await prepare();
    expect(await restore(remove(directory))).toEqual([]);
    expect(await exists(directory)).toBe(false);
  });

  it.each([true, false])("follows the same rule in a restore without a baseline (repository stays: %s)", async (stays) => {
    await prepare();
    await fs.cp(local, incoming, { recursive: true });
    await remove(...stays ? ["project/.git/config", "project/.git/hooks"] : ["project/.git"])(incoming);
    expect(await restoreWithoutBaseline()).toEqual(stays ? ["project/.git/config", "project/.git/hooks"] : []);
    expect(await exists("project/.git/hooks/pre-commit")).toBe(stays);
  });
});

describe("files that stay, change or disappear next to a restored repository", () => {
  const ORDINARY = "[core]\n\tbare = false\n";
  const UNKNOWN = "[core]\n\tbare = false\n[example]\n\tunknown = 1\n";
  const write = async (directory: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true });
      await fs.rm(path.join(directory, name), { recursive: true, force: true });
      if (text.startsWith("link:")) await fs.symlink(text.slice(5), path.join(directory, name));
      else await fs.writeFile(path.join(directory, name), text);
    }
  };
  const HEAD = "ref: refs/heads/main\n";
  const worktree = { "w/HEAD": HEAD, "w/commondir": "../common\n" };
  const common = { "common/objects/x": "1", "common/refs/x": "1", "common/config": ORDINARY };
  const plain = { "r/HEAD": HEAD, "r/objects/x": "1", "r/refs/x": "1", "r/config": ORDINARY };
  const text = (name: string) => fs.readFile(path.join(local, name), "utf8");

  it("checks the settings of a shared repository when only they change", async () => {
    await write(local, { ...worktree, ...common });
    expect(await restore((directory) => write(directory, { "common/config": UNKNOWN }))).toEqual(["common/config"]);
    expect(await text("common/config")).toBe(ORDINARY);
  });

  it("does not let a new link move an unchanged .git file out of the workspace", async () => {
    await write(local, { "p/.git": "gitdir: ../link/repo\n", "link/repo/a": "1" });
    expect(await restore(async (directory) => {
      await fs.rm(path.join(directory, "link"), { recursive: true });
      await write(directory, { link: `link:${path.join(root, "outside")}` });
    })).toEqual(["link"]);
  });

  it("uses a local HEAD file that became valid during the run", async () => {
    await write(local, { ...plain, "r/HEAD": "not yet\n" });
    expect(await restore((directory) => write(directory, { "r/config": UNKNOWN }), (directory) => write(directory, { "r/HEAD": HEAD }))).toEqual(["r/config"]);
    expect(await text("r/config")).toBe(ORDINARY);
  });

  it.each(["objects", "refs", "HEAD"])("does not count a local %s that another run deleted during the run", async (part) => {
    await write(local, { ...plain, "r/config": UNKNOWN, "other/HEAD": HEAD, "other/objects/x": "1", "other/refs/x": "1" });
    expect(await restore((directory) => write(directory, { "other/config": UNKNOWN }), (directory) => fs.rm(path.join(directory, "r", part), { recursive: true }))).toEqual(["other/config"]);
    expect(await text("other/config")).not.toContain("unknown");
    expect(await exists(`r/${part}`)).toBe(false);
  });

  it("uses a worktree folder that another run added during the run", async () => {
    await write(local, common);
    expect(await restore((directory) => write(directory, { "common/config": UNKNOWN }), (directory) => write(directory, worktree))).toEqual(["common/config"]);
  });

  it("uses a .git file that another run added during the run", async () => {
    await write(local, { "link/repo/a": "1" });
    expect(await restore(async (directory) => {
      await fs.rm(path.join(directory, "link"), { recursive: true });
      await write(directory, { link: `link:${path.join(root, "outside")}` });
    }, (directory) => write(directory, { "p/.git": "gitdir: ../link/repo\n" }))).toEqual(["link"]);
  });

  it("keeps a local file that changed during the run although the run deleted it", async () => {
    await write(local, { ...plain, "r/HEAD": "not yet\n" });
    expect(await restore(async (directory) => {
      await fs.rm(path.join(directory, "r/HEAD"));
      await write(directory, { "r/config": UNKNOWN });
    }, (directory) => write(directory, { "r/HEAD": HEAD }))).toEqual(["r/config"]);
  });

  it("still checks the old shared repository when the new commondir file is left out", async () => {
    await write(local, { ...worktree, ...common, "second/config": UNKNOWN, "second/objects/x": "1", "second/refs/x": "1" });
    expect(await restore((directory) => write(directory, { "w/commondir": "../second\n", "common/config": UNKNOWN }))).toEqual(["common/config", "w/commondir"]);
  });

  it("does not let a changed link give an unchanged commondir file another repository with unknown settings", async () => {
    await write(local, { "w/HEAD": HEAD, "w/commondir": "../link\n", ...common, link: "link:common", "second/config": UNKNOWN, "second/objects/x": "1", "second/refs/x": "1" });
    expect(await restore((directory) => write(directory, { link: "link:second" }))).toEqual(["link"]);
    expect(await fs.readlink(path.join(local, "link"))).toBe("common");
  });

  it("does not let a folder that replaces a link move an unchanged .git file out of the workspace", async () => {
    await write(local, { "a/b/c/x": "1", link: "link:a/b/c", "repo/x": "1", "p/.git": "gitdir: ../link/../../../repo\n" });
    expect(await restore(async (directory) => {
      await fs.rm(path.join(directory, "link"));
      await fs.mkdir(path.join(directory, "link"));
    })).toEqual(["link"]);
    expect(await fs.readlink(path.join(local, "link"))).toBe("a/b/c");
  });

  it("keeps a link that a .git file needs to stay in the workspace", async () => {
    await write(local, { "a/b/c/x": "1", link: "link:a/b/c", "repo/x": "1", "p/.git": "gitdir: ../link/../../../repo\n" });
    expect(await restore((directory) => fs.rm(path.join(directory, "link")))).toEqual(["link"]);
    expect(await fs.readlink(path.join(local, "link"))).toBe("a/b/c");
  });

  it("checks the local core.worktree setting when the new settings file is left out", async () => {
    await write(local, { ...plain, "r/config": "[core]\n\tbare = false\n\tworktree = ../link\n", "link/x": "1" });
    expect(await restore(async (directory) => {
      await fs.rm(path.join(directory, "link"), { recursive: true });
      await write(directory, { "r/config": UNKNOWN, link: `link:${path.join(root, "outside")}` });
    })).toEqual(["link", "r/config"]);
  });

  it("does not complete a repository around unknown settings when a new worktree points to it in the same run", async () => {
    await write(local, { "odd/config": UNKNOWN, "odd/objects/x": "1", "odd/refs/x": "1" });
    expect(await restore((directory) => write(directory, { "odd/HEAD": HEAD, "new/.git/HEAD": HEAD, "new/.git/commondir": "../../odd\n" }))).toEqual(["new/.git", "odd/HEAD"]);
  });

  it.each(["shared", "c/.git"])("finds the core.worktree setting of a shared repository from the folder of each worktree (%s)", async (owner) => {
    const settings = "[core]\n\trepositoryformatversion = 1\n\tbare = false\n\tworktree = ../link\n[extensions]\n\tworktreeConfig = true\n";
    await write(local, { "shared/HEAD": HEAD, "shared/config": settings, "shared/objects/x": "1", "shared/refs/x": "1", "c/.git/HEAD": HEAD, "c/.git/commondir": "../../shared\n" });
    const link = path.join(path.dirname(owner), "link");
    expect(await restore((directory) => write(directory, { [link]: `link:${path.join(root, "outside")}` }))).toEqual([link]);
  });

  it("checks the core.worktree setting of a local settings file that stays after the run deleted it", async () => {
    await write(local, { ...plain, "r/config": "[core]\n\tbare = false\n\tworktree = ../link\n", "link/x": "1" });
    expect(await restore(async (directory) => {
      await fs.rm(path.join(directory, "r/config"));
      await fs.rm(path.join(directory, "link"), { recursive: true });
      await write(directory, { link: `link:${path.join(root, "outside")}` });
    })).toEqual(["link", "r/config"]);
  });

  it.runIf(process.platform === "darwin")("checks a .git file that replaces one in another letter case", async () => {
    await place(local, "inside");
    await fs.mkdir(path.join(local, "p"));
    expect(await restore((directory) => write(directory, { "p/.git": "gitdir: ../../outside\n" }), (directory) => write(directory, { "p/.GIT": "gitdir: ../inside\n" }))).toEqual(["p/.git"]);
    expect(await fs.readFile(path.join(local, "p/.git"), "utf8")).toBe("gitdir: ../inside\n");
  });

  it.runIf(process.platform === "darwin")("follows names in another letter case where the file system does", async () => {
    await write(local, { ...worktree, "w/commondir": "../COMMON\n", ...common });
    expect(await restore((directory) => write(directory, { "common/config": UNKNOWN }))).toEqual(["common/config"]);
  });
});
});

describe("a workspace that changes during the check", () => {
  it.each([1, 3])("makes a new plan, and stops when the workspace changes %s times", async (times) => {
    for (let index = 0; index < times; index += 1) {
      await place(local, `modules/${index}`);
      await git("config", "-f", path.join(local, `modules/${index}/config`), "example.unknown", "1");
      await fs.writeFile(path.join(local, `modules/${index}/HEAD`), "not yet");
    }
    await fs.cp(local, incoming, { recursive: true });
    let changes = 0;
    const entries = (await captureDirectorySnapshot(incoming, { exclude: [] })).entries;
    const plan = planRestoredRepositories({
      sourceDir: incoming, targetDir: local, source: entries, local: entries, isRemoved: () => false,
      isChanged: async (relative) => {
        if (relative === "modules/0/HEAD" && changes < times) await fs.copyFile(path.join(seed, ".git/HEAD"), path.join(local, `modules/${changes++}/HEAD`));
        return false;
      },
    });
    if (times === 1) expect((await plan).withheld.size).toBe(0);
    else await expect(plan).rejects.toMatchObject({ code: "WORKSPACE_RESTORE_INVALID_GIT_METADATA" });
  });
});

describe("a restore without a baseline", () => {
  it.each(["config", "hooks/pre-commit"])("finds a change in a large %s file with the same size and time", async (name) => {
    await place(local, "project/.git");
    await fs.mkdir(path.join(local, "project/.git/hooks"));
    const file = path.join(local, "project/.git", name);
    await fs.writeFile(file, `# ${"a".repeat(1100 * 1024)}\n[core]\n\tpager = first\n`);
    await fs.cp(local, incoming, { recursive: true });
    const changed = path.join(incoming, "project/.git", name);
    await fs.writeFile(changed, (await fs.readFile(file, "utf8")).replace("pager = first", "pager = other"));
    const { atime, mtime } = await fs.stat(file);
    await fs.utimes(changed, atime, mtime);
    expect(await restoreWithoutBaseline()).toEqual([name === "config" ? "project/.git/config" : "project/.git/hooks"]);
    expect(await fs.readFile(file, "utf8")).toContain("pager = first");
  });

  it.skipIf(process.platform === "win32").each(["config", "HEAD", "commondir", "hooks/pre-commit", "../.git"])("does not wait for a named pipe at %s", async (name) => {
    await place(incoming, name === "../.git" ? "project/other" : "project/.git");
    const file = path.join(incoming, "project/.git", name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.rm(file, { recursive: true, force: true });
    await promisify(execFile)("mkfifo", [file === path.join(incoming, "project/.git") ? path.join(incoming, "project/.git") : file]);
    const result = await Promise.race([restoreWithoutBaseline().then(() => "finished"), new Promise((resolve) => setTimeout(resolve, 5_000, "waiting"))]);
    expect(result).toBe("finished");
  }, 10_000);
});

describe.each(SENT)("ordinary projects when the run sends %s", (mode) => {
  beforeEach(() => { sent = mode; });
  const as = ["-c", "user.name=Example", "-c", "user.email=example@example.test", "-c", "protocol.file.allow=always"];

  it("keep their clones, worktrees, submodules, LFS settings and bare repositories", async () => {
    const steps: Array<(directory: string) => Promise<unknown>> = [
      (directory) => git("clone", "-q", seed, path.join(directory, "clone")),
      (directory) => git("-C", path.join(directory, "clone"), ...as, "worktree", "add", "-q", "--relative-paths", "../tree", "-b", "second").catch(() =>
        git("-C", path.join(directory, "clone"), "worktree", "add", "-q", "../tree", "-b", "second").then(async () => {
          await fs.writeFile(path.join(directory, "tree/.git"), "gitdir: ../clone/.git/worktrees/tree\n");
        })),
      (directory) => git("-C", path.join(directory, "clone"), ...as, "submodule", "--quiet", "add", seed, "modules/example"),
      async (directory) => {
        const config = path.join(directory, "clone/.git/config");
        for (const [key, value] of [["clean", "git-lfs clean -- %f"], ["smudge", "git-lfs smudge -- %f"], ["process", "git-lfs filter-process"], ["required", "true"]] as const) {
          await git("config", "-f", config, `filter.lfs.${key}`, value);
        }
      },
      (directory) => git("clone", "-q", "--bare", seed, path.join(directory, "fixtures/bare.git")),
      (directory) => git("-C", path.join(directory, "clone"), ...as, "commit", "-q", "--allow-empty", "-m", "second"),
      (directory) => fs.rm(path.join(directory, "fixtures"), { recursive: true }),
      async (directory) => {
        await fs.rm(path.join(directory, "tree"), { recursive: true });
        await git("clone", "-q", seed, path.join(directory, "tree"));
      },
    ];
    for (const step of steps) {
      expect(await restore(async (directory) => { await step(directory); })).toEqual([]);
      expect(messages).toEqual([]);
    }
    expect(await git("-C", path.join(local, "clone"), "log", "-1", "--format=%s")).toBe("second");
    expect(await git("-C", path.join(local, "tree"), "log", "-1", "--format=%s")).toBe("first");
    expect(await git("-C", path.join(local, "clone/modules/example"), "log", "-1", "--format=%s")).toBe("first");
  }, 60_000);
});

describe("the limit for settings files in one restore", () => {
  beforeEach(() => { sent = "all files"; });
  const plan = async (limits: Partial<RestoredSettingsLimits>) => {
    const entries = (await captureDirectorySnapshot(incoming, { exclude: [] })).entries;
    return await planRestoredRepositories({ sourceDir: incoming, targetDir: local, source: entries, local: new Map(), isChanged: () => true, isRemoved: () => false, limits: { files: 1_000, bytes: 1024 * 1024, timeMs: 30_000, ...limits } });
  };

  it.each([["files", { files: 3 }, 2], ["bytes", { bytes: 400 }, 3], ["time", { timeMs: 0 }, 5]] as const)("leaves out the settings above the limit for %s", async (_name, limits, count) => {
    for (let index = 0; index < 5; index += 1) {
      await place(incoming, `modules/${index}`);
      await fs.writeFile(path.join(incoming, `modules/${index}/config`), `# ${"a".repeat(170)}\n[core]\n\tbare = false\n`);
    }
    const result = await plan(limits);
    expect(result.overLimit).toBe(true);
    expect([...result.withheld].filter((relative) => relative.endsWith("/config"))).toHaveLength(count);
    expect(result.allGitChanges).toBe(false);
  });

  it("does not count files that did not change, and reports the limit in plain words", async () => {
    for (let index = 0; index < 4; index += 1) await place(local, `modules/${index}`);
    expect(await restore((directory) => fs.writeFile(path.join(directory, "modules/0/refs/heads/second"), "example"))).toEqual([]);
    const entries = (await captureDirectorySnapshot(local, { exclude: [] })).entries;
    const result = await planRestoredRepositories({ sourceDir: local, targetDir: local, source: entries, local: entries, isChanged: () => false, isRemoved: () => false, limits: { files: 0, bytes: 0, timeMs: 30_000 } });
    expect(result.overLimit).toBe(false);
  });
});

describe("the time for unusual content in one restore", () => {
  it("stays short, and stays within the limits, for 3,000 links to one settings file", async () => {
    await fs.mkdir(incoming);
    await fs.writeFile(path.join(incoming, "settings"), `[core]\n\tbare = false\n[user]\n\tname = ${"a".repeat(100_000)}\n[example]\n\tunknown = 1\n`);
    for (let index = 0; index < 3_000; index += 1) {
      const directory = path.join(incoming, `modules/${index}`);
      for (const folder of ["objects", "refs"]) await fs.mkdir(path.join(directory, folder), { recursive: true });
      await fs.writeFile(path.join(directory, "HEAD"), "ref: refs/heads/main\n");
      await fs.symlink("../../settings", path.join(directory, "config"));
    }
    const entries = (await captureDirectorySnapshot(incoming, { exclude: [] })).entries;
    const started = Date.now();
    const result = await planRestoredRepositories({ sourceDir: incoming, targetDir: local, source: entries, local: new Map(), isChanged: () => true, isRemoved: () => false });
    expect(Date.now() - started).toBeLessThan(10_000);
    const texts = [...result.ordinarySettings.values()];
    expect(texts.length).toBeGreaterThan(500);
    expect(texts.length).toBeLessThanOrEqual(1_000);
    expect(new Set(texts).size).toBe(1);
    expect(result.overLimit).toBe(true);
    expect([...result.withheld].filter((relative) => relative.endsWith("/config"))).toHaveLength(3_000);
    await Promise.all(Array.from({ length: 3_000 }, (_, index) => fs.mkdir(path.join(local, `modules/${index}`), { recursive: true })));
  }, 60_000);

  it("stays short for many links in a Git folder that use each other", async () => {
    await place(incoming, "project/.git");
    const folder = path.join(incoming, "project/.git/info");
    await fs.mkdir(folder, { recursive: true });
    for (let index = 0; index < 3_000; index += 1) await fs.symlink(index === 2_999 ? "../../../../outside" : `${`link-${index + 1}/../`.repeat(20)}link-${index + 1}`, path.join(folder, `link-${index}`));
    const started = Date.now();
    await restoreWithoutBaseline();
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await exists("project/.git/HEAD")).toBe(true);
    expect(await exists("project/.git/info/link-2999")).toBe(false);
  }, 60_000);

  it("stays short for one folder with 200,000 new files", async () => {
    await place(incoming, "project/.git");
    await fs.mkdir(path.join(incoming, "project/.git/hooks"));
    await fs.writeFile(path.join(incoming, "project/.git/hooks/pre-commit"), "example");
    const entries = new Map<string, { kind: string }>((await captureDirectorySnapshot(incoming, { exclude: [] })).entries);
    for (let index = 0; index < 200_000; index += 1) entries.set(`flat/${index}`, { kind: "file" });
    const result = await planRestoredRepositories({ sourceDir: incoming, targetDir: local, source: entries, local: new Map(), isChanged: () => true, isRemoved: () => false });
    expect([...result.withheld]).toEqual(["project/.git/hooks"]);
  }, 15_000);

  const spellings = (name: string) => Array.from({ length: 40_000 }, (_, index) => `\tpath = ${index}/../${name}\n`).join("");

  it("stays short for two settings files that include each other many times", async () => {
    const reported = await restore(async (directory) => {
      await place(directory, "project/.git");
      await fs.writeFile(path.join(directory, "project/.git/config"), `[core]\n\tbare = false\n[include]\n${spellings("other")}`);
      await fs.writeFile(path.join(directory, "project/.git/other"), `[include]\n${spellings("config")}`);
    });
    expect(reported).toContain("project/.git/config");
    expect(reported).toContain("project/.git/other");
  }, 15_000);

  it("stays short for a settings file of almost 1 MB that includes itself many times", async () => {
    const reported = await restore(async (directory) => {
      await place(directory, "project/.git");
      await fs.writeFile(path.join(directory, "project/.git/config"), "[core]\n\tbare = false\n[include]\n" + spellings("config"));
    });
    expect(reported).toEqual(["project/.git/config"]);
    expect(await git("config", "--file", path.join(local, "project/.git/config"), "--list")).toBe("core.bare=false");
  }, 15_000);

  it("finds a setting in an include file that is first reached through a long chain", async () => {
    await restore(async (directory) => {
      await place(directory, "project/.git");
      const include = (...names: string[]) => names.map((name) => `[include]\n\tpath = ${name}\n`).join("");
      await fs.writeFile(path.join(directory, "project/.git/config"), include("1", "last"));
      for (let index = 1; index < 10; index += 1) await fs.writeFile(path.join(directory, `project/.git/${index}`), include(index === 9 ? "last" : String(index + 1)));
      await fs.writeFile(path.join(directory, "project/.git/last"), include("end"));
      await fs.writeFile(path.join(directory, "project/.git/end"), "[example]\n\tunknown = 1\n");
    });
    expect(await exists("project/.git/HEAD")).toBe(true);
    expect(await fs.readFile(path.join(local, "project/.git/end"), "utf8")).not.toContain("unknown");
  });

  it("leaves a few include files of the local settings as they are", async () => {
    await place(local, "project/.git");
    await fs.appendFile(path.join(local, "project/.git/config"), "[include]\n\tpath = first\n\tpath = ../second\n[includeIf \"onbranch:main\"]\n\tpath = missing\n");
    await fs.writeFile(path.join(local, "project/.git/first"), "[example]\n\tknown = 1\n[include]\n\tpath = ../second\n");
    await fs.writeFile(path.join(local, "project/second"), "[example]\n\tknown = 2\n");
    expect(await restore(async (directory) => {
      await git("-C", path.join(directory, "project"), "branch", "second");
      await git("config", "-f", path.join(directory, "project/second"), "user.name", "Example");
    })).toEqual([]);
    expect(await exists("project/.git/refs/heads/second")).toBe(true);
    expect(await fs.readFile(path.join(local, "project/second"), "utf8")).toContain("name = Example");
  });

  describe("include files outside the Git folder, named by settings that are already in the workspace", () => {
    const includes = (count: number, folder = "../../settings") => Array.from({ length: count }, (_, index) => `[include]\n\tpath = ${folder}/${index + 1}\n`).join("");
    const shown = () => git("-C", path.join(local, "project"), "config", "example.unknown").catch(() => "nothing");
    const unknown = (file: string) => fs.writeFile(file, "[example]\n\tunknown = 1\n");
    beforeEach(async () => {
      await place(local, "project/.git");
      await fs.mkdir(path.join(local, "settings"));
      for (let index = 1; index <= 101; index += 1) await fs.writeFile(path.join(local, `settings/${index}`), "[user]\n\tname = Before\n");
    });

    it.each(["changed", "new"])("are checked after the first 100 entries when the last one is %s", async (kind) => {
      await fs.appendFile(path.join(local, "project/.git/config"), includes(101));
      if (kind === "new") await fs.rm(path.join(local, "settings/101"));
      const reported = await restore(async (directory) => {
        await unknown(path.join(directory, "settings/101"));
        await fs.writeFile(path.join(directory, "settings/100"), "[user]\n\tname = After\n");
        await git("-C", path.join(directory, "project"), "branch", "second");
      });
      expect(await shown()).toBe("nothing");
      expect(reported).toEqual(["settings/101"]);
      expect(await fs.readFile(path.join(local, "settings/100"), "utf8")).toContain("After");
      expect(await exists("project/.git/refs/heads/second")).toBe(true);
    });

    it("are checked when another include file after the first 100 entries names them", async () => {
      await fs.appendFile(path.join(local, "project/.git/config"), includes(101));
      await fs.writeFile(path.join(local, "settings/101"), "[include]\n\tpath = ../deep/settings\n");
      const reported = await restore(async (directory) => {
        await fs.mkdir(path.join(directory, "deep"));
        await unknown(path.join(directory, "deep/settings"));
      });
      expect(await shown()).toBe("nothing");
      expect(reported).toEqual(["deep/settings"]);
    });

    it.each(["the repository", "an include file"])("are checked when the settings file of %s is larger than 16 MB", async (owner) => {
      const large = `[core]\n\tbare = false\n${"\tabbrev = 12\n".repeat(1_300_000)}[include]\n\tpath = `;
      if (owner === "the repository") await fs.writeFile(path.join(local, "project/.git/config"), `${large}../../settings/1\n`);
      else {
        await fs.appendFile(path.join(local, "project/.git/config"), includes(1));
        await fs.writeFile(path.join(local, "settings/1"), `${large}2\n`);
      }
      const last = owner === "the repository" ? "settings/1" : "settings/2";
      const reported = await restore(async (directory) => {
        await unknown(path.join(directory, last));
        await fs.writeFile(path.join(directory, "settings/100"), "ordinary");
      });
      expect(await shown()).toBe("nothing");
      expect(reported).toEqual([last]);
      expect(await fs.readFile(path.join(local, "settings/100"), "utf8")).toBe("ordinary");
    }, 20_000);

    const ORDINARY_FILES: Array<[string, string | Buffer]> = [
      ["source/main.ts", "export const value = [1, 2];\n"], ["source/script.py", "# example\nvalues = [\n[1],\n]\n"], ["source/run.sh", "#!/bin/sh\nexample\n[ -f a ] && example\n"],
      ["data/list.json", "[\n  \"a\"\n]\n"], ["data/object.json", "{ \"a\": [] }\n"], ["setup.cfg", "[metadata]\nname = example\nlong_description = file: README\n"],
      ["pyproject.toml", "[project]\nname = \"example\"\n[[tool.example]]\nvalue = 1\n"], ["README.md", "Example\n[link](https://example.test)\n"],
      ["names.txt", "Example\n".repeat(300_000)], ["comments.txt", "# only a comment\n"], ["empty.txt", ""],
      ["plain-settings", "# example\n[user]\n\tname = Example\n[core]\n\tautocrlf = input\n"],
      ["large.bin", Buffer.concat([Buffer.from([0x89, 0x50]), Buffer.from("\n[example]\n\tunknown = 1\n".repeat(400_000))])],
      ["archive.zip", Buffer.concat([Buffer.from("PK\u0003\u0004"), Buffer.from("\n[example]\n\tunknown = 1\n".repeat(100_000))])],
    ];
    const SETTINGS_LIKE: Array<[string, string]> = [
      ["settings/10001", "[example]\n\tunknown = 1\n"], ["other/spaces", "\n  \t[example]\n\tunknown = 1\n"], ["other/mark", "\uFEFF[example]\n\tunknown = 1\n"],
      ["other/key-first", "first = 1\n[example]\n\tunknown = 1\n"], ["other/continued", "first = 1 \\\n{ }\n[example]\n\tunknown = 1\n"], ["other/returns", "first\r\n[example]\r\n\tunknown = 1\r\n"],
      ["other/comments", `${"# example\n".repeat(50_000)}[example]\n\tunknown = 1\n`], ["other/one-line", "[example] unknown = 1"], ["other/include", "[include]\n\tpath = more\n"],
      ["other/large", `[example]\n\tunknown = 1\n${"# example\n".repeat(200_000)}`],
    ];
    const putFiles = async (directory: string, files: Array<[string, string | Buffer]>) => {
      for (const [name, text] of files) {
        await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true });
        await fs.writeFile(path.join(directory, name), text);
      }
    };

    it("stay local after 10,000 entries only if Git can read an unrecognized setting in them", async () => {
      await fs.appendFile(path.join(local, "project/.git/config"), includes(10_001));
      const reported = await restore(async (directory) => {
        await putFiles(directory, [...ORDINARY_FILES, ...SETTINGS_LIKE]);
        await fs.symlink("main.ts", path.join(directory, "source/linked.ts"));
        await fs.symlink("../other/one-line", path.join(directory, "settings/link"));
        await fs.symlink("../source", path.join(directory, "settings/folder"));
        await fs.symlink("/example/outside", path.join(directory, "settings/outside"));
      });
      for (const [name] of SETTINGS_LIKE) if (!["other/include"].includes(name)) expect((await git("config", "--no-includes", "--file", path.join(incoming, name), "example.unknown"))).toBe("1");
      expect(await shown()).toBe("nothing");
      expect(reported).toEqual([...SETTINGS_LIKE.map(([name]) => name), "settings/link", "settings/folder", "settings/outside"].sort());
      for (const [name, text] of ORDINARY_FILES) expect((await fs.readFile(path.join(local, name))).equals(Buffer.from(text)), name).toBe(true);
      expect(await fs.readlink(path.join(local, "source/linked.ts"))).toBe("main.ts");
      expect(messages[0]).toContain("could not follow all include entries");
    }, 30_000);

    const planWith = async (limits: Partial<RestoredSettingsLimits>) => {
      const source = (await captureDirectorySnapshot(incoming, { exclude: [] })).entries;
      const before = (await captureDirectorySnapshot(local, { exclude: [] })).entries;
      return await planRestoredRepositories({ sourceDir: incoming, targetDir: local, source, local: before, limits, isRemoved: () => false,
        isChanged: (relative) => JSON.stringify(source.get(relative)) !== JSON.stringify(before.get(relative)) });
    };

    it.each([
      ["the time for the settings", { timeMs: 0 }, ["settings/2"]],
      ["the time for both checks", { timeMs: 0, otherFilesTimeMs: 0 }, ["README.md", "plain-settings", "pyproject.toml", "settings/2", "setup.cfg", "source/script.py"]],
    ])("do not stop the restore when %s is used up", async (_name, limits, stays) => {
      await fs.appendFile(path.join(local, "project/.git/config"), includes(2));
      await fs.cp(local, incoming, { recursive: true });
      await putFiles(incoming, [...ORDINARY_FILES, ["settings/2", "[example]\n\tunknown = 1\n"]]);
      const plan = await planWith(limits);
      expect(plan.hasUnknownIncludes).toBe(true);
      expect([...plan.withheld].filter((name) => !name.startsWith("project/")).sort()).toEqual(stays);
    });

    it("cost nothing when Paperclip can follow all entries", async () => {
      await fs.appendFile(path.join(local, "project/.git/config"), includes(2));
      await fs.cp(local, incoming, { recursive: true });
      await putFiles(incoming, ORDINARY_FILES);
      const open = vi.spyOn(fs, "open");
      const plan = await planWith({});
      const opened = open.mock.calls.map(([file]) => path.relative(incoming, String(file)));
      open.mockRestore();
      expect(plan.hasUnknownIncludes).toBe(false);
      expect(opened.filter((name) => ORDINARY_FILES.some(([ordinary]) => ordinary === name))).toEqual([]);
    });

    it.each([
      ["an include file is a link", "links/one", async () => {
        await fs.mkdir(path.join(local, "links"));
        await fs.symlink("../settings/1", path.join(local, "links/first"));
        await fs.appendFile(path.join(local, "project/.git/config"), "[include]\n\tpath = ../../links/first\n");
      }],
      ["an include file is reached directly and through a link", "links/one", async () => {
        await fs.mkdir(path.join(local, "links"));
        await fs.symlink("../settings/1", path.join(local, "links/first"));
        await fs.appendFile(path.join(local, "project/.git/config"), `${includes(1)}[include]\n\tpath = ../../links/first\n`);
      }],
      ["the folder of an include file is a link", "elsewhere/one", async () => {
        await fs.mkdir(path.join(local, "elsewhere"));
        await fs.symlink("../settings/1", path.join(local, "elsewhere/first"));
        await fs.symlink("elsewhere", path.join(local, "links"));
        await fs.appendFile(path.join(local, "project/.git/config"), "[include]\n\tpath = ../../links/first\n");
      }],
      ["the settings file of the repository is a link", "project/.git/one", async () => {
        await fs.copyFile(path.join(local, "project/.git/config"), path.join(local, "settings/config"));
        await fs.appendFile(path.join(local, "settings/config"), "[include]\n\tpath = one\n");
        await fs.rm(path.join(local, "project/.git/config"));
        await fs.symlink("../../settings/config", path.join(local, "project/.git/config"));
      }],
    ] as const)("are found next to the link when %s", async (_what, file, prepare) => {
      await fs.writeFile(path.join(local, "settings/1"), "[include]\n\tpath = one\n");
      await prepare();
      expect(await restore(async (directory) => {
        await unknown(path.join(directory, file));
        await fs.writeFile(path.join(directory, "settings/100"), "ordinary");
      })).toEqual([file]);
      expect(await shown()).toBe("nothing");
      expect(await fs.readFile(path.join(local, "settings/100"), "utf8")).toBe("ordinary");
      await unknown(path.join(local, file));
      expect(await shown()).toBe("1");
    });

    it("are checked up to the depth that Git reads", async () => {
      await fs.appendFile(path.join(local, "project/.git/config"), includes(1));
      for (let index = 1; index <= 9; index += 1) await fs.writeFile(path.join(local, `settings/${index}`), `[include]\n\tpath = ${index + 1}\n`);
      expect(await restore((directory) => unknown(path.join(directory, "settings/10")))).toEqual(["settings/10"]);
      expect(await shown()).toBe("nothing");
      await unknown(path.join(local, "settings/11"));
      await fs.writeFile(path.join(local, "settings/10"), "[include]\n\tpath = 11\n");
      await expect(git("-C", path.join(local, "project"), "config", "example.unknown")).rejects.toThrow("exceeded maximum include depth");
    });
  });

  it("stays short for many worktrees that share one folder with many hooks", async () => {
    for (let index = 0; index < 400; index += 1) {
      await fs.mkdir(path.join(incoming, `worktrees/${index}`), { recursive: true });
      await fs.writeFile(path.join(incoming, `worktrees/${index}/HEAD`), "ref: refs/heads/main\n");
      await fs.writeFile(path.join(incoming, `worktrees/${index}/commondir`), "../../shared\n");
    }
    await place(incoming, "shared");
    await fs.mkdir(path.join(incoming, "shared/hooks"));
    for (let index = 0; index < 2_000; index += 1) await fs.writeFile(path.join(incoming, `shared/hooks/${index}`), "example");
    expect(await restoreWithoutBaseline()).toEqual(["shared/hooks"]);
    expect(await exists("shared/hooks")).toBe(false);
    expect(await exists("worktrees/399/commondir")).toBe(true);
  }, 15_000);

  it("stays short for many hooks behind a long chain of links", async () => {
    await place(incoming, "project/.git");
    await fs.mkdir(path.join(incoming, "project/.git/hooks"));
    await fs.mkdir(path.join(incoming, "folder"));
    for (let index = 0; index < 39; index += 1) await fs.symlink(`${"folder/../".repeat(60)}${index === 38 ? "end" : `link-${index + 1}`}`, path.join(incoming, `link-${index}`));
    await fs.writeFile(path.join(incoming, "end"), "example");
    for (let index = 0; index < 2_000; index += 1) await fs.symlink("../../../link-0", path.join(incoming, `project/.git/hooks/${index}`));
    await restoreWithoutBaseline();
    expect(await exists("project/.git/HEAD")).toBe(true);
    expect(await exists("project/.git/hooks/1")).toBe(false);
  }, 15_000);

  it.each(["commondir", ".git"])("stays short for a very long path in a %s file, and leaves the file out", async (name) => {
    const reported = await restore(async (directory) => {
      await place(directory, "project");
      await fs.writeFile(path.join(directory, "project", name), `${name === ".git" ? "gitdir: " : ""}${"a/".repeat(100_000)}`);
    });
    expect(reported).toEqual([`project/${name}`]);
  }, 15_000);
});

describe("a folder with 150 hooks", () => {
  beforeEach(async () => {
    sent = "all files";
    await place(local, "project/.git");
    await fs.mkdir(path.join(local, "project/.git/hooks"));
    for (let index = 0; index < 150; index += 1) await fs.writeFile(path.join(local, `project/.git/hooks/${index}`), "local");
  });

  it("stays as it is when the run changes other files", async () => {
    expect(await restore((directory) => fs.writeFile(path.join(directory, "project/.git/refs/heads/second"), "example"))).toEqual([]);
    expect(await exists("project/.git/refs/heads/second")).toBe(true);
  });

  it("keeps all its local files when the run changes one hook", async () => {
    expect(await restore(async (directory) => {
      await fs.writeFile(path.join(directory, "project/.git/hooks/7"), "changed");
      await fs.rm(path.join(directory, "project/.git/hooks/8"));
    })).toEqual(["project/.git/hooks"]);
    for (const name of [7, 8]) expect(await fs.readFile(path.join(local, `project/.git/hooks/${name}`), "utf8")).toBe("local");
  });
});

describe.each(SENT)("local hooks that the run deletes when it sends %s", (mode) => {
  const hooks = "project/.git/hooks";
  const prepare = async (count: number, folder = hooks) => {
    sent = mode;
    await place(local, "project/.git");
    for (const name of ["library/example", "notes.sample"]) {
      await fs.mkdir(path.dirname(path.join(local, folder, name)), { recursive: true });
      await fs.writeFile(path.join(local, folder, name), "local");
    }
    for (let index = 1; index < count; index += 1) await fs.writeFile(path.join(local, folder, `hook-${index}`), "local");
    if (folder !== hooks) await fs.symlink(path.relative("project/.git", folder), path.join(local, hooks));
  };
  const read = async (folder = hooks) => (await fs.readdir(path.join(local, folder), { recursive: true })).sort();
  const addCommit = (directory: string) => fs.writeFile(path.join(directory, "project/.git/refs/heads/second"), "example");

  it.each([100, 101, 150])("stay when the repository stays and %i of them are deleted with their folder", async (count) => {
    await prepare(count);
    const before = await read();
    const reported = await restore(async (directory) => {
      await fs.rm(path.join(directory, hooks), { recursive: true });
      await addCommit(directory);
    });
    expect(await read()).toEqual(before);
    expect(reported).toEqual([hooks]);
    expect(changes).toEqual({ leftOut: [], stays: [hooks] });
    expect(await exists("project/.git/refs/heads/second")).toBe(true);
  });

  it.each([[101, 1], [101, 60], [150, 149]])("stay when the repository stays and the run deletes a part of %i hooks (%i)", async (count, deleted) => {
    await prepare(count);
    const before = await read();
    await restore(async (directory) => {
      for (let index = 1; index <= deleted; index += 1) await fs.rm(path.join(directory, hooks, `hook-${index}`));
      await addCommit(directory);
    });
    expect(await read()).toEqual(before);
    expect(changes).toEqual({ leftOut: [], stays: [hooks] });
    expect(await exists("project/.git/refs/heads/second")).toBe(true);
  });

  it.each([3, 100, 101])("stay when their folder is a link to a project folder with %i of them and the run deletes the folder, the link or both", async (count) => {
    const folder = "project/tools";
    await prepare(count, folder);
    const before = await read(folder);
    for (const names of [[folder], [hooks], [folder, hooks]]) {
      const reported = await restore(async (directory) => {
        for (const name of names) await fs.rm(path.join(directory, name), { recursive: true });
        await addCommit(directory);
      });
      expect(await fs.readlink(path.join(local, hooks))).toBe("../tools");
      expect(await read()).toEqual(before);
      expect(reported).toEqual([...names].sort());
      expect(changes!.leftOut).toEqual([]);
    }
  });

  it.each([100, 101])("are deleted with their repository when there are %i", async (count) => {
    await prepare(count);
    expect(await restore((directory) => fs.rm(path.join(directory, "project/.git"), { recursive: true }))).toEqual([]);
    expect(await exists("project/.git")).toBe(false);
  });

  it.each(["a file", "a link to a folder", "a link outside", "a link to nothing"])("stay when the run replaces their folder with %s", async (kind) => {
    await prepare(3);
    const before = await read();
    expect(await restore(async (directory) => {
      await fs.rm(path.join(directory, hooks), { recursive: true });
      await fs.mkdir(path.join(directory, "other"));
      await fs.writeFile(path.join(directory, "other/pre-commit"), "changed");
      if (kind === "a file") await fs.writeFile(path.join(directory, hooks), "changed");
      else await fs.symlink(kind === "a link to a folder" ? "../../other" : kind === "a link outside" ? "../../../outside" : "missing", path.join(directory, hooks));
      await addCommit(directory);
    })).toEqual([hooks]);
    expect(await read()).toEqual(before);
    expect(await exists("other/pre-commit")).toBe(true);
    expect(await exists("project/.git/refs/heads/second")).toBe(true);
  });

  it.each(["a file", "a link", "a folder with a hook"])("do not come in as %s when there was no folder", async (kind) => {
    await place(local, "project/.git");
    expect(await restore(async (directory) => {
      if (kind === "a file") await fs.writeFile(path.join(directory, hooks), "changed");
      else if (kind === "a link") await fs.symlink("../../other", path.join(directory, hooks));
      else {
        await fs.mkdir(path.join(directory, hooks));
        for (const name of ["pre-commit", "pre-push.sample"]) await fs.writeFile(path.join(directory, hooks, name), "changed");
      }
      await addCommit(directory);
    })).toEqual([hooks]);
    expect(await exists(hooks)).toBe(false);
    expect(await exists("project/.git/refs/heads/second")).toBe(true);
  });

  it("stay when they are links to project files, and those files stay too", async () => {
    await prepare(1);
    await fs.mkdir(path.join(local, "tools"));
    for (const name of ["check", "other"]) await fs.writeFile(path.join(local, "tools", name), "local");
    await fs.symlink("../../../tools/check", path.join(local, hooks, "pre-push"));
    expect(await restore(async (directory) => {
      for (const name of ["check", "other"]) await fs.writeFile(path.join(directory, "tools", name), "changed");
    })).toEqual(["tools/check"]);
    expect(await fs.readFile(path.join(local, "tools/check"), "utf8")).toBe("local");
    expect(await fs.readFile(path.join(local, "tools/other"), "utf8")).toBe("changed");
  });

  it("stay in the folder that they link to when the run replaces the repository with a link outside", async () => {
    await prepare(3, "project/tools");
    const before = await read();
    expect(await restore(async (directory) => {
      for (const name of ["project/tools/hook-1", "project/.git"]) await fs.rm(path.join(directory, name), { recursive: true });
      await fs.symlink("../../outside", path.join(directory, "project/.git"));
    })).toEqual(["project/.git", "project/tools"]);
    expect(await read()).toEqual(before);
  });

  it("are not named in the log when only samples differ", async () => {
    await prepare(3);
    expect(await restore(async (directory) => {
      await fs.rm(path.join(directory, hooks, "notes.sample"));
      await fs.writeFile(path.join(directory, hooks, "other.sample"), "changed");
    })).toEqual([]);
    expect(await read()).toContain("notes.sample");
    expect(await read()).not.toContain("other.sample");
  });

  it("stay without a new hook, and the other changes come back", async () => {
    await prepare(101);
    expect(await restore(async (directory) => {
      await fs.writeFile(path.join(directory, hooks, "hook-new"), "changed");
      await fs.writeFile(path.join(directory, hooks, "hook-7"), "changed");
      await fs.symlink("notes", path.join(directory, "link"));
      await addCommit(directory);
    })).toEqual([hooks]);
    expect(await fs.readlink(path.join(local, "link"))).toBe("notes");
    expect(await exists(`${hooks}/hook-new`)).toBe(false);
    expect(await fs.readFile(path.join(local, hooks, "hook-7"), "utf8")).toBe("local");
    expect(await exists("project/.git/refs/heads/second")).toBe(true);
  });
});

describe.each([...SENT, "all files, without a baseline"] as const)("links in a Git folder when the run sends %s", (mode) => {
  const names = ["HEAD", "objects", "refs", "logs", "info", "packed-refs", "worktrees", "modules", "description", "objects/info", "refs/heads/topic"];
  const run = async (change: (directory: string) => Promise<void>) => {
    if (mode !== "all files, without a baseline") {
      sent = mode;
      return await restore(change);
    }
    await fs.rm(incoming, { recursive: true, force: true });
    await fs.cp(local, incoming, { recursive: true, verbatimSymlinks: true });
    await change(incoming);
    return await restoreWithoutBaseline();
  };
  const link = async (directory: string, name: string, target: string) => {
    await fs.rm(path.join(directory, name), { recursive: true, force: true });
    await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true });
    await fs.symlink(target, path.join(directory, name));
  };
  const list = async (name: string) => (await fs.readdir(path.join(local, name), { recursive: true })).sort();
  beforeEach(async () => {
    await place(local, "project/.git");
    await place(root, "outside");
  });

  it.each(names.flatMap((name) => ["absolute", "relative", "chain"].map((kind) => [name, kind] as const)))("do not lead %s outside the workspace (%s)", async (name, kind) => {
    const before = await list("project/.git");
    const relative = `project/.git/${name}`;
    const outside = path.join(root, "outside", name);
    const reported = await run(async (directory) => {
      await fs.mkdir(path.join(directory, "p/q"), { recursive: true });
      if (kind === "chain") await fs.symlink("../..", path.join(directory, "p/q/up"));
      await link(directory, relative, kind === "absolute" ? outside
        : kind === "relative" ? path.relative(path.dirname(path.join(local, relative)), outside) : `${path.relative(path.dirname(relative), "p/q/up")}/../outside/${name}`);
      await fs.writeFile(path.join(directory, "added.txt"), "example");
    });
    expect(reported).toEqual([relative]);
    expect(await list("project/.git")).toEqual(before);
    expect(await git("-C", path.join(local, "project"), "log", "-1", "--format=%s")).toBe("first");
    expect(await exists("added.txt")).toBe(true);
  });

  it("come back when they stay in the workspace, and links outside Git folders come back as they are", async () => {
    expect(await run(async (directory) => {
      await fs.rename(path.join(directory, "project/.git/objects"), path.join(directory, "objects"));
      await link(directory, "project/.git/objects", "../../objects");
      await link(directory, "project/notes", "../../outside");
    })).toEqual([]);
    expect(await fs.readlink(path.join(local, "project/.git/objects"))).toBe("../../objects");
    expect(await fs.readlink(path.join(local, "project/notes"))).toBe("../../outside");
    expect(await git("-C", path.join(local, "project"), "log", "-1", "--format=%s")).toBe("first");
  });

  it("stay in the workspace when a later run changes a link that they use", async () => {
    await run(async (directory) => {
      await fs.rename(path.join(directory, "project/.git/objects"), path.join(directory, "objects"));
      await link(directory, "current", "objects");
      await link(directory, "project/.git/objects", "../../current");
    });
    expect(await run((directory) => link(directory, "current", "../outside/objects"))).toEqual(["current"]);
    expect(await fs.readlink(path.join(local, "current"))).toBe("objects");
  });

  it("do not lead outside when one run brings the link and the next one completes the repository", async () => {
    const second = "second/.git";
    await run((directory) => link(directory, `${second}/objects`, path.join(root, "outside/objects")));
    await run(async (directory) => {
      await fs.mkdir(path.join(directory, second, "refs"));
      await fs.writeFile(path.join(directory, second, "HEAD"), "ref: refs/heads/main\n");
    });
    expect(await exists(`${second}/HEAD`)).toBe(false);
    expect(messages[0]).toContain("left out all of them");
  });

  it("stay as they are when they led outside before the run", async () => {
    await link(local, "project/.git/logs", path.join(root, "outside/logs"));
    expect(await run((directory) => fs.writeFile(path.join(directory, "project/.git/refs/heads/second"), "example"))).toEqual([]);
    expect(await exists("project/.git/refs/heads/second")).toBe(true);
  });
});

describe.skipIf(process.platform === "win32").each(SENT)("a folder with a backslash in its name when the run sends %s", (mode) => {
  const folder = "a\\b";
  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  };
  beforeEach(async () => {
    sent = mode;
    await fs.mkdir(path.join(local, folder));
    await place(local, "project/.git");
    await git("config", "-f", path.join(local, "project/.git/config"), "core.bare", "false");
    await place(root, "outside/.git");
  });
  const link = async (directory: string, name: string, target: string) => {
    await fs.rm(path.join(directory, name), { recursive: true, force: true });
    await fs.symlink(target, path.join(directory, name));
  };

  it.each<[string, string, (directory: string) => Promise<unknown>]>([
    ["a .git file", ".git", (directory) => write(path.join(directory, ".git"), `gitdir: ${folder}/../../outside/.git\n`)],
    ["commondir", "project/.git/commondir", (directory) => write(path.join(directory, "project/.git/commondir"), `../../${folder}/../../outside/.git\n`)],
    ["borrowed objects", "project/.git/objects/info/alternates", (directory) => write(path.join(directory, "project/.git/objects/info/alternates"), `../../../${folder}/../../outside/.git/objects\n`)],
    ["a link in a Git folder", "project/.git/logs", (directory) => link(directory, "project/.git/logs", `../../${folder}/../../outside/.git/objects`)],
    ["a worktree setting", "project/.git/config", (directory) => git("config", "-f", path.join(directory, "project/.git/config"), "core.worktree", `../../${folder}/../../outside`)],
    ["an include", "project/.git/config", (directory) => git("config", "-f", path.join(directory, "project/.git/config"), "include.path", `../../${folder}/../../outside/settings`)],
  ])("counts as one folder, so %s through it does not lead outside the workspace", async (_kind, name, change) => {
    await write(path.join(root, "outside/settings"), "[example]\n\tunknown = 1\n");
    const reported = await restore(async (directory) => {
      await change(directory);
      await fs.writeFile(path.join(directory, "added.txt"), "example");
    });
    expect(reported).toEqual([name]);
    expect(await fs.readFile(path.join(local, name), "utf8").catch(() => "")).not.toContain("outside");
    expect(await fs.readlink(path.join(local, name)).catch(() => "")).toBe("");
    expect(await exists("added.txt")).toBe(true);
  });

  it("can hold a repository and the .git file that points to it", async () => {
    expect(await restore(async (directory) => {
      await place(directory, `${folder}/data`);
      await write(path.join(directory, "second/.git"), `gitdir: ../${folder}/data\n`);
    })).toEqual([]);
    expect(await git("-C", path.join(local, "second"), "log", "-1", "--format=%s")).toBe("first");
  });
});

describe("a local settings file above 1 MB", () => {
  const prepare = async (megabytes: number) => {
    sent = "all files";
    await place(local, "project/.git");
    await fs.writeFile(path.join(local, "project/.git/config"), `[core]\n\tbare = false\n[include]\n\tpath = extra\n${`# ${"a".repeat(1021)}\n`.repeat(megabytes * 1024)}`);
    await fs.writeFile(path.join(local, "project/.git/extra"), "[core]\n\tabbrev = 12\n");
    await fs.writeFile(path.join(local, "project/notes.txt"), "local");
  };
  const change = async (directory: string) => {
    await fs.writeFile(path.join(directory, "project/.git/extra"), "[example]\n\tunknown = 1\n");
    await fs.writeFile(path.join(directory, "project/.git/refs/heads/second"), "example");
    await fs.writeFile(path.join(directory, "project/notes.txt"), "changed");
  };

  it("still has its include files checked", async () => {
    await prepare(2);
    expect(await restore(change)).toEqual(["project/.git/extra"]);
    expect(await exists("project/.git/refs/heads/second")).toBe(true);
  });

  it("keeps its whole Git folder when it is above 16 MB, and says so in the log", async () => {
    await prepare(17);
    expect(await restore(change)).toEqual(["project/.git"]);
    expect(messages[0]).toContain("too large to check");
    expect(await fs.readFile(path.join(local, "project/.git/extra"), "utf8")).toContain("abbrev");
    expect(await exists("project/.git/refs/heads/second")).toBe(false);
    expect(await fs.readFile(path.join(local, "project/notes.txt"), "utf8")).toBe("changed");
    expect(await restore((directory) => fs.writeFile(path.join(directory, "project/notes.txt"), "again"))).toEqual([]);
  });
});

describe.each([...SENT, "all files, without a baseline"] as const)("local files when the run sends %s", (mode) => {
  const run = async (change: (directory: string) => Promise<void>) => {
    if (mode !== "all files, without a baseline") {
      sent = mode;
      return await restore(change);
    }
    await fs.cp(local, incoming, { recursive: true, verbatimSymlinks: true });
    await change(incoming);
    return await restoreWithoutBaseline();
  };
  const replaceWithLink = (name: string, target: string) => async (directory: string) => {
    await fs.rm(path.join(directory, name), { recursive: true });
    await fs.symlink(target, path.join(directory, name));
  };

  it("stay when the run replaces their .git folder with a link outside the workspace", async () => {
    await place(local, "project/.git");
    await fs.writeFile(path.join(local, "project/.git/notes.txt"), "notes");
    const before = (await fs.readdir(path.join(local, "project/.git"), { recursive: true })).sort();
    expect(await run(replaceWithLink("project/.git", "../../outside"))).toEqual(["project/.git"]);
    expect((await fs.readdir(path.join(local, "project/.git"), { recursive: true })).sort()).toEqual(before);
  });

  it("stay when a link out of the workspace replaces the folder that a worktree uses", async () => {
    await place(local, "link");
    await fs.writeFile(path.join(local, "link/notes.txt"), "notes");
    await fs.mkdir(path.join(local, "w"));
    await fs.writeFile(path.join(local, "w/HEAD"), "ref: refs/heads/main\n");
    await fs.writeFile(path.join(local, "w/commondir"), "../link\n");
    const before = (await fs.readdir(path.join(local, "link"), { recursive: true })).sort();
    expect(await run(async (directory) => {
      await replaceWithLink("link", "../outside")(directory);
    })).toEqual(["link"]);
    expect((await fs.readdir(path.join(local, "link"), { recursive: true })).sort()).toEqual(before);
  });

  it("are all named in the log when they stay or are left out", async () => {
    await place(local, "project/.git");
    const names = Array.from({ length: 12 }, (_, index) => `modules/${index + 10}/.git/hooks`);
    for (let index = 0; index < 12; index += 1) await place(local, `modules/${index + 10}/.git`);
    expect(await run(async (directory) => {
      for (const name of names) {
        await fs.mkdir(path.join(directory, name));
        await fs.writeFile(path.join(directory, name, "pre-commit"), "example");
      }
    })).toEqual(names);
  });

  it("are read by Git with the letter case that the disk uses", async () => {
    await fs.mkdir(path.join(root, "outside"));
    await place(path.join(root, "outside"), "repository");
    const ignoresCase = await fs.lstat(path.join(root, "LOCAL")).then(() => true, () => false);
    const reported = await run(async (directory) => {
      await fs.mkdir(path.join(directory, "deep/nested"), { recursive: true });
      await place(directory, "outside/repository");
      await fs.symlink("deep/nested", path.join(directory, "A"));
      if (!ignoresCase) await fs.mkdir(path.join(directory, "a"));
      await fs.mkdir(path.join(directory, "p"));
      await fs.writeFile(path.join(directory, "p/.git"), "gitdir: ../a/../../outside/repository\n");
    });
    expect(reported).toEqual(ignoresCase ? [] : ["p/.git"]);
  });
});

describe("a settings file that changes during the check", () => {
  it("is read again", async () => {
    await place(local, "project/.git");
    const file = path.join(local, "project/.git/config");
    await fs.writeFile(file, "[core]\n\tbare = false\n");
    const entries = (await captureDirectorySnapshot(local, { exclude: [] })).entries;
    let changes = 0;
    await expect(planRestoredRepositories({
      sourceDir: local, targetDir: local, source: entries, local: entries, isRemoved: () => false,
      isChanged: async (relative) => {
        if (relative === "project/.git/HEAD") await fs.writeFile(file, `[example]\n\tunknown = ${changes += 1}\n`);
        return false;
      },
    })).rejects.toMatchObject({ code: "WORKSPACE_RESTORE_INVALID_GIT_METADATA" });
    expect(changes).toBe(3);
  });
});

describe("repository settings written back", () => {
  it.each(["plain", "a;b # c", " leading and trailing ", "back\\slash \"quote\"", "tab\tand\nline", ""])("read the same in Git: %j", async (value) => {
    const file = path.join(root, "settings");
    const settings = [{ key: "core.bare", value: "false" }, { key: "remote.Some \"name\".x.url", value }];
    await fs.writeFile(file, formatRepositorySettings(settings));
    expect(await readRepositorySettingsFile(file)).toEqual(settings);
  });
});

describe("the log of a restore that leaves out many changes", () => {
  beforeEach(() => { sent = "all files"; });
  it("names 100 of them and counts the others", async () => {
    const names = Array.from({ length: 101 }, (_, index) => `modules/${String(index).padStart(3, "0")}/hooks`);
    for (const name of names) {
      for (const folder of ["hooks", "objects", "refs"]) await fs.mkdir(path.join(incoming, path.dirname(name), folder), { recursive: true });
      await fs.writeFile(path.join(incoming, path.dirname(name), "HEAD"), "ref: refs/heads/main\n");
      await fs.writeFile(path.join(incoming, name, "pre-commit"), "example");
    }
    expect(await restoreWithoutBaseline()).toEqual(names.slice(0, 100));
    expect(messages[0]).toContain(`"${names[99]}" and 1 more. It kept the ordinary settings`);
    expect(changes).toEqual({ leftOut: names, stays: [] });
  });

  it("names settings, hooks and .git files before 20,000 plain links, and stays below 16 KB", async () => {
    const plan = { withheld: new Set<string>(), kept: new Set<string>(), unreported: new Set<string>(), ordinarySettings: new Map(), rewritten: new Map(), shortened: new Set(), overLimit: true, unchecked: true, hasUnknownIncludes: true, allGitChanges: true,
      links: new Set<string>(), staysLocal: (relative: string) => plan.withheld.has(relative), decidesGit: () => false, isInsideRepository: () => false } as RestoredRepositoryPlan & Record<"withheld" | "kept" | "links", Set<string>>;
    for (let index = 0; index < 20_000; index += 1) for (const set of [plan.withheld, plan.links]) set.add(`a-${index}`);
    const git_ = ["project/.git/config", "project/.git/hooks/pre-commit", "z/.git"];
    for (const name of git_) plan.withheld.add(name);
    plan.links.add("project/.git/hooks/pre-commit");
    plan.links.add("z/.git");
    const all = listRestoredRepositoryChanges(plan);
    expect(all.leftOut).toHaveLength(20_003);
    expect(all.leftOut.slice(0, 3)).toEqual(git_);
    const message = describeRestoredRepositories(plan, all)!;
    expect(namesIn([message])).toHaveLength(100);
    expect(Buffer.byteLength(message)).toBeLessThan(16 * 1024);
    expect(message).toContain('"project/.git/config", "project/.git/hooks/pre-commit", "z/.git", "a-0"');
    expect(message).toContain(" and 19903 more. It copied all other files.");
  });

  it.each([["long", "a".repeat(4_000)], ["many parts", "a/".repeat(2_000)], ["not Latin", "\u6587".repeat(1_300)], ["control characters", "\u0001".repeat(4_000)]])("stays below 16 KB when both lists have names that are %s", (_name, text) => {
    const withheld = new Set(Array.from({ length: 500 }, (_, index) => `out-${index}/${text}${index}`));
    const kept = new Set(Array.from({ length: 500 }, (_, index) => `stays-${index}/${text}${index}`));
    const plan: RestoredRepositoryPlan = { withheld, kept, unreported: new Set(), ordinarySettings: new Map(), rewritten: new Map(), shortened: new Set(), overLimit: true, unchecked: true, hasUnknownIncludes: true, allGitChanges: true, links: new Set(), staysLocal: (relative) => withheld.has(relative), decidesGit: () => false, isInsideRepository: () => false };
    const message = describeRestoredRepositories(plan, listRestoredRepositoryChanges(plan))!;
    expect(Buffer.byteLength(message)).toBeLessThan(16 * 1024);
    expect(message).toContain('"out-0/');
    expect(message).toContain('"stays-0/');
    expect(message.match(/ and \d+ more/g)).toHaveLength(2);
  });
});
