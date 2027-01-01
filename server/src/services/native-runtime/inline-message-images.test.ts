import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Db } from "@paperclipai/db";
import { afterEach, describe, expect, it, vi } from "vitest";

const createAttachmentMock = vi.fn();
const listAttachmentsMock = vi.fn().mockResolvedValue([]);
vi.mock("../issues.js", () => ({
  issueService: () => ({
    createAttachment: createAttachmentMock,
    listAttachments: listAttachmentsMock,
  }),
}));

import { createInlineMessageImageMaterializer } from "./inline-message-images.js";

const RED_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64",
);
const BLUE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==",
  "base64",
);

const tempDirs: string[] = [];

async function makeWorkspace() {
  const dir = await mkdtemp(join(tmpdir(), "inline-msg-images-"));
  tempDirs.push(dir);
  await mkdir(join(dir, ".paperclip/inline-images"), { recursive: true });
  return dir;
}

afterEach(async () => {
  createAttachmentMock.mockReset();
  listAttachmentsMock.mockReset();
  listAttachmentsMock.mockResolvedValue([]);
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("createInlineMessageImageMaterializer", () => {
  it("uploads staged inline images once and rewrites markdown embeds in exact inline order", async () => {
    const cwd = await makeWorkspace();
    const hash1 = createHash("sha256").update(RED_PNG).digest("hex").slice(0, 32);
    const hash2 = createHash("sha256").update(BLUE_PNG).digest("hex").slice(0, 32);
    await writeFile(join(cwd, `.paperclip/inline-images/${hash1}.png`), RED_PNG);
    await writeFile(join(cwd, `.paperclip/inline-images/${hash2}.png`), BLUE_PNG);

    const putFile = vi.fn(async (input: { body: Buffer; originalFilename: string; contentType: string }) => ({
      provider: "local_disk" as const,
      objectKey: `obj/${input.originalFilename}`,
      contentType: input.contentType,
      byteSize: input.body.length,
      sha256: createHash("sha256").update(input.body).digest("hex"),
      originalFilename: input.originalFilename,
    }));
    createAttachmentMock.mockImplementation(async (input: { originalFilename?: string }) => ({
      id: input.originalFilename?.startsWith(hash1) ? "att-1" : "att-2",
    }));

    const materialize = createInlineMessageImageMaterializer({
      db: {} as Db,
      companyId: "co-1",
      issueId: "iss-1",
      runId: "run-1",
      agentId: "agent-1",
      workspaceRoot: cwd,
      storage: { putFile } as never,
    });

    const body = [
      "Before screenshot:",
      "",
      `![inline-image.png](.paperclip/inline-images/${hash1}.png)`,
      "",
      "After screenshot:",
      "",
      `![inline-image.png](.paperclip/inline-images/${hash2}.png)`,
      "",
      "All checks passed.",
    ].join("\n");

    const rewritten = await materialize(body);
    expect(rewritten).toContain("Before screenshot:\n\n![inline-image.png](/api/attachments/att-1/content)\n\nAfter screenshot:");
    expect(rewritten).toContain("After screenshot:\n\n![inline-image.png](/api/attachments/att-2/content)\n\nAll checks passed.");
    expect(putFile).toHaveBeenCalledTimes(2);
    expect(createAttachmentMock).toHaveBeenCalledTimes(2);
    // Batches attachment dedup lookup into a single query for the whole multi-image message.
    expect(listAttachmentsMock).toHaveBeenCalledTimes(1);

    // Second pass (e.g. item.completed after item.delta) hits cache with zero extra uploads or queries.
    const secondPass = await materialize(body);
    expect(secondPass).toBe(rewritten);
    expect(putFile).toHaveBeenCalledTimes(2);
    expect(listAttachmentsMock).toHaveBeenCalledTimes(1);
  });

  it("rejects symlinks and non-matching workspace paths without modifying unrelated text", async () => {
    const cwd = await makeWorkspace();
    const secretFile = join(cwd, "secret.png");
    await writeFile(secretFile, RED_PNG);
    const hash = "a".repeat(32);
    await symlink(secretFile, join(cwd, `.paperclip/inline-images/${hash}.png`));

    const putFile = vi.fn();
    const materialize = createInlineMessageImageMaterializer({
      db: {} as Db,
      companyId: "co-1",
      issueId: "iss-1",
      runId: "run-1",
      agentId: "agent-1",
      workspaceRoot: cwd,
      storage: { putFile } as never,
    });

    const input = `Look: ![x](.paperclip/inline-images/${hash}.png) and ![y](../secret.png)`;
    expect(await materialize(input)).toBe(input);
    expect(putFile).not.toHaveBeenCalled();
  });

  it("rejects hardlinked files (nlink > 1) in the local workspace", async () => {
    const cwd = await makeWorkspace();
    const secretFile = join(cwd, "secret.png");
    await writeFile(secretFile, RED_PNG);
    const hash = "b".repeat(32);
    await link(secretFile, join(cwd, `.paperclip/inline-images/${hash}.png`));

    const putFile = vi.fn();
    const materialize = createInlineMessageImageMaterializer({
      db: {} as Db,
      companyId: "co-1",
      issueId: "iss-1",
      runId: "run-1",
      agentId: "agent-1",
      workspaceRoot: cwd,
      storage: { putFile } as never,
    });

    const input = `Look: ![x](.paperclip/inline-images/${hash}.png)`;
    expect(await materialize(input)).toBe(input);
    expect(putFile).not.toHaveBeenCalled();
  });

  it("reads staged images through readWorkspaceFile for remote SSH/sandbox runs", async () => {
    const hash = createHash("sha256").update(RED_PNG).digest("hex").slice(0, 32);
    const readWorkspaceFile = vi.fn(async (relPath: string, maxBytes: number) => {
      expect(relPath).toBe(`.paperclip/inline-images/${hash}.png`);
      expect(maxBytes).toBe(20 * 1024 * 1024);
      return RED_PNG;
    });
    const putFile = vi.fn(async (input: { body: Buffer; originalFilename: string; contentType: string }) => ({
      provider: "local_disk" as const,
      objectKey: `obj/${input.originalFilename}`,
      contentType: input.contentType,
      byteSize: input.body.length,
      sha256: createHash("sha256").update(input.body).digest("hex"),
      originalFilename: input.originalFilename,
    }));
    createAttachmentMock.mockResolvedValueOnce({ id: "att-remote-1" });

    const materialize = createInlineMessageImageMaterializer({
      db: {} as Db,
      companyId: "co-1",
      issueId: "iss-1",
      runId: "run-1",
      agentId: "agent-1",
      workspaceRoot: undefined,
      readWorkspaceFile,
      storage: { putFile } as never,
    });

    const rewritten = await materialize(`Before\n\n![img](.paperclip/inline-images/${hash}.png)\n\nAfter`);
    expect(rewritten).toBe("Before\n\n![img](/api/attachments/att-remote-1/content)\n\nAfter");
    expect(readWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(putFile).toHaveBeenCalledTimes(1);
  });

  it("reuses existing issue attachments with matching sha256 across restarts without duplicating uploads", async () => {
    const cwd = await makeWorkspace();
    const fullSha = createHash("sha256").update(RED_PNG).digest("hex");
    const hash = fullSha.slice(0, 32);
    await writeFile(join(cwd, `.paperclip/inline-images/${hash}.png`), RED_PNG);
    listAttachmentsMock.mockResolvedValueOnce([
      { id: "att-existing-1", sha256: fullSha, contentType: "image/png" },
    ]);

    const putFile = vi.fn();
    const materialize = createInlineMessageImageMaterializer({
      db: {} as Db,
      companyId: "co-1",
      issueId: "iss-1",
      runId: "run-1",
      agentId: "agent-1",
      workspaceRoot: cwd,
      storage: { putFile } as never,
    });

    const rewritten = await materialize(`![img](.paperclip/inline-images/${hash}.png)`);
    expect(rewritten).toBe("![img](/api/attachments/att-existing-1/content)");
    expect(putFile).not.toHaveBeenCalled();
    expect(createAttachmentMock).not.toHaveBeenCalled();
  });

  it("queries live issue attachments instead of caching a stale list when a prior attachment is deleted", async () => {
    const cwd = await makeWorkspace();
    const sha1 = createHash("sha256").update(RED_PNG).digest("hex");
    const sha2 = createHash("sha256").update(BLUE_PNG).digest("hex");
    const hash1 = sha1.slice(0, 32);
    const hash2 = sha2.slice(0, 32);
    await writeFile(join(cwd, `.paperclip/inline-images/${hash1}.png`), RED_PNG);
    await writeFile(join(cwd, `.paperclip/inline-images/${hash2}.png`), BLUE_PNG);

    // First lookup sees both attachments; before second image is materialized,
    // the user deletes the second attachment so the second lookup no longer returns it.
    listAttachmentsMock
      .mockResolvedValueOnce([
        { id: "att-1", sha256: sha1, contentType: "image/png" },
        { id: "att-2-deleted", sha256: sha2, contentType: "image/png" },
      ])
      .mockResolvedValueOnce([{ id: "att-1", sha256: sha1, contentType: "image/png" }]);

    const putFile = vi.fn(async (input: { body: Buffer; originalFilename: string; contentType: string }) => ({
      provider: "local_disk" as const,
      objectKey: `obj/${input.originalFilename}`,
      contentType: input.contentType,
      byteSize: input.body.length,
      sha256: createHash("sha256").update(input.body).digest("hex"),
      originalFilename: input.originalFilename,
    }));
    createAttachmentMock.mockResolvedValueOnce({ id: "att-2-fresh" });

    const materialize = createInlineMessageImageMaterializer({
      db: {} as Db,
      companyId: "co-1",
      issueId: "iss-1",
      runId: "run-1",
      agentId: "agent-1",
      workspaceRoot: cwd,
      storage: { putFile } as never,
    });

    expect(await materialize(`![a](.paperclip/inline-images/${hash1}.png)`)).toBe(
      "![a](/api/attachments/att-1/content)",
    );
    expect(await materialize(`![b](.paperclip/inline-images/${hash2}.png)`)).toBe(
      "![b](/api/attachments/att-2-fresh/content)",
    );
    expect(putFile).toHaveBeenCalledTimes(1);
    expect(createAttachmentMock).toHaveBeenCalledTimes(1);
  });

  it("enforces the per-run 32-image cap with bounded sequential reads", async () => {
    const readWorkspaceFile = vi.fn(async () => RED_PNG);
    const putFile = vi.fn(async (input: { body: Buffer; originalFilename: string; contentType: string }) => ({
      provider: "local_disk" as const,
      objectKey: `obj/${input.originalFilename}`,
      contentType: input.contentType,
      byteSize: input.body.length,
      sha256: createHash("sha256").update(input.body).digest("hex"),
      originalFilename: input.originalFilename,
    }));
    let seq = 0;
    createAttachmentMock.mockImplementation(async () => ({ id: `att-cap-${++seq}` }));

    const materialize = createInlineMessageImageMaterializer({
      db: {} as Db,
      companyId: "co-1",
      issueId: "iss-1",
      runId: "run-1",
      agentId: "agent-1",
      workspaceRoot: undefined,
      readWorkspaceFile,
      storage: { putFile } as never,
    });

    const embeds = Array.from({ length: 40 }, (_, index) => {
      const hex = index.toString(16).padStart(32, "0");
      return `![img-${index}](.paperclip/inline-images/${hex}.png)`;
    }).join("\n");

    const rewritten = await materialize(embeds);
    expect(readWorkspaceFile).toHaveBeenCalledTimes(32);
    expect(putFile).toHaveBeenCalledTimes(32);
    expect(rewritten).toContain("/api/attachments/att-cap-32/content");
    expect(rewritten).toContain(`.paperclip/inline-images/${(32).toString(16).padStart(32, "0")}.png`);
  });
});
