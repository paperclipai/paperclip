import fs from "node:fs/promises";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as locks from "@paperclipai/adapter-utils/workspace-restore-merge";
import { materializeAsset, materializeSelectedSkills } from "./runtime-context.js";
import { removeRuntimeAssetTree, runtimeAssetPaths, runtimeAssetRetention, withRuntimeAssetUse } from "./runtime-asset-retention.js";
import { cachedSkillAsset, forgetPublishedAsset, installedSkillAvailable, verifyCachedPublishedAsset } from "./skill-asset-cache.js";

const temporaryRoots: string[] = [];
let previousPaperclipHome: string | undefined;
let previousInstanceId: string | undefined;

async function makeTreeWritable(target: string): Promise<void> {
  const metadata = await fs.lstat(target).catch(() => null);
  if (!metadata) return;
  if (metadata.isSymbolicLink()) return;
  if (metadata.isDirectory()) {
    await chmod(target, 0o700);
    for (const entry of await readdir(target)) {
      await makeTreeWritable(path.join(target, entry));
    }
  } else {
    await chmod(target, 0o600);
  }
}

beforeEach(async () => {
  previousPaperclipHome = process.env.PAPERCLIP_HOME;
  previousInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
  const root = await mkdtemp(path.join(tmpdir(), "paperclip-skill-asset-cache-"));
  temporaryRoots.push(root);
  process.env.PAPERCLIP_HOME = root;
  process.env.PAPERCLIP_INSTANCE_ID = "skill_asset_cache_test";
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (previousPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
  else process.env.PAPERCLIP_HOME = previousPaperclipHome;
  if (previousInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
  else process.env.PAPERCLIP_INSTANCE_ID = previousInstanceId;
  while (temporaryRoots.length) {
    const root = temporaryRoots.pop()!;
    await makeTreeWritable(root);
    await rm(root, { recursive: true, force: true });
  }
});

describe("skill-asset-cache", () => {
  it("publishes one complete installation after interruption and reopens it without inspecting its files", async () => {
    const files = [
      { path: "SKILL.md", content: Buffer.from("# Skill"), mode: 0o444 },
      { path: "scripts/run", content: Buffer.from("#!/bin/sh"), mode: 0o555 },
    ];
    const install = () => materializeAsset(files, "skill");
    const rename = fs.rename;
    const publication = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(from).endsWith("manifest.json")) throw new Error("interrupted");
      await rename(from, to);
    });
    await expect(install()).rejects.toThrow("interrupted");
    const root = String(publication.mock.calls[0]![1]);
    const target = runtimeAssetPaths(path.basename(root));
    await expect(fs.lstat(target.manifest)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(target.staging)).rejects.toMatchObject({ code: "ENOENT" });
    publication.mockImplementation(rename).mockClear();
    const [bundle, peer] = await Promise.all([install(), install()]);
    expect(bundle).toEqual(peer);
    expect(publication).toHaveBeenCalledTimes(2);
    expect((await fs.stat(path.join(root, "scripts/run"))).mode & 0o777).toBe(0o555);
    forgetPublishedAsset(bundle.digest, bundle.manifestDigest);
    const scan = vi.spyOn(fs, "readdir");
    const open = vi.spyOn(fs, "open");
    const stat = vi.spyOn(fs, "lstat");
    expect(await install()).toEqual(bundle);
    expect(scan).not.toHaveBeenCalled();
    expect(open.mock.calls.map(([file]) => file)).toEqual([target.manifest]);
    expect(stat.mock.calls.filter(([file]) => String(file).startsWith(root + path.sep))).toHaveLength(0);
  });

  it("shares one publication lock when concurrent readers lose a leased installation", async () => {
    const files = [{ path: "SKILL.md", content: Buffer.from("recover"), mode: 0o444 }];
    const bundle = await materializeAsset(files, "skill");
    await removeRuntimeAssetTree(bundle.rootPath);
    const publish = vi.spyOn(locks, "withDirectoryPublicationLock");
    const copies = await Promise.all(Array.from({ length: 8 }, () => materializeAsset(files, "skill")));
    expect(copies).toEqual(Array(8).fill(bundle));
    expect(await fs.readFile(path.join(bundle.rootPath, "SKILL.md"), "utf8")).toBe("recover");
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("lets a waiter publish after the first publisher fails", async () => {
    const digest = "a".repeat(64);
    const failed = withRuntimeAssetUse(digest, async () => { throw new Error("interrupted"); });
    const retry = withRuntimeAssetUse(digest, async locked => locked);
    await expect(failed).rejects.toThrow("interrupted");
    await expect(retry).resolves.toBe(true);
  });

  it("sweeps abandoned staging under its publication lock and protects active installations", async () => {
    const bundle = await materializeAsset([{ path: "SKILL.md", content: Buffer.from("kept"), mode: 0o444 }], "skill");
    const target = runtimeAssetPaths(bundle.digest);
    await mkdir(target.staging);
    await writeFile(path.join(target.staging, "partial"), "partial");
    await utimes(target.staging, new Date(0), new Date(0));
    // Unpublished staging has no run references and needs no SQL.
    const cleanup = runtimeAssetRetention({} as Parameters<typeof runtimeAssetRetention>[0]);
    await withRuntimeAssetUse(bundle.digest, async () => {
      await cleanup.tick(new AbortController().signal);
      await expect(fs.lstat(target.staging)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await installedSkillAvailable(bundle)).toBe(true);
    });
    expect(await fs.readFile(path.join(target.bundle, "SKILL.md"), "utf8")).toBe("kept");
  });

  it("rejects traversal and refuses to replace symlinked skill roots", async () => {
    const file = { path: "SKILL.md", content: Buffer.from("skill"), mode: 0o444 };
    await expect(materializeAsset([{ ...file, path: "../escape" }], "skill")).rejects.toThrow("within its bundle root");
    const bundle = await materializeAsset([file], "skill");
    const outside = path.join(temporaryRoots.at(-1)!, "outside");
    await chmod(bundle.rootPath, 0o700);
    await fs.rename(bundle.rootPath, outside);
    await symlink(outside, bundle.rootPath);
    expect(await installedSkillAvailable(bundle)).toBe(false);
    await expect(removeRuntimeAssetTree(bundle.rootPath)).rejects.toThrow("Unsafe runtime asset directory");
    await expect(materializeAsset([file], "skill")).rejects.toThrow("not a plain directory");
    expect(await fs.readFile(path.join(outside, file.path), "utf8")).toBe("skill");
  });

  it("verifies 20 warm multi-file skill bundles without readdir, readFile, or open", async () => {
    const skillsRoot = path.join(temporaryRoots.at(-1)!, "skills");
    await mkdir(skillsRoot, { recursive: true });
    const entries = [];
    const desiredSkills = [];
    for (let i = 0; i < 20; i++) {
      const name = `skill-${String(i).padStart(2, "0")}`;
      const dir = path.join(skillsRoot, name);
      await mkdir(path.join(dir, "references"), { recursive: true });
      await writeFile(path.join(dir, "SKILL.md"), `# ${name}\n`);
      await writeFile(path.join(dir, "references", "guide.md"), `Guide ${i}\n`);
      entries.push({ key: `company-1/${name}`, runtimeName: name, source: dir, versionId: `v-${i}` });
      desiredSkills.push(`company-1/${name}`);
    }

    const cold = await materializeSelectedSkills({ paperclipSkillSync: { desiredSkills } }, entries, true);
    expect(cold).toHaveLength(20);

    const readdirSpy = vi.spyOn(fs, "readdir");
    const readFileSpy = vi.spyOn(fs, "readFile");
    const openSpy = vi.spyOn(fs, "open");

    const warm = await materializeSelectedSkills({ paperclipSkillSync: { desiredSkills } }, entries, true);
    expect(warm.map((skill) => skill.bundle.digest)).toEqual(cold.map((skill) => skill.bundle.digest));
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("detects source edits, added files in empty subdirectories, symlinks, bundle tampering, and manifest corruption", async () => {
    const skillDir = path.join(temporaryRoots.at(-1)!, "skill-tamper");
    await mkdir(path.join(skillDir, "empty-sub"), { recursive: true });
    await writeFile(path.join(skillDir, "SKILL.md"), "# Original\n");
    const entry = { key: "company-1/tamper", runtimeName: "tamper", source: skillDir, versionId: "v-1" };
    const config = { paperclipSkillSync: { desiredSkills: [entry.key] } };

    const initial = await materializeSelectedSkills(config, [entry], true);
    expect(await cachedSkillAsset(skillDir)).toEqual(initial[0]!.bundle);

    await writeFile(path.join(skillDir, "empty-sub", "injected.md"), "extra file\n");
    expect(await cachedSkillAsset(skillDir)).toBeNull();

    const withExtra = await materializeSelectedSkills(config, [entry], true);
    expect(withExtra[0]!.bundle.digest).not.toBe(initial[0]!.bundle.digest);
    expect(await cachedSkillAsset(skillDir)).toEqual(withExtra[0]!.bundle);

    await writeFile(path.join(skillDir, "SKILL.md"), "# Modified\n");
    expect(await cachedSkillAsset(skillDir)).toBeNull();

    const modified = await materializeSelectedSkills(config, [entry], true);
    const manifestPath = path.join(
      process.env.PAPERCLIP_HOME!,
      "instances",
      process.env.PAPERCLIP_INSTANCE_ID!,
      "runtime-context-assets",
      "manifests",
      `${modified[0]!.bundle.digest}.json`,
    );
    const future = new Date(Date.now() + 5_000);
    await utimes(manifestPath, future, future);
    expect(await cachedSkillAsset(skillDir)).toEqual(modified[0]!.bundle);

    await chmod(manifestPath, 0o600);
    await writeFile(manifestPath, "{\"corrupted\":true}\n");
    expect(await cachedSkillAsset(skillDir)).toBeNull();

    const repaired = await materializeSelectedSkills(config, [entry], true);
    expect(repaired[0]!.bundle.digest).toBe(modified[0]!.bundle.digest);

    const symlinkTarget = path.join(temporaryRoots.at(-1)!, "outside.txt");
    await writeFile(symlinkTarget, "outside\n");
    await rm(path.join(skillDir, "SKILL.md"));
    await symlink(symlinkTarget, path.join(skillDir, "SKILL.md"));
    expect(await cachedSkillAsset(skillDir)).toBeNull();
    await expect(materializeSelectedSkills(config, [entry], true)).rejects.toThrow("symlinks");
  });

  it("verifies cached published bundles without readdir or readFile and invalidates on disk corruption", async () => {
    const files = [
      { path: "AGENTS.md", content: Buffer.from("# Instructions\n"), mode: 0o444 },
      { path: "references/rules.md", content: Buffer.from("# Rules\n"), mode: 0o444 },
    ];
    const cold = await materializeAsset(files);

    const readdirSpy = vi.spyOn(fs, "readdir");
    const readFileSpy = vi.spyOn(fs, "readFile");
    const cached = await verifyCachedPublishedAsset(cold.digest, cold.manifestDigest);
    expect(cached?.bundle).toEqual(cold);
    const warm = await materializeAsset(files);
    expect(warm).toEqual(cold);
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(readFileSpy).not.toHaveBeenCalled();
    readdirSpy.mockRestore();
    readFileSpy.mockRestore();

    const target = path.join(cold.rootPath, "AGENTS.md");
    await chmod(target, 0o644);
    await writeFile(target, "# Tampered\n");
    expect(await verifyCachedPublishedAsset(cold.digest, cold.manifestDigest)).toBeNull();

    const repaired = await materializeAsset(files);
    expect(repaired.digest).toBe(cold.digest);
    expect(await fs.readFile(target, "utf8")).toBe("# Instructions\n");

    await chmod(repaired.rootPath, 0o755);
    await mkdir(path.join(repaired.rootPath, "extra-dir"));
    await chmod(repaired.rootPath, 0o555);
    expect(await verifyCachedPublishedAsset(repaired.digest, repaired.manifestDigest)).toBeNull();
    const refreshed = await materializeAsset(files);
    expect(refreshed.digest).toBe(cold.digest);

    await chmod(path.join(refreshed.rootPath, "extra-dir"), 0o755);
    await writeFile(path.join(refreshed.rootPath, "extra-dir", "smuggled.txt"), "bad\n");
    await chmod(path.join(refreshed.rootPath, "extra-dir"), 0o555);
    expect(await verifyCachedPublishedAsset(refreshed.digest, refreshed.manifestDigest)).toBeNull();
    const rebuilt = await materializeAsset(files);
    expect(rebuilt.digest).toBe(cold.digest);
    await expect(fs.lstat(path.join(rebuilt.rootPath, "extra-dir", "smuggled.txt"))).rejects.toThrow();
  });
});
