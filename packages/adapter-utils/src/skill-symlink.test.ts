import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPersistentSkillSnapshot,
  ensurePaperclipSkillSymlink,
  readInstalledSkillTargets,
} from "./server-utils.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function makeInstallation() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-skill-version-"));
  roots.push(root);
  const skillId = randomUUID();
  const versions = path.join(root, "company", "__versions__", skillId);
  const previous = path.join(versions, randomUUID());
  const selected = path.join(versions, randomUUID());
  const home = path.join(root, "home");
  await Promise.all([previous, selected, home].map((dir) => fs.mkdir(dir, { recursive: true })));
  const target = path.join(home, "example");
  await fs.symlink(path.relative(home, previous), target);
  return { root, previous, selected, home, target, skillId };
}

describe("persistent versioned skill installations", () => {
  it("reports another installed version as managed and stale", async () => {
    const { selected, home } = await makeInstallation();
    const snapshot = buildPersistentSkillSnapshot({
      adapterType: "opencode_local",
      availableEntries: [{ key: "company/example", runtimeName: "example", source: selected }],
      desiredSkills: ["company/example"],
      installed: await readInstalledSkillTargets(home),
      skillsHome: home,
      installedDetail: "Installed",
      missingDetail: "Missing",
      externalConflictDetail: "Conflict",
      externalDetail: "External",
    });
    expect(snapshot.entries[0]).toMatchObject({ managed: true, state: "stale", desired: true });
    expect(snapshot.entries[0]?.detail).toBeTruthy();
    expect(snapshot.entries[0]?.detail).not.toBe("Installed");
    expect(snapshot.warnings).toEqual([]);
  });

  it("reports another installed version of an unwanted skill as stale with the installed detail", async () => {
    const { selected, home } = await makeInstallation();
    const snapshot = buildPersistentSkillSnapshot({
      adapterType: "opencode_local",
      availableEntries: [{ key: "company/example", runtimeName: "example", source: selected }],
      desiredSkills: [],
      installed: await readInstalledSkillTargets(home),
      skillsHome: home,
      installedDetail: "Installed",
      missingDetail: "Missing",
      externalConflictDetail: "Conflict",
      externalDetail: "External",
    });
    expect(snapshot.entries[0]).toMatchObject({ managed: true, state: "stale", desired: false, detail: "Installed" });
  });

  it("refreshes a live version link and can select the previous pinned version", async () => {
    const { previous, selected, target } = await makeInstallation();
    expect(await ensurePaperclipSkillSymlink(selected, target)).toBe("repaired");
    expect(await fs.realpath(target)).toBe(selected);
    expect(await ensurePaperclipSkillSymlink(previous, target)).toBe("repaired");
    expect(await fs.realpath(target)).toBe(previous);
  });

  it("tolerates overlapping refreshes to the same selected version", async () => {
    const { selected, target } = await makeInstallation();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => ensurePaperclipSkillSymlink(selected, target)),
    );
    expect(results).toContain("repaired");
    expect(await fs.realpath(target)).toBe(selected);
  });

  it("preserves a working version when the selected source is missing", async () => {
    const { previous, selected, target } = await makeInstallation();
    await fs.rm(selected, { recursive: true });
    expect(await ensurePaperclipSkillSymlink(selected, target)).toBe("skipped");
    expect(await fs.realpath(target)).toBe(previous);
  });

  it.each(["company", "skill", "external", "unversioned", "nested", "directory"])(
    "preserves an unrelated %s installation in sync and snapshots",
    async (kind) => {
      const { root, selected, target, home, skillId } = await makeInstallation();
      const unrelated = kind === "company"
        ? path.join(root, "other-company", "__versions__", skillId, randomUUID())
        : kind === "skill"
          ? path.join(root, "company", "__versions__", randomUUID(), randomUUID())
          : kind === "unversioned"
            ? path.join(path.dirname(selected), "custom-version")
            : kind === "nested"
              ? path.join(selected, "nested")
              : path.join(root, "external");
      await fs.mkdir(unrelated, { recursive: true });
      await fs.unlink(target);
      if (kind === "directory") await fs.mkdir(target);
      else await fs.symlink(unrelated, target);
      expect(await ensurePaperclipSkillSymlink(selected, target)).toBe("skipped");
      expect(await fs.realpath(target)).toBe(kind === "directory" ? target : unrelated);
      const snapshot = buildPersistentSkillSnapshot({
        adapterType: "opencode_local",
        availableEntries: [{ key: "company/example", runtimeName: "example", source: selected }],
        desiredSkills: ["company/example"],
        installed: await readInstalledSkillTargets(home),
        skillsHome: home,
        missingDetail: "Missing",
        externalConflictDetail: "Conflict",
        externalDetail: "External",
      });
      expect(snapshot.entries[0]).toMatchObject({ managed: false, state: "external" });
    },
  );
});
