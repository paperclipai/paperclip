import { constants } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  symlink,
  writeFile,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { stageNativeRunnerAttachmentBytes } from "./native-runner-file-handoff.js";

const control = vi.hoisted(() => ({ redirectedPath: null as string | null }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: (...args: Parameters<typeof actual.open>) => {
      if (
        control.redirectedPath &&
        String(args[0]).includes("/.paperclip-inbound/")
      ) {
        return actual.open(control.redirectedPath, constants.O_RDWR);
      }
      return actual.open(...args);
    },
  };
});

describe("confined native attachment staging", () => {
  it("stages an inspectable empty file and cleans it idempotently", async () => {
    const workspaceRoot = await mkdtemp(
      path.join(tmpdir(), "native-empty-stage-"),
    );
    const stage = await stageNativeRunnerAttachmentBytes({
      workspaceRoot,
      body: Buffer.alloc(0),
    });
    expect(
      await readFile(path.join(workspaceRoot, stage.workspaceRelativePath)),
    ).toEqual(Buffer.alloc(0));
    await stage.cleanup();
    await stage.cleanup();
  });

  it("never truncates an outside inode when an open is redirected before validation", async () => {
    const workspaceRoot = await mkdtemp(
      path.join(tmpdir(), "native-stage-raced-open-"),
    );
    const outside = path.join(
      await mkdtemp(path.join(tmpdir(), "native-stage-outside-")),
      "keep.txt",
    );
    await writeFile(outside, "untouched external bytes");
    const slot = await stageNativeRunnerAttachmentBytes({
      workspaceRoot,
      body: Buffer.from("initial"),
    });
    await slot.cleanup();
    control.redirectedPath = outside;
    try {
      await expect(
        stageNativeRunnerAttachmentBytes({
          workspaceRoot,
          body: Buffer.from("new"),
        }),
      ).rejects.toThrow("path_denied");
    } finally {
      control.redirectedPath = null;
    }
    expect(await readFile(outside, "utf8")).toBe("untouched external bytes");
    expect(
      (await stat(path.join(workspaceRoot, slot.workspaceRelativePath))).size,
    ).toBe(0);
  });

  it("ignores a verified regular file at the staging root without truncating it", async () => {
    const workspaceRoot = await mkdtemp(
      path.join(tmpdir(), "native-stage-root-file-"),
    );
    const stagingRoot = path.join(workspaceRoot, ".paperclip-inbound");
    await mkdir(stagingRoot, { mode: 0o700 });
    const dsStore = path.join(stagingRoot, ".DS_Store");
    const marker = Buffer.from("finder-metadata-bytes");
    await writeFile(dsStore, marker);

    const stage = await stageNativeRunnerAttachmentBytes({
      workspaceRoot,
      body: Buffer.alloc(0),
    });
    expect(
      await readFile(path.join(workspaceRoot, stage.workspaceRelativePath)),
    ).toEqual(Buffer.alloc(0));
    expect(await readFile(dsStore)).toEqual(marker);
    await stage.cleanup();
  });

  it("rejects a symlink directly under the staging root", async () => {
    const workspaceRoot = await mkdtemp(
      path.join(tmpdir(), "native-stage-root-symlink-"),
    );
    const stagingRoot = path.join(workspaceRoot, ".paperclip-inbound");
    await mkdir(stagingRoot, { mode: 0o700 });
    const target = path.join(workspaceRoot, "outside.txt");
    await writeFile(target, "outside");
    await symlink(target, path.join(stagingRoot, "escape-link"));

    await expect(
      stageNativeRunnerAttachmentBytes({
        workspaceRoot,
        body: Buffer.alloc(0),
      }),
    ).rejects.toThrow(/path_denied|residue_denied/);
  });

  it("rejects a hard link directly under the staging root", async () => {
    const workspaceRoot = await mkdtemp(
      path.join(tmpdir(), "native-stage-root-hardlink-"),
    );
    const stagingRoot = path.join(workspaceRoot, ".paperclip-inbound");
    await mkdir(stagingRoot, { mode: 0o700 });
    const target = path.join(workspaceRoot, "canonical.txt");
    const payload = "keep these bytes";
    await writeFile(target, payload);
    await link(target, path.join(stagingRoot, "root-hardlink"));

    await expect(
      stageNativeRunnerAttachmentBytes({
        workspaceRoot,
        body: Buffer.alloc(0),
      }),
    ).rejects.toThrow("paperclip_runner_attachment_staging_path_denied");
    expect(await readFile(target, "utf8")).toBe(payload);
  });

  it("rejects a non-file entry inside a process staging directory", async () => {
    const workspaceRoot = await mkdtemp(
      path.join(tmpdir(), "native-stage-nested-dir-"),
    );
    const first = await stageNativeRunnerAttachmentBytes({
      workspaceRoot,
      body: Buffer.from("seed"),
    });
    const slotDir = path.dirname(
      path.join(workspaceRoot, first.workspaceRelativePath),
    );
    await mkdir(path.join(slotDir, "nested-dir"));
    await first.cleanup();

    await expect(
      stageNativeRunnerAttachmentBytes({
        workspaceRoot,
        body: Buffer.alloc(0),
      }),
    ).rejects.toThrow("residue_denied");
  });
});
