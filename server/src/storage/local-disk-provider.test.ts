import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalDiskStorageProvider } from "./local-disk-provider.js";

describe("local disk storage provider", () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  it("rejects a read whose caller already disconnected instead of emitting an unhandled stream error", async () => {
    root = await mkdtemp(path.join(tmpdir(), "paperclip-local-disk-"));
    await writeFile(path.join(root, "image.png"), "fixture");
    const provider = createLocalDiskStorageProvider(root);
    const controller = new AbortController();
    controller.abort();
    const unhandled: unknown[] = [];
    const onUncaught = (error: unknown) => unhandled.push(error);
    process.prependListener("uncaughtException", onUncaught);
    try {
      await expect(provider.getObject({ objectKey: "image.png", signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.removeListener("uncaughtException", onUncaught);
    }
    expect(unhandled).toEqual([]);
  });

  it("still streams an object for a live caller", async () => {
    root = await mkdtemp(path.join(tmpdir(), "paperclip-local-disk-"));
    await writeFile(path.join(root, "image.png"), "fixture");
    const provider = createLocalDiskStorageProvider(root);
    const object = await provider.getObject({ objectKey: "image.png", signal: new AbortController().signal });
    const chunks: Buffer[] = [];
    for await (const chunk of object.stream) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("fixture");
  });
});
