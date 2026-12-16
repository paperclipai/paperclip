import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFolderWithinFolder, createLinkWithinFolder, findWithinFolder, isOutsideFolderError, listWithinFolder, readFileWithinFolder,
  readLinkWithinFolder, removeWithinFolder, writeFileWithinFolder,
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
    expect(await findWithinFolder(root, "inside/chain", "inside")).toEqual({ relative: "a/b", kind: "folder" });
    expect(await listWithinFolder(root, "a")).toEqual(expect.arrayContaining([{ name: "b", kind: "folder" }, { name: "chain", kind: "link" }]));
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

  const snapshot = async (folder: string): Promise<string[]> => {
    const entries = await fs.readdir(folder, { recursive: true, withFileTypes: true });
    return Promise.all(entries.map(async (entry) => {
      const target = path.join(entry.parentPath, entry.name);
      const stat = await fs.lstat(target, { bigint: true });
      return `${target} ${stat.ino} ${stat.mode} ${stat.mtimeNs} ${entry.isFile() ? await fs.readFile(target, "utf8") : ""}`;
    })).then((lines) => lines.sort());
  };
  const STEPS = ["realpath", "lstat", "open", "readdir", "mkdir", "unlink", "rmdir", "readlink", "symlink"] as const;

  const operations: Array<[string, "any" | "linux", () => Promise<unknown>]> = [
    ["find", "any", () => findWithinFolder(root, "a/b/file")],
    ["read", "any", () => readFileWithinFolder(root, "a/b/file").then(({ bytes }) => bytes.toString())],
    ["read through a link inside", "any", () => readFileWithinFolder(root, "inside/b/file", "inside").then(({ bytes }) => bytes.toString())],
    ["list", "any", () => listWithinFolder(root, "a/b")],
    ["list through a link inside", "any", () => listWithinFolder(root, "inside/b", "inside")],
    ["read a link", "linux", () => readLinkWithinFolder(root, "a/b/link")],
    ["write", "linux", () => writeFileWithinFolder(root, "a/b/file", Buffer.from("changed"), 0o600)],
    ["write a new file", "linux", () => writeFileWithinFolder(root, "a/b/c/new", Buffer.from("changed"), 0o600)],
    ["create a folder", "linux", () => createFolderWithinFolder(root, "a/b/c/d")],
    ["create a link", "linux", () => createLinkWithinFolder(root, "a/b/new-link", "file")],
    ["remove a file", "linux", () => removeWithinFolder(root, "a/b/file")],
    ["remove a folder", "linux", () => removeWithinFolder(root, "a", { recursive: true })],
  ];

  it.each(operations.filter(([, platform]) => platform === "any" || process.platform === "linux").flatMap(([name, , run]) =>
    ["a", "a/b"].map((swapped) => [name, swapped, run] as const)))(
    "does not %s outside when %s becomes a link at any step", async (_name, swapped, run) => {
      let total = 0;
      for (let step = 0; ; step += 1) {
        await fs.rm(root, { recursive: true, force: true });
        await fs.mkdir(path.join(root, "a/b"), { recursive: true });
        await fs.writeFile(path.join(root, "a/b/file"), "root");
        await fs.symlink("file", path.join(root, "a/b/link"));
        await fs.symlink("a", path.join(root, "inside"));
        await fs.rm(path.join(outside, "a/b/link"), { force: true });
        await fs.symlink("OUTSIDE", path.join(outside, "a/b/link"));
        await fs.writeFile(path.join(outside, "a/b/OUTSIDE"), "outside");
        const before = await snapshot(outside);
        const [rename, symlink] = [fs.rename.bind(fs), fs.symlink.bind(fs)];
        let count = 0;
        for (const method of STEPS) {
          const original = (fs[method] as (...args: unknown[]) => Promise<unknown>).bind(fs);
          vi.spyOn(fs, method).mockImplementation((async (...args: unknown[]) => {
            if (count++ === step) {
              await rename(path.join(root, swapped), path.join(root, "old")).catch(() => {});
              await symlink(path.join(outside, swapped), path.join(root, swapped)).catch(() => {});
            }
            return original(...args);
          }) as never);
        }
        const result = await run().catch((error: Error) => error.message);
        vi.restoreAllMocks();
        expect(await snapshot(outside), `step ${step}`).toEqual(before);
        expect(JSON.stringify(result) ?? "", `step ${step}`).not.toMatch(/OUTSIDE|"outside"/);
        if (count <= step) break;
        total += 1;
      }
      expect(total).toBeGreaterThan(3);
    });

  it("accepts a root that is a link, and does not wait for a named pipe", async () => {
    await fs.symlink(root, path.join(base, "alias"));
    expect(await findWithinFolder(path.join(base, "alias"), "a/b/file")).toEqual({ relative: "a/b/file", kind: "file" });
    execFileSync("mkfifo", [path.join(root, "pipe")]);
    await expect(readFileWithinFolder(root, "pipe")).rejects.toMatchObject({ code: "EINVAL" });
  });
});
