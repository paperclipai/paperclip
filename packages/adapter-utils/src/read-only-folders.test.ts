import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeUnwrittenFiles } from "./read-only-folders.js";
import { captureDirectorySnapshot, mergeDirectoryWithBaseline, type DirectorySnapshot } from "./workspace-restore-merge.js";

const isRestricted = process.platform !== "win32" && process.getuid?.() !== 0;

describe.skipIf(!isRestricted)("a restore into read-only folders", () => {
  let root: string;
  let local: string;
  let incoming: string;
  let baseline: DirectorySnapshot;
  let notices: string[];
  const put = async (directory: string, relative: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(directory, relative)), { recursive: true });
    await fs.writeFile(path.join(directory, relative), text);
  };
  const read = (relative: string) => fs.readFile(path.join(local, relative), "utf8").catch((error: NodeJS.ErrnoException) => error.code);
  const modeOf = async (file: string) => ((await fs.stat(file)).mode & 0o7777).toString(8);
  const lock = (relative: string, mode = 0o555) => fs.chmod(path.join(local, relative), mode);
  const restore = (options: { conflictPolicy?: "reject" } = {}) => mergeDirectoryWithBaseline({
    baseline, sourceDir: incoming, targetDir: local, checkRepositories: true, onFilesNotWritten: (message) => { notices.push(message); }, ...options,
  });
  const refuse = (work: "rename" | "rm" | "symlink" | "mkdir" | "access" | "open", names: string[], code = "EPERM") => {
    const original = fs[work] as (file: unknown, ...rest: unknown[]) => Promise<void>;
    vi.spyOn(fs, work).mockImplementation((async (file: unknown, ...rest: unknown[]) => {
      if (names.some((name) => String(work === "rename" || work === "symlink" ? rest[0] : file).endsWith(name))) throw Object.assign(new Error(code), { code });
      return await original(file, ...rest);
    }) as never);
  };
  const journals = async () => (await fs.readdir(root, { recursive: true })).filter((name) => name.includes(".folders"));

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "read-only-folders-")));
    vi.stubEnv("PAPERCLIP_HOME", path.join(root, "home"));
    [local, incoming] = ["local", "incoming"].map((name) => path.join(root, name)) as [string, string];
    notices = [];
    for (const name of ["a/locked/one", "a/locked/two", "a/locked/deep/three", "a/open", "z"]) await put(local, name, "before");
    await fs.cp(local, incoming, { recursive: true });
    await put(incoming, "z", "after");
    baseline = await captureDirectorySnapshot(local, { exclude: [] });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const name of ["local/a/locked/deep", "local/a/locked", "local/a", "local", "outside"]) await fs.chmod(path.join(root, name), 0o755).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each([0o555, 0o500, 0o2555])("changes, adds and deletes files, and the permissions stay %o", async (mode) => {
    await put(incoming, "a/locked/one", "after");
    await put(incoming, "a/locked/new", "after");
    await put(incoming, "a/locked/folder/new", "after");
    await fs.rm(path.join(incoming, "a/locked/two"));
    await lock("a/locked", mode);
    const before = await modeOf(path.join(local, "a/locked"));
    await restore();
    expect(await Promise.all(["a/locked/one", "a/locked/new", "a/locked/folder/new", "a/locked/two", "z"].map(read))).toEqual(["after", "after", "after", "ENOENT", "after"]);
    expect(await modeOf(path.join(local, "a/locked"))).toBe(before);
    expect(notices).toEqual([]);
    expect(await journals()).toEqual([]);
  });

  it.each(["", "a", "a/locked", "a/locked/deep"])("works when %j and all folders below it are read-only", async (top) => {
    await put(incoming, "a/locked/deep/three", "after");
    await put(incoming, "a/locked/one", "after");
    const folders = ["a/locked/deep", "a/locked", "a", ""].filter((folder) => folder.startsWith(top));
    for (const folder of folders) await lock(folder);
    await restore();
    expect(await Promise.all(["a/locked/deep/three", "a/locked/one", "z"].map(read))).toEqual(["after", "after", "after"]);
    for (const folder of folders) expect(await modeOf(path.join(local, folder))).toBe("555");
  });

  it.each(["is deleted", "becomes a file", "becomes a link"])("works when a read-only folder %s", async (kind) => {
    await fs.rm(path.join(incoming, "a/locked"), { recursive: true });
    if (kind === "becomes a file") await put(incoming, "a/locked", "after");
    if (kind === "becomes a link") await fs.symlink("open", path.join(incoming, "a/locked"));
    for (const folder of ["a/locked/deep", "a/locked", "a"]) await lock(folder);
    await restore();
    expect(await read("a/locked")).toBe(kind === "is deleted" ? "ENOENT" : kind === "becomes a file" ? "after" : "before");
    expect(await modeOf(path.join(local, "a"))).toBe("555");
    expect(await read("z")).toBe("after");
  });

  it("does not open a folder that has no changes", async () => {
    await put(incoming, "a/locked/deep/three", "after");
    await lock("a/locked");
    const open = vi.spyOn(fs, "open");
    await restore();
    expect(open.mock.calls.map(([file]) => String(file)).filter((file) => file.includes(".folders"))).toEqual([]);
    expect(await read("a/locked/deep/three")).toBe("after");
  });

  it("notes the permissions once for many files in one folder", async () => {
    for (let index = 0; index < 200; index += 1) await put(incoming, `a/locked/many-${index}`, "after");
    await lock("a/locked");
    const open = vi.spyOn(fs, "open");
    await restore();
    expect(open.mock.calls.map(([file]) => String(file)).filter((file) => file.includes(".folders"))).toHaveLength(1);
    expect(await read("a/locked/many-199")).toBe("after");
  });

  it("never changes the permissions of a folder behind a link, names the file and restores the others", async () => {
    await put(incoming, "a/locked/one", "after");
    await put(root, "outside/one", "outside");
    await fs.chmod(path.join(root, "outside"), 0o555);
    await fs.rm(path.join(local, "a/locked"), { recursive: true });
    await fs.symlink("../../outside", path.join(local, "a/locked"));
    const chmod = vi.spyOn(fs, "chmod");
    await restore();
    expect(chmod.mock.calls.filter(([file]) => String(file).includes("outside"))).toEqual([]);
    expect(await modeOf(path.join(root, "outside"))).toBe("555");
    expect(await fs.readFile(path.join(root, "outside/one"), "utf8")).toBe("outside");
    expect(await read("z")).toBe("after");
    expect(notices).toEqual([expect.stringContaining('"a/locked/one"')]);
  });

  it.each([undefined, "reject"] as const)("keeps the other files when one cannot be written at all, but not in a strict restore (%s)", async (conflictPolicy) => {
    for (const name of ["a/locked/one", "a/locked/two"]) await put(incoming, name, "after");
    await lock("a/locked");
    refuse("rename", ["a/locked/one"]);
    const result = restore({ conflictPolicy });
    if (conflictPolicy) await expect(result).rejects.toMatchObject({ code: "EPERM" });
    else {
      await result;
      expect(await Promise.all(["a/locked/one", "a/locked/two", "z"].map(read))).toEqual(["before", "after", "after"]);
      expect(notices).toEqual([expect.stringContaining('"a/locked/one". The local versions stay.')]);
    }
    expect(await modeOf(path.join(local, "a/locked"))).toBe("555");
    expect((await fs.readdir(path.join(local, "a/locked"))).filter((name) => name.startsWith(".paperclip-merge-"))).toEqual([]);
  });

  describe("and a Git file that cannot be written", () => {
    const head = "ref: refs/heads/main\n";
    const setUp = async (localFiles: Record<string, string>, incomingFiles: Record<string, string>) => {
      for (const [name, text] of Object.entries(localFiles)) for (const directory of [local, incoming]) await put(directory, name, text);
      baseline = await captureDirectorySnapshot(local, { exclude: [] });
      for (const [name, text] of Object.entries(incomingFiles)) await put(incoming, name, text);
    };
    const plain = "[core]\n\tbare = false\n";
    const marked = "[core]\n\tfsmonitor = marker\n";

    it.each([
      ["HEAD is new", ["objects/info/packs", "refs/heads/main"], ["HEAD"]],
      ["refs is new", ["HEAD", "objects/info/packs"], ["refs/heads/main"]],
      ["all of them are new", [], ["HEAD", "objects/info/packs", "refs/heads/main"]],
    ])("stops before the folder becomes a repository with its old settings, when %s", async (_name, present, added) => {
      const files = (names: string[]) => Object.fromEntries(names.map((name) => [`.git/${name}`, name === "HEAD" ? head : ""]));
      await setUp({ ".git/config": marked, ...files(present) }, { ".git/config": plain, ...files(added) });
      refuse("rename", [".git/config"]);
      await expect(restore()).rejects.toMatchObject({ code: "EPERM" });
      expect(await read(".git/config")).toBe(marked);
      expect(await Promise.all(added.map((name) => read(`.git/${name}`)))).toEqual(added.map(() => "ENOENT"));
      expect(notices).toEqual([]);
    });

    it("stops when old settings cannot be deleted", async () => {
      await setUp({ ".git/config": marked }, { ".git/HEAD": head, ".git/objects/info/packs": "", ".git/refs/heads/main": "" });
      await fs.rm(path.join(incoming, ".git/config"));
      refuse("rm", [".git/config"]);
      await expect(restore()).rejects.toMatchObject({ code: "EPERM" });
      expect(await read(".git/HEAD")).toBe("ENOENT");
    });

    it("stops when a file that the settings include cannot be written", async () => {
      await setUp({ "extra/settings": marked, ".git/config": "[include]\n\tpath = ../extra/settings\n", ".git/HEAD": head, ".git/objects/info/packs": "", ".git/refs/heads/main": "" },
        { "extra/settings": plain });
      refuse("rename", ["extra/settings"]);
      await expect(restore()).rejects.toMatchObject({ code: "EPERM" });
      expect(await read("extra/settings")).toBe(marked);
    });

    it("stops when a deletion that fails would leave a complete repository with its old settings", async () => {
      await setUp({ "x/config": marked, "x/objects/info/packs": "", "x/refs/heads/main": "" }, { "x/HEAD": head });
      await fs.rm(path.join(incoming, "x/refs"), { recursive: true });
      refuse("rm", ["x/refs/heads/main"]);
      await expect(restore()).rejects.toMatchObject({ code: "EPERM" });
      expect(await read("x/HEAD")).toBe("ENOENT");
    });

    it("stops when a deletion that fails would complete the shared folder of a new repository", async () => {
      await setUp({ "x/commondir": "../shared\n", "shared/config": marked, "shared/objects/info/packs": "", "shared/refs/heads/main": "" }, { "x/HEAD": head });
      await fs.rm(path.join(incoming, "shared/refs"), { recursive: true });
      refuse("rm", ["shared/refs/heads/main"]);
      await expect(restore()).rejects.toMatchObject({ code: "EPERM" });
      expect(await read("x/HEAD")).toBe("ENOENT");
    });

    it("stops when an object in a folder that the repository borrows from cannot be written", async () => {
      await setUp({ ".git/config": plain, ".git/HEAD": head, ".git/objects/info/alternates": "../../store\n", ".git/refs/heads/main": "", "store/pack/one": "" },
        { "store/pack/two": "new" });
      refuse("rename", ["store/pack/two"]);
      await expect(restore()).rejects.toMatchObject({ code: "EPERM" });
      expect(notices).toEqual([]);
    });

    it.each([
      ["a new repository", {}, { "x/HEAD": head, "x/objects/info/packs": "", "x/refs/heads/main": "", "x/config": plain }, "x/HEAD"],
      ["a new shared folder", { "x/HEAD": head, "x/config": plain }, { "x/commondir": "../shared\n" }, "x/commondir"],
      ["a new pointer to a repository", { "made/one": "" }, { "made/.git": "gitdir: ../elsewhere\n" }, "made/.git"],
    ])("does not complete %s when any file was skipped", async (_name, before, after, last) => {
      await setUp(before as Record<string, string>, { ...after as Record<string, string>, "a/open": "after" });
      refuse("rename", ["a/open"]);
      await expect(restore()).rejects.toMatchObject({ code: "EPERM" });
      expect(await Promise.all([last, "z"].map(read))).toEqual(["ENOENT", "after"]);
    });

    it("still changes the branch of a complete repository when an ordinary file was skipped", async () => {
      await setUp({ ".git/config": plain, ".git/HEAD": head, ".git/objects/info/packs": "", ".git/refs/heads/main": "" },
        { ".git/HEAD": "ref: refs/heads/other\n", ".git/refs/heads/other": "", "a/open": "after" });
      refuse("rename", ["a/open"]);
      await restore();
      expect(await Promise.all([".git/HEAD", "a/open", "z"].map(read))).toEqual(["ref: refs/heads/other\n", "before", "after"]);
    });

    it.each(["docs/HEAD", "docs/commondir"])("adds %s as an ordinary file when another file was skipped", async (name) => {
      await setUp({ "docs/one": "before" }, { [name]: "Some text", "a/open": "after" });
      refuse("rename", ["a/open"]);
      await restore();
      expect(await Promise.all([name, "a/open", "z"].map(read))).toEqual(["Some text", "before", "after"]);
      expect(notices).toEqual([expect.stringContaining('"a/open"')]);
    });

    it("does not complete a repository when a link that sorts after its HEAD cannot be made", async () => {
      await setUp({ "zz/one": "" }, { "x/HEAD": head, "x/objects/info/packs": "", "x/refs/heads/main": "", "x/config": plain });
      await fs.symlink("one", path.join(incoming, "zz/link"));
      const { symlink } = fs;
      vi.spyOn(fs, "symlink").mockImplementation(async (target, file) => {
        if (path.dirname(String(file)) === path.join(local, "zz")) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        await symlink(target, file);
      });
      await expect(restore()).rejects.toMatchObject({ code: "EPERM" });
      expect(await Promise.all(["x/HEAD", "x/config", "zz/link"].map(read))).toEqual(["ENOENT", plain, "ENOENT"]);
    });

    it.each([
      ["has excluded files", true], ["has excluded files", false], ["cannot be emptied", true], ["cannot be emptied", false],
    ] as const)("checks the settings in a folder that stays because it %s before it completes a repository that uses them (ordinary: %s)", async (reason, isOrdinary) => {
      const settings = isOrdinary ? plain : "[core]\n\trepositoryformatversion = 0\n\tfsmonitor = marker\n";
      for (const [name, text] of Object.entries({ "settings/config": settings, "x/objects/info/packs": "", "x/refs/heads/main": "" })) {
        for (const directory of [local, incoming]) await put(directory, name, text);
      }
      for (const directory of [local, incoming]) await fs.symlink("../settings/config", path.join(directory, "x/config"));
      if (reason === "has excluded files") await put(local, "settings/node_modules/pkg/index.js", "installed");
      else refuse("access", ["settings"]);
      baseline = await captureDirectorySnapshot(local, { exclude: ["*/node_modules"] });
      await fs.rm(path.join(incoming, "settings"), { recursive: true });
      await put(incoming, "settings", "a file");
      await put(incoming, "x/HEAD", head);
      await put(incoming, "later.txt", "later");
      await restore();
      expect(await Promise.all(["settings/config", "later.txt", "x/HEAD"].map(read))).toEqual([settings, "later", isOrdinary ? head : "ENOENT"]);
      expect(notices.join("")).toContain("settings");
    });

    it.each(["has excluded files", "cannot be emptied"])("restores a new repository next to a folder that stays because it %s", async (reason) => {
      await setUp({ "other/one": "before" }, { "x/config": plain, "x/objects/info/packs": "", "x/refs/heads/main": "", "x/HEAD": head });
      if (reason === "has excluded files") await put(local, "other/node_modules/one", "installed");
      else refuse("access", ["other"]);
      baseline = { ...baseline, exclude: ["*/node_modules"] };
      await fs.rm(path.join(incoming, "other"), { recursive: true });
      await put(incoming, "other", "a file");
      await restore();
      expect(await Promise.all(["other/one", "x/HEAD", "x/config"].map(read))).toEqual(["before", head, plain]);
      expect(notices.join("")).toContain('"other"');
    });

    it("stops before the first change when a folder inside a repository has to be replaced and cannot be emptied", async () => {
      await setUp({ "x/HEAD": head, "x/config": plain, "x/objects/info/packs": "", "x/refs/heads/main": "", "gone.txt": "before" }, {});
      refuse("access", ["x/objects"]);
      await fs.rm(path.join(incoming, "x/objects"), { recursive: true });
      await put(incoming, "x/objects", "a file");
      await fs.rm(path.join(incoming, "gone.txt"));
      await expect(restore()).rejects.toMatchObject({ code: "EPERM" });
      expect(await Promise.all(["gone.txt", "x/HEAD"].map(read))).toEqual(["before", head]);
    });

    it("treats a new HEAD that cannot be read as a file of a repository", async () => {
      await setUp({ "docs/one": "before" }, { "docs/HEAD": "Some text", "a/open": "after" });
      refuse("rename", ["a/open"]);
      refuse("open", ["incoming/docs/HEAD"], "EACCES");
      await expect(restore()).rejects.toMatchObject({ code: "EPERM" });
      expect(await Promise.all(["docs/HEAD", "z"].map(read))).toEqual(["ENOENT", "after"]);
    });

    it("keeps the other files when the folder has an ordinary file named HEAD", async () => {
      await setUp({ "docs/HEAD": "Some text", "docs/one": "before" }, { "docs/one": "after" });
      refuse("rename", ["docs/one"]);
      await restore();
      expect(await Promise.all(["docs/one", "z"].map(read))).toEqual(["before", "after"]);
    });

    it.each(["config/app.json", "src/hooks/use.ts", "objects/one", "config"])("keeps the other files when %s is an ordinary file", async (name) => {
      await setUp({ [name]: "before", ".git/config": plain, ".git/HEAD": head, ".git/objects/info/packs": "", ".git/refs/heads/main": "" },
        { [name]: "after", ".git/refs/heads/main": "after" });
      refuse("rename", [name]);
      await restore();
      expect(await Promise.all([name, ".git/refs/heads/main", "z"].map(read))).toEqual(["before", "after", "after"]);
      expect(notices).toEqual([expect.stringContaining(JSON.stringify(name))]);
    });

    it("keeps the other files when the one that cannot be written is an ordinary file next to the repository", async () => {
      await setUp({ ".git/config": plain, ".git/HEAD": head, ".git/objects/info/packs": "", ".git/refs/heads/main": "" },
        { ".git/refs/heads/main": "after", "a/open": "after" });
      refuse("rename", ["a/open"]);
      await restore();
      expect(await Promise.all([".git/refs/heads/main", "a/open", "z"].map(read))).toEqual(["after", "before", "after"]);
      expect(notices).toEqual([expect.stringContaining('"a/open"')]);
    });
  });

  it("fails when a file cannot be written and the caller does not ask for the names", async () => {
    await put(incoming, "a/open", "after");
    refuse("rename", ["a/open"]);
    await expect(mergeDirectoryWithBaseline({ baseline, sourceDir: incoming, targetDir: local, checkRepositories: false })).rejects.toMatchObject({ code: "EPERM" });
  });

  it("restores the other files when the permissions of a folder cannot be changed", async () => {
    await put(incoming, "a/locked/one", "after");
    await put(incoming, "a/open", "after");
    await lock("a/locked");
    const handle = await fs.open(local);
    const prototype = Object.getPrototypeOf(handle) as { chmod: (mode: number) => Promise<void> };
    await handle.close();
    vi.spyOn(prototype, "chmod").mockRejectedValue(Object.assign(new Error("EPERM"), { code: "EPERM" }));
    const { chmod } = fs;
    vi.spyOn(fs, "chmod").mockImplementation(async (file, mode) => {
      if (String(file).includes("locked") || String(file).startsWith("/proc")) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      await chmod(file, mode);
    });
    await restore();
    expect(await Promise.all(["a/locked/one", "a/open", "z"].map(read))).toEqual(["before", "after", "after"]);
    expect(notices).toEqual([expect.stringContaining('"a/locked/one"')]);
    expect(await journals()).toEqual([]);
  });

  it("puts the permissions back in a later restore when that failed at first", async () => {
    await put(incoming, "a/locked/one", "after");
    await put(incoming, "a/locked/deep/three", "after");
    await lock("a/locked");
    await lock("a/locked/deep");
    const handle = await fs.open(local);
    const prototype = Object.getPrototypeOf(handle) as { chmod: (mode: number) => Promise<void> };
    await handle.close();
    const original = prototype.chmod;
    const refused = vi.spyOn(prototype, "chmod").mockImplementation(async function (this: unknown, mode) {
      if (mode === 0o555) throw Object.assign(new Error("EROFS"), { code: "EROFS" });
      await original.call(this, mode);
    });
    const { chmod } = fs;
    const refusedByName = vi.spyOn(fs, "chmod").mockImplementation(async (file, mode) => {
      if (mode === 0o555) throw Object.assign(new Error("EROFS"), { code: "EROFS" });
      await chmod(file, mode);
    });
    await restore();
    expect(await Promise.all(["a/locked/one", "a/locked/deep/three", "z"].map(read))).toEqual(["after", "after", "after"]);
    expect(await journals()).toHaveLength(1);
    refused.mockRestore();
    refusedByName.mockRestore();
    await restore();
    expect(await Promise.all(["a/locked", "a/locked/deep"].map((name) => modeOf(path.join(local, name))))).toEqual(["555", "555"]);
    expect(await journals()).toEqual([]);
  });

  it.each(["file", "link"])("deletes nothing of a folder that has to become a %s when a folder in it cannot be emptied", async (kind) => {
    await put(local, "a/locked/mine", "mine");
    await put(local, "a/locked/zz/mine", "mine");
    await fs.rm(path.join(incoming, "a/locked"), { recursive: true });
    if (kind === "file") await put(incoming, "a/locked", "after");
    else await fs.symlink("open", path.join(incoming, "a/locked"));
    refuse("access", ["a/locked/zz"]);
    await restore();
    expect(await Promise.all(["a/locked/mine", "a/locked/zz/mine", "z"].map(read))).toEqual(["mine", "mine", "after"]);
    expect(notices).toEqual([expect.stringContaining('"a/locked"')]);
  });

  it.each(["file", "link"])("keeps the saved files of a folder that has to become a %s when a local folder in it cannot be emptied", async (kind) => {
    await put(local, "a/locked/mine/one", "mine");
    await fs.rm(path.join(incoming, "a/locked"), { recursive: true });
    if (kind === "file") await put(incoming, "a/locked", "after");
    else await fs.symlink("open", path.join(incoming, "a/locked"));
    refuse("access", ["a/locked/mine"]);
    await restore();
    expect(await Promise.all(["a/locked/one", "a/locked/deep/three", "a/locked/mine/one", "z"].map(read))).toEqual(["before", "before", "mine", "after"]);
    expect(notices).toEqual([expect.stringContaining('"a/locked"')]);
  });

  it("keeps the saved files of a folder that is not replaced because it has excluded files", async () => {
    await put(local, "a/locked/node_modules/keep", "mine");
    baseline = await captureDirectorySnapshot(local, { exclude: ["*/node_modules"] });
    await fs.rm(path.join(incoming, "a/locked"), { recursive: true });
    await put(incoming, "a/locked", "after");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await restore();
    expect(await Promise.all(["a/locked/one", "a/locked/deep/three", "a/locked/node_modules/keep", "z"].map(read))).toEqual(["before", "before", "mine", "after"]);
    expect(notices).toEqual([expect.stringMatching(/did not replace.*"a\/locked"/)]);
  });

  it("names a local folder that is not replaced by a new file because it has excluded files", async () => {
    await put(local, "new/node_modules/keep", "mine");
    baseline = await captureDirectorySnapshot(local, { exclude: ["*/node_modules", "new"] });
    baseline.exclude.pop();
    await put(incoming, "new", "after");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await restore();
    expect(await Promise.all(["new/node_modules/keep", "z"].map(read))).toEqual(["mine", "after"]);
    expect(notices).toEqual([expect.stringMatching(/did not replace.*"new"/)]);
  });

  it("deletes the saved files of a deleted folder and keeps its excluded files", async () => {
    await put(local, "a/locked/node_modules/keep", "mine");
    baseline = await captureDirectorySnapshot(local, { exclude: ["*/node_modules"] });
    await fs.rm(path.join(incoming, "a/locked"), { recursive: true });
    await restore();
    expect(await Promise.all(["a/locked/one", "a/locked/two", "a/locked/deep/three", "a/locked/node_modules/keep", "z"].map(read))).toEqual(["ENOENT", "ENOENT", "ENOENT", "mine", "after"]);
    expect(notices).toEqual([]);
  });

  it("replaces a folder completely or leaves it as it was, in 150 random trees", async () => {
    const outcomes = { replaced: 0, kept: 0 };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let seed = 1; seed <= 150; seed += 1) {
      let state = seed * 2654435761 % 2 ** 32;
      const pick = (count: number) => (state = (state * 1664525 + 1013904223) % 2 ** 32, Math.floor(state / 65536) % count);
      const folders = ["p", "p/a", "p/a/b", "p/a/c", "p/d", "q", "q/a"];
      const describeFolder = async (directory: string): Promise<string[]> => {
        const found = await fs.readdir(directory, { recursive: true, withFileTypes: true });
        return (await Promise.all(found.map(async (entry) => {
          const file = path.join(entry.parentPath, entry.name);
          return `${path.relative(directory, file)} ${entry.isFile() ? await fs.readFile(file, "utf8") : "folder"}`;
        }))).sort();
      };
      for (const directory of [local, incoming]) {
        await fs.rm(directory, { recursive: true, force: true });
        await fs.mkdir(directory);
      }
      for (const folder of folders) for (let index = 0; index <= pick(3); index += 1) await put(local, `${folder}/f${index}`, "before");
      await fs.cp(local, incoming, { recursive: true });
      baseline = await captureDirectorySnapshot(local, { exclude: ["*/node_modules"] });
      for (const folder of folders) {
        if (pick(3) === 0) await put(local, `${folder}/mine`, "mine");
        if (pick(8) === 0) await put(local, `${folder}/node_modules/keep`, "mine");
      }
      const replaced = [folders[pick(5)]!, folders[5 + pick(2)]!];
      for (const name of replaced) {
        await fs.rm(path.join(incoming, name), { recursive: true });
        if (pick(2) === 0) await put(incoming, name, "after");
        else await fs.symlink("nowhere", path.join(incoming, name));
      }
      const stuck = folders.filter(() => pick(5) === 0);
      if (pick(2) === 0) {
        stuck.push("q/a/local");
        await put(local, "q/a/local/mine", "mine");
      }
      const before = await Promise.all(replaced.map((name) => describeFolder(path.join(local, name))));
      const { access } = fs;
      const refused = vi.spyOn(fs, "access").mockImplementation(async (file, mode) => {
        if (stuck.some((folder) => String(file) === path.join(local, folder))) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        await access(file, mode);
      });
      await restore();
      refused.mockRestore();
      for (const [index, name] of replaced.entries()) {
        const isKept = (await fs.lstat(path.join(local, name))).isDirectory();
        if (isKept) expect(await describeFolder(path.join(local, name)), `seed ${seed}, ${name}`).toEqual(before[index]);
        outcomes[isKept ? "kept" : "replaced"] += 1;
      }
    }
    expect(outcomes.kept).toBeGreaterThan(50);
    expect(outcomes.replaced).toBeGreaterThan(50);
  }, 60_000);

  it.each(["link", "folder"])("keeps a local file when the %s that replaces it cannot be made", async (kind) => {
    await fs.rm(path.join(incoming, "a/open"));
    if (kind === "link") await fs.symlink("locked/one", path.join(incoming, "a/open"));
    else await put(incoming, "a/open/new", "after");
    const names: string[] = [];
    const { symlink, mkdir } = fs;
    vi.spyOn(fs, "symlink").mockImplementation(async (target, file) => {
      names.push(String(file));
      if (path.dirname(String(file)) === path.join(local, "a")) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      await symlink(target, file);
    });
    vi.spyOn(fs, "mkdir").mockImplementation((async (file: string, options: object) => {
      if (String(file).endsWith("local/a/open")) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      return await mkdir(file, options);
    }) as never);
    await restore();
    expect(await Promise.all(["a/open", "z"].map(read))).toEqual(["before", "after"]);
    expect(notices).toEqual([expect.stringContaining('"a/open"')]);
    expect((await fs.readdir(path.join(local, "a"))).sort()).toEqual(["locked", "open"]);
  });

  it("restores into an empty read-only workspace", async () => {
    await fs.rm(local, { recursive: true });
    await fs.rm(incoming, { recursive: true });
    for (const directory of [local, incoming]) await fs.mkdir(directory);
    baseline = await captureDirectorySnapshot(local, { exclude: [] });
    await put(incoming, "new", "after");
    await lock("");
    await restore();
    expect(await read("new")).toBe("after");
    expect(await modeOf(local)).toBe("555");
  });

  it("fails when a folder that has to become a file cannot be deleted completely", async () => {
    await put(local, "a/locked/untracked", "mine");
    await fs.rm(path.join(incoming, "a/locked"), { recursive: true });
    await put(incoming, "a/locked", "after");
    refuse("rm", ["a/locked"]);
    await expect(restore()).rejects.toMatchObject({ code: "EPERM" });
    expect(notices).toEqual([]);
  });

  it("puts the permissions back when the restore stops with another error", async () => {
    await put(incoming, "a/locked/one", "after");
    await lock("a/locked");
    refuse("rename", ["a/locked/one"], "ENOSPC");
    await expect(restore()).rejects.toMatchObject({ code: "ENOSPC" });
    expect(await modeOf(path.join(local, "a/locked"))).toBe("555");
    expect(await journals()).toEqual([]);
  });

  it.each(["the same changes", "no changes"])("puts the permissions back after a crash, in the next restore with %s", async (next) => {
    await put(incoming, "a/locked/one", "after");
    await lock("a/locked");
    const script = path.join(root, "crash.mts");
    await fs.writeFile(script, `
      import { promises as fs } from "node:fs";
      const { captureDirectorySnapshot, mergeDirectoryWithBaseline } = await import(${JSON.stringify(fileURLToPath(new URL("./workspace-restore-merge.ts", import.meta.url)))});
      const baseline = await captureDirectorySnapshot(${JSON.stringify(local)}, { exclude: [] });
      const rename = fs.rename;
      fs.rename = async (from, to) => { if (String(to).endsWith("a/locked/one")) process.kill(process.pid, "SIGKILL"); await rename(from, to); };
      await mergeDirectoryWithBaseline({ baseline, sourceDir: ${JSON.stringify(incoming)}, targetDir: ${JSON.stringify(local)}, checkRepositories: true });
    `);
    const signal = await new Promise((resolve) => {
      spawn(process.execPath, ["--import", import.meta.resolve("tsx"), script], { stdio: "inherit" }).on("exit", (_code, reason) => resolve(reason));
    });
    expect(signal).toBe("SIGKILL");
    expect(await modeOf(path.join(local, "a/locked"))).toBe("755");
    expect(await journals()).toHaveLength(1);
    if (next === "no changes") {
      await fs.rm(incoming, { recursive: true });
      await fs.cp(local, incoming, { recursive: true });
      baseline = await captureDirectorySnapshot(local, { exclude: [] });
    }
    await restore();
    expect(await modeOf(path.join(local, "a/locked"))).toBe("555");
    expect(await read("a/locked/one")).toBe(next === "no changes" ? "before" : "after");
    expect(await journals()).toEqual([]);
  }, 30_000);
});

describe("the message about files that cannot be written", () => {
  it("names 100 files, counts the others and stays short", () => {
    const message = describeUnwrittenFiles(Array.from({ length: 5_000 }, (_, index) => `${index}`))!;
    expect(message).toContain('"99" and 4900 more. The local versions stay.');
    const long = describeUnwrittenFiles(Array.from({ length: 5_000 }, (_, index) => `${index}/${"文".repeat(2_000)}`))!;
    expect(Buffer.byteLength(long)).toBeLessThan(8 * 1024);
    expect(describeUnwrittenFiles([])).toBeNull();
  });
});
