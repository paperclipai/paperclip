import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { materializePaperclipSkillCopy } from '@paperclipai/adapter-utils/server-utils';
import { repositorySkillProjection } from '../services/skill-repository-package.js';
import { extractSkillPackageArchive, skillFileWriter, skillPackageManifest, writeSkillPackageArchive, verifySkillPackageDirectory } from '../services/skill-package-files.js';
import { snapshotFile, skillFileBytes } from '../services/skill-snapshot.js';

const md = '---\nname: main\ndescription: Work\ndisable-model-invocation: true\n---\nRead [runtime](../runtime/SKILL.md) and ../../agents/worker.md.\n';
describe('repository skill delivery', () => {
  it('survives copying and relocating the assigned skill with original bytes, paths, modes, credits and discovery policy intact', async () => {
    const files = [snapshotFile('skills/main/SKILL.md', 'skill', Buffer.from(md)),
      snapshotFile('skills/main/agents/openai.yaml', 'other', Buffer.from('policy:\n  allow_implicit_invocation: false\n')),
      snapshotFile('skills/runtime/SKILL.md', 'skill', Buffer.from('Runtime instructions')),
      snapshotFile('agents/worker.md', 'markdown', Buffer.from('Worker instructions')),
      snapshotFile('NOTICE.md', 'markdown', Buffer.from('Credits')),
      snapshotFile('shared/run.sh', 'script', Buffer.from('#!/bin/sh\necho ready\n'), true),
      snapshotFile('docs/image.png', 'asset', Buffer.from([0, 255, 137, 80]))];
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'repository-skill-'));
    try {
      const source = path.join(root, 'source'), sandbox = path.join(root, 'sandbox', 'main--id');
      for (const file of repositorySkillProjection(files, 'skills/main/SKILL.md')) {
        const target = path.join(source, file.path); await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, skillFileBytes(file), { mode: file.executable ? 0o755 : 0o644 });
      }
      await materializePaperclipSkillCopy(source, sandbox);
      await fs.rm(source, { recursive: true });
      const entrypoint = await fs.readFile(path.join(sandbox, 'SKILL.md'), 'utf8');
      expect(entrypoint).toContain('disable-model-invocation: true');
      expect(entrypoint).toContain('.paperclip-repository/skills/main/SKILL.md');
      const canonical = path.join(sandbox, '.paperclip-repository/skills/main');
      expect(await fs.readFile(path.join(canonical, 'SKILL.md'), 'utf8')).toBe(md);
      expect(await fs.readFile(path.join(canonical, '../runtime/SKILL.md'), 'utf8')).toBe('Runtime instructions');
      expect(await fs.readFile(path.join(canonical, '../../agents/worker.md'), 'utf8')).toBe('Worker instructions');
      for (const file of files) expect(await fs.readFile(path.join(sandbox, '.paperclip-repository', file.path))).toEqual(skillFileBytes(file));
      expect((await fs.stat(path.join(canonical, '../../shared/run.sh'))).mode & 0o111).toBeTruthy();
      expect(await fs.readFile(path.join(sandbox, 'agents/openai.yaml'), 'utf8')).toContain('allow_implicit_invocation: false');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  it('accepts scanner-limit paths after adding the portable repository prefix', () => {
    const deep = [...Array(63).fill('d'), 'SKILL.md'].join('/');
    const long = `${'d'.repeat(4096 - '/SKILL.md'.length)}/SKILL.md`;
    for (const name of [deep, long]) {
      const original = [{ path: name, kind: 'skill' as const, content: md }];
      expect(() => skillPackageManifest(repositorySkillProjection(original, name))).not.toThrow();
      expect(() => skillPackageManifest([{ ...original[0]!, path: `extra/${name}` }])).toThrow();
    }
  });
  it('rejects escaped and absent entrypoints', () => {
    expect(() => repositorySkillProjection([], '../SKILL.md')).toThrow(/Invalid/);
    expect(() => repositorySkillProjection([], 'missing/SKILL.md')).toThrow(/missing/);
  });
});

describe("skill package extraction", () => {
  const files = Array.from({ length: 40 }, (_, i) =>
    snapshotFile(`refs/${String(i).padStart(2, "0")}.bin`, "asset", Buffer.alloc(i === 39 ? 128 * 1024 : i, i), i === 1));

  async function fixture(test: (archive: Buffer, root: string) => Promise<void>) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-archive-"));
    try {
      const filename = path.join(root, "package.tar.gz");
      await writeSkillPackageArchive(filename, files);
      await test(await fs.readFile(filename), root);
    } finally {
      vi.restoreAllMocks();
      await fs.rm(root, { recursive: true, force: true });
    }
  }

  it("creates each parent once and overlaps small writes within a bounded window", () => fixture(async (archive, root) => {
    const open = fs.open.bind(fs);
    const mkdir = vi.spyOn(fs, "mkdir");
    let active = 0, peak = 0;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      peak = Math.max(peak, ++active);
      try { return await open(...args); } finally { active--; }
    });
    const manifest = skillPackageManifest(files);
    await extractSkillPackageArchive(archive, root, manifest);
    expect(mkdir.mock.calls.filter(([dir]) => dir === path.join(root, "refs"))).toHaveLength(1);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(16);
    await fs.unlink(path.join(root, "package.tar.gz"));
    expect(await verifySkillPackageDirectory(root, manifest.files)).toBe(true);
  }));

  it("shares the file budget across simultaneous publishers and drains admitted writes on cancellation", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-budget-"));
    const controller = new AbortController();
    const failure = new Error("cancel staging");
    const open = fs.open.bind(fs);
    let active = 0, peak = 0;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      peak = Math.max(peak, ++active);
      if (active === 24) {
        controller.abort(failure);
        release();
      }
      try { await blocked; return await open(...args); }
      finally { active--; }
    });
    try {
      const manifest = skillPackageManifest(files);
      const results = await Promise.allSettled(["a", "b", "c"].map(async prefix => {
        const writer = skillFileWriter(root, controller.signal);
        for (const file of manifest.files) {
          await writer.add({ ...file, path: prefix + path.basename(file.path) }, Buffer.alloc(file.size));
        }
        await writer.flush();
      }));
      expect(peak).toBe(24);
      expect(active).toBe(0);
      for (const result of results) expect(result.status).toBe("rejected");
    } finally {
      release();
      spy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("stops at a failed batch and leaves an existing target untouched", () => fixture(async (archive, root) => {
    await fs.mkdir(path.join(root, "refs"));
    const target = path.join(root, files[1]!.path);
    await fs.writeFile(target, "keep");
    await expect(extractSkillPackageArchive(archive, root, skillPackageManifest(files))).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(target, "utf8")).toBe("keep");
    expect(await fs.readdir(path.join(root, "refs"))).not.toContain("39.bin");
  }));

  it("rejects changed content in both buffered and streamed entries", () => fixture(async (archive, root) => {
    for (const index of [1, 39]) {
      const dest = path.join(root, String(index));
      await fs.mkdir(dest);
      const manifest = skillPackageManifest(files);
      manifest.files[index]!.sha256 = "0".repeat(64);
      await expect(extractSkillPackageArchive(archive, dest, manifest)).rejects.toThrow("checksum mismatch");
    }
  }));
});
