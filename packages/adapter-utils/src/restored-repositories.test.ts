import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatRepositorySettings, readRepositorySettingsFile } from "./repository-settings.js";
import { applyRepositoryPlanToStaging, planRestoredRepositories } from "./restored-repositories.js";
import { captureDirectorySnapshot, mergeDirectoryWithBaseline } from "./workspace-restore-merge.js";

const git = async (...args: string[]) => (await promisify(execFile)("git", args, {
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull },
})).stdout.trim();

let root: string;
let local: string;
let incoming: string;
let seed: string;
let messages: string[] = [];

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
  messages = [];
  await mergeDirectoryWithBaseline({ baseline, sourceDir: incoming, targetDir: local, onRepositoryFilesLeftOut: (message) => { messages.push(message); } });
  return [...(messages[0] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]!).sort();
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
    expect(reported).toEqual(["HEAD"]);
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
    expect(reported).toEqual(["project/.git/HEAD", "project/.git/hooks/post-checkout"]);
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
    expect(await restore(remove("project/.git/config", "project/.git/hooks", "notes.txt"))).toEqual(["project/.git/config", "project/.git/hooks/pre-commit"]);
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
    const plan = await applyRepositoryPlanToStaging({ stagingDir: incoming, localDir: local, isPreserved: () => false });
    expect([...plan.kept].sort()).toEqual(stays ? ["project/.git/config", "project/.git/hooks/pre-commit"] : []);
    expect(await fs.lstat(path.join(incoming, "project/.git/hooks/pre-commit")).then(() => true, () => false)).toBe(stays);
  });
});

describe("the limit for settings files in one restore", () => {
  const plan = async (limits: { files: number; timeMs: number }) => {
    const entries = (await captureDirectorySnapshot(incoming, { exclude: [] })).entries;
    return await planRestoredRepositories({ sourceDir: incoming, targetDir: local, source: entries, isChanged: () => true, isRemoved: () => false, limits });
  };

  it.each([["files", { files: 3, timeMs: 30_000 }, 2], ["time", { files: 1_000, timeMs: 0 }, 5]] as const)("leaves out the settings and the HEAD file above the limit for %s", async (_name, limits, count) => {
    for (let index = 0; index < 5; index += 1) await place(incoming, `modules/${index}`);
    const result = await plan(limits);
    expect(result.overLimit).toBe(true);
    expect([...result.withheld].filter((relative) => relative.endsWith("/config"))).toHaveLength(count);
    expect([...result.withheld].filter((relative) => relative.endsWith("/HEAD"))).toHaveLength(count);
  });

  it("does not count files that did not change, and reports the limit in plain words", async () => {
    for (let index = 0; index < 4; index += 1) await place(local, `modules/${index}`);
    expect(await restore((directory) => fs.writeFile(path.join(directory, "modules/0/refs/heads/second"), "example"))).toEqual([]);
    const entries = (await captureDirectorySnapshot(local, { exclude: [] })).entries;
    const result = await planRestoredRepositories({ sourceDir: local, targetDir: local, source: entries, isChanged: () => false, isRemoved: () => false, limits: { files: 0, timeMs: 30_000 } });
    expect(result.overLimit).toBe(false);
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
