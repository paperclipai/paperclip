import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatRepositorySettings, readRepositorySettingsFile } from "./repository-settings.js";
import { planRestoredRepositories, type RestoredSettingsLimits } from "./restored-repositories.js";
import { captureDirectorySnapshot, mergeDirectoryWithBaseline, type DirectorySnapshot } from "./workspace-restore-merge.js";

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

async function restore(change: (directory: string) => Promise<void>, meanwhile?: (directory: string) => Promise<void>) {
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
  await mergeDirectoryWithBaseline({ baseline, sourceDir, targetDir: local, ...source ? { snapshots: { source } } : {}, checkRepositories: true, onRepositoryFilesLeftOut: (message) => { messages.push(message); } });
  return namesIn(messages);
}
const namesIn = (texts: string[]) => texts.flatMap((text) => [...text.matchAll(/"([^"]+)"/g)].map((match) => match[1]!)).sort();
async function restoreWithoutBaseline() {
  messages = [];
  await mergeDirectoryWithBaseline({ baseline: await captureDirectorySnapshot(local), sourceDir: incoming, targetDir: local, checkRepositories: true, onRepositoryFilesLeftOut: (message) => { messages.push(message); } });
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
    expect(messages[0]).toContain("left out all of them");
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
    expect(await restoreWithoutBaseline()).toEqual(stays ? ["project/.git/config", "project/.git/hooks/pre-commit"] : []);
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
    expect(await restoreWithoutBaseline()).toEqual([`project/.git/${name}`]);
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
  it("stays short for one folder with 200,000 new files", async () => {
    await place(incoming, "project/.git");
    await fs.mkdir(path.join(incoming, "project/.git/hooks"));
    await fs.writeFile(path.join(incoming, "project/.git/hooks/pre-commit"), "example");
    const entries = new Map<string, { kind: string }>((await captureDirectorySnapshot(incoming, { exclude: [] })).entries);
    for (let index = 0; index < 200_000; index += 1) entries.set(`flat/${index}`, { kind: "file" });
    const result = await planRestoredRepositories({ sourceDir: incoming, targetDir: local, source: entries, local: new Map(), isChanged: () => true, isRemoved: () => false });
    expect([...result.withheld]).toEqual(["project/.git/hooks/pre-commit"]);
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

describe("a folder with more than 100 hooks", () => {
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
    })).toContain("project/.git/hooks/7");
    for (const name of [7, 8]) expect(await fs.readFile(path.join(local, `project/.git/hooks/${name}`), "utf8")).toBe("local");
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
    const names = Array.from({ length: 12 }, (_, index) => `project/.git/hooks/${index + 10}`);
    expect(await run(async (directory) => {
      await fs.mkdir(path.join(directory, "project/.git/hooks"));
      for (const name of names) await fs.writeFile(path.join(directory, name), "example");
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
  it.each(["config", "hooks/pre-commit"])("is read again (%s)", async (name) => {
    await place(local, "project/.git");
    const file = path.join(local, "project/.git", name);
    await fs.mkdir(path.dirname(file), { recursive: true });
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
