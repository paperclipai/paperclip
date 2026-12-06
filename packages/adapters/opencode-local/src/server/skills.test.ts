import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { listOpenCodeSkills, syncOpenCodeSkills } from "./skills.js";

it("refreshes managed versions in the shared skills home, including an older pin, and preserves external links", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-opencode-skills-"));
  try {
    const versions = path.join(root, "company", "__versions__", randomUUID());
    const previous = path.join(versions, randomUUID());
    const selected = path.join(versions, randomUUID());
    const external = path.join(root, "user-skill");
    const skillsHome = path.join(root, ".claude", "skills");
    await Promise.all([previous, selected, external, skillsHome].map((dir) => fs.mkdir(dir, { recursive: true })));
    const target = path.join(skillsHome, "example");
    await fs.symlink(previous, target);
    const key = "company/example";
    const config = {
      env: { HOME: root },
      paperclipRuntimeSkills: [{ key, runtimeName: "example", source: selected, versionId: path.basename(selected) }],
      paperclipSkillSync: { desiredSkills: [key] },
    };
    const ctx = { agentId: randomUUID(), companyId: randomUUID(), adapterType: "opencode_local", config };
    expect((await listOpenCodeSkills(ctx)).entries[0]).toMatchObject({ managed: true, state: "stale" });
    expect((await syncOpenCodeSkills(ctx, [key])).entries[0]).toMatchObject({ managed: true, state: "installed" });
    expect(await fs.realpath(target)).toBe(selected);

    config.paperclipRuntimeSkills[0] = { key, runtimeName: "example", source: previous, versionId: path.basename(previous) };
    expect((await syncOpenCodeSkills(ctx, [key])).entries[0]).toMatchObject({ managed: true, state: "installed", versionId: path.basename(previous) });
    expect(await fs.realpath(target)).toBe(previous);

    config.paperclipRuntimeSkills[0] = { key, runtimeName: "example", source: selected, versionId: path.basename(selected) };
    config.paperclipSkillSync.desiredSkills = [];
    expect((await listOpenCodeSkills(ctx)).entries[0]).toMatchObject({ desired: false, managed: true, state: "stale" });
    expect((await syncOpenCodeSkills(ctx, [])).entries[0]).toMatchObject({ desired: false, state: "available" });
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    config.paperclipSkillSync.desiredSkills = [key];

    await fs.symlink(external, target);
    expect((await syncOpenCodeSkills(ctx, [key])).entries[0]).toMatchObject({ managed: false, state: "external" });
    expect(await fs.realpath(target)).toBe(external);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
