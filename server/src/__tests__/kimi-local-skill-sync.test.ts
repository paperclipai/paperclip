import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  listKimiSkills,
  syncKimiSkills,
} from "@paperclipai/adapter-kimi-local/server";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("kimi local skill sync", () => {
  const paperclipKey = "paperclipai/paperclip/paperclip";
  const cleanupDirs = new Set<string>();

  afterEach(async () => {
    await Promise.all(Array.from(cleanupDirs).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    cleanupDirs.clear();
  });

  it("lists a missing assignment without trying to link its empty source", async () => {
    const home = await makeTempDir("paperclip-missing-skill-");
    cleanupDirs.add(home);
    const snapshot = await syncKimiSkills({
      agentId: "agent", companyId: "company", adapterType: "kimi_local",
      config: {
        env: { KIMI_CODE_HOME: home },
        paperclipRuntimeSkills: [{ key: "docs", runtimeName: "docs", sourceStatus: "missing", source: "", versionId: "v1" }],
        paperclipSkillSync: { desiredSkills: ["docs"] },
      },
    }, ["docs"]);
    expect(snapshot.entries).toMatchObject([{ key: "docs", versionId: "v1", desired: true, state: "missing" }]);
    expect(await fs.readdir(path.join(home, "skills"))).toEqual([]);
  });

  it("defaults and installs the operational Paperclip skill in the Kimi skills home", async () => {
    const kimiCodeHome = await makeTempDir("paperclip-kimi-skill-sync-");
    cleanupDirs.add(kimiCodeHome);

    const ctx = {
      agentId: "agent-1",
      companyId: "company-1",
      adapterType: "kimi_local",
      config: {
        env: {
          KIMI_CODE_HOME: kimiCodeHome,
        },
      },
    } as const;

    const before = await listKimiSkills(ctx);
    expect(before.adapterType).toBe("kimi_local");
    expect(before.mode).toBe("persistent");
    expect(before.desiredSkills).toContain(paperclipKey);
    expect(before.entries.find((entry) => entry.key === paperclipKey)?.state).toBe("missing");

    const after = await syncKimiSkills(ctx, [paperclipKey]);
    expect(after.entries.find((entry) => entry.key === paperclipKey)?.state).toBe("installed");
    expect((await fs.lstat(path.join(kimiCodeHome, "skills", "paperclip"))).isSymbolicLink()).toBe(true);
  });
});
