import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Db } from "@paperclipai/db";
import { afterEach, describe, expect, it, vi } from "vitest";

const createAttachmentMock = vi.fn();
vi.mock("../issues.js", () => ({
  issueService: () => ({
    createAttachment: createAttachmentMock,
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
    let seq = 0;
    createAttachmentMock.mockImplementation(async () => ({ id: `att-${++seq}` }));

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

    // Second pass (e.g. item.completed after item.delta) hits cache with zero extra uploads.
    const secondPass = await materialize(body);
    expect(secondPass).toBe(rewritten);
    expect(putFile).toHaveBeenCalledTimes(2);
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
});
