import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isOutsideFolderError, readFileWithinFolder, removeWithinFolder, resolveWithinFolder, withParentFolder, writeFileWithinFolder,
} from "./folder-files.js";

describe("folder files", () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeEach(async () => {
    base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "folder-files-")));
    root = path.join(base, "root");
    outside = path.join(base, "outside");
    for (const folder of [root, outside]) {
      await fs.mkdir(path.join(folder, "a/b"), { recursive: true });
      await fs.writeFile(path.join(folder, "a/b/file"), path.basename(folder));
    }
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(base, { recursive: true, force: true });
  });

  const refused = (action: Promise<unknown>) => expect(action).rejects.toSatisfy(isOutsideFolderError);

  it("reads, writes and removes ordinary files and creates folders", async () => {
    expect((await readFileWithinFolder(root, "a/b/file")).bytes.toString()).toBe("root");
    await writeFileWithinFolder(root, "new/deep/file", Buffer.from("long text"), 0o755);
    await writeFileWithinFolder(root, "new/deep/file", Buffer.from("text"), 0o644);
    const written = await readFileWithinFolder(root, "new/deep/file");
    expect([written.bytes.toString(), written.mode & 0o777]).toEqual(["text", 0o644]);
    await removeWithinFolder(root, "new", { recursive: true });
    await expect(fs.lstat(path.join(root, "new"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["../outside/a/b/file", "a/../../outside/a/b/file", "/etc/hosts", "a\0b"])("refuses the path %j", async (relative) => {
    await refused(readFileWithinFolder(root, relative, "inside"));
    await refused(writeFileWithinFolder(root, relative, Buffer.from("x"), 0o644));
    await refused(removeWithinFolder(root, relative));
  });

  it("follows a link inside the folder only when asked, and never one that leads outside", async () => {
    await fs.symlink("a", path.join(root, "inside"));
    await fs.symlink("b", path.join(root, "a/chain"));
    await fs.symlink(outside, path.join(root, "outside"));
    expect((await readFileWithinFolder(root, "inside/chain/file", "inside")).bytes.toString()).toBe("root");
    await expect(readFileWithinFolder(root, "inside/chain/file")).rejects.toMatchObject({ leadsOutside: false });
    for (const links of ["inside", "none"] as const) {
      await expect(readFileWithinFolder(root, "outside/a/b/file", links)).rejects.toMatchObject({ leadsOutside: true });
    }
    for (const folder of ["inside/b", "outside/a/b"]) {
      await refused(writeFileWithinFolder(root, `${folder}/file`, Buffer.from("changed"), 0o644));
      await refused(removeWithinFolder(root, `${folder}/file`));
    }
    await fs.symlink(path.join(outside, "missing"), path.join(root, "a/new"));
    await refused(writeFileWithinFolder(root, "a/new", Buffer.from("changed"), 0o644));
    await refused(removeWithinFolder(root, "a/new"));
    expect(await fs.readdir(outside)).toEqual(["a"]);
    expect(await fs.readFile(path.join(outside, "a/b/file"), "utf8")).toBe("outside");
    expect(await fs.readFile(path.join(root, "a/b/file"), "utf8")).toBe("root");
  });

  it("refuses a file when its folder becomes a link between the check and the opening", async () => {
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
      if (file === path.join(root, "a/b/file")) {
        await fs.rename(path.join(root, "a"), path.join(root, "old"));
        await fs.symlink(path.join(outside, "a"), path.join(root, "a"));
      }
      return open(file, flags, mode);
    });
    await refused(readFileWithinFolder(root, "a/b/file"));
  });

  it.skipIf(process.platform !== "linux")("changes the checked folder when its path becomes a link during the change", async () => {
    await withParentFolder(root, "a/b/file", {}, async (target) => {
      await fs.rename(path.join(root, "a"), path.join(root, "old"));
      await fs.symlink(path.join(outside, "a"), path.join(root, "a"));
      await fs.rm(target);
    });
    expect(await fs.readFile(path.join(outside, "a/b/file"), "utf8")).toBe("outside");
    expect(await fs.readdir(path.join(root, "old/b"))).toEqual([]);
  });

  it("accepts a root that is a link, and does not wait for a named pipe", async () => {
    await fs.symlink(root, path.join(base, "alias"));
    expect(await resolveWithinFolder(path.join(base, "alias"), "a/b/file")).toBe(path.join(root, "a/b/file"));
    execFileSync("mkfifo", [path.join(root, "pipe")]);
    await expect(readFileWithinFolder(root, "pipe")).rejects.toMatchObject({ code: "EINVAL" });
  });
});
