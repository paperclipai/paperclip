import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { inspectFileManifest, relocateFileManifestVerification } from "./file-manifest-cache.js";

it("retains verification across a rename and checks changed files, modes and counts", async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), "paperclip-file-manifest-"));
  const from = path.join(root, "staging");
  const to = path.join(root, "published");
  const file = path.join(to, "SKILL.md");
  const files = [{ path: "SKILL.md", size: 4, sha256: createHash("sha256").update("skil").digest("hex"), executable: false, mode: 0o444 }];
  const open = vi.spyOn(fs, "open");
  try {
    await fs.mkdir(from);
    await fs.writeFile(path.join(from, "SKILL.md"), "skil");
    expect(await inspectFileManifest(from, files)).toBe("verified");
    await fs.rename(from, to);
    relocateFileManifestVerification(from, to, files);
    open.mockClear();
    expect(await inspectFileManifest(to, files)).toBe("verified");
    expect(open).not.toHaveBeenCalled();

    const { atime, mtime } = await fs.stat(file);
    await fs.writeFile(file, "edit");
    await fs.utimes(file, atime, mtime);
    expect(await inspectFileManifest(to, files)).toBe("changed");
    expect(open).toHaveBeenCalledWith(file, expect.any(Number));

    await fs.chmod(file, 0o755);
    open.mockClear();
    expect(await inspectFileManifest(to, files)).toBe("changed");
    expect(open).not.toHaveBeenCalled();
    await fs.unlink(file);
    expect(await inspectFileManifest(to, files)).toBe("missing");
    await fs.symlink(from, file);
    expect(await inspectFileManifest(to, files)).toBe("changed");
  } finally {
    open.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
