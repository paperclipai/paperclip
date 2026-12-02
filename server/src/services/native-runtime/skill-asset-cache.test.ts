import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { verifyFileManifest, type FileManifestEntry } from "../file-manifest-cache.js";
import { cachedSkillAsset, rememberSkillAsset } from "./skill-asset-cache.js";

vi.mock("../file-manifest-cache.js", () => ({ verifyFileManifest: vi.fn(async () => true) }));
vi.mock("../../home-paths.js", () => ({ resolvePaperclipInstanceRoot: () => "/fixture-instance" }));
vi.mock("./runtime-asset-retention.js", () => ({
  withRuntimeAssetUse: (_digest: string, action: () => Promise<unknown>) => action(),
}));

it("shares repository entries and evicts the least recently used asset", async () => {
  const manifestText = Buffer.from("{}");
  const read = vi.spyOn(fs, "readFile").mockResolvedValue(manifestText);
  const stat = vi.spyOn(fs, "lstat").mockResolvedValue({ isDirectory: () => true } as Awaited<ReturnType<typeof fs.lstat>>);
  const item: FileManifestEntry = { path: ".paperclip-repository/file", size: 1, sha256: "a".repeat(64), executable: false, mode: 0o444 };
  const bundle = { schema: "paperclip.runtime-asset.v1" as const, digest: "b".repeat(64),
    manifestDigest: createHash("sha256").update(manifestText).digest("hex"), rootPath: "/bundle", fileCount: 1, totalBytes: 1 };
  try {
    for (let index = 0; index < 1_024; index++) rememberSkillAsset(`/source-${index}`, [{ ...item }], bundle);
    const verified = vi.mocked(verifyFileManifest);
    await expect(cachedSkillAsset("/source-0")).resolves.toEqual(bundle);
    const firstManifest = verified.mock.calls.find(([source]) => source === "/source-0")![1];
    await expect(cachedSkillAsset("/source-2")).resolves.toEqual(bundle);
    const secondManifest = verified.mock.calls.find(([source]) => source === "/source-2")![1];
    expect(firstManifest[0]).toBe(secondManifest[0]);

    rememberSkillAsset("/overflow", [{ ...item }], bundle);
    await expect(cachedSkillAsset("/source-0")).resolves.toEqual(bundle);
    await expect(cachedSkillAsset("/source-1")).resolves.toBeNull();
    await expect(cachedSkillAsset("/overflow")).resolves.toEqual(bundle);
  } finally {
    stat.mockRestore();
    read.mockRestore();
  }
});
