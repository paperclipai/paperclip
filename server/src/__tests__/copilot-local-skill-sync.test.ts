import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  listCopilotSkills,
  syncCopilotSkills,
} from "@paperclipai/adapter-copilot-local/server";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("copilot local skill sync", () => {
  const paperclipKey = "paperclipai/paperclip/paperclip";
  const cleanupDirs = new Set<string>();

  afterEach(async () => {
    await Promise.all(Array.from(cleanupDirs).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    cleanupDirs.clear();
  });

  it("defaults to the operational Paperclip skill and delivers it per run instead of installing it", async () => {
    const copilotHome = await makeTempDir("paperclip-copilot-skill-sync-");
    cleanupDirs.add(copilotHome);

    const ctx = {
      agentId: "agent-1",
      companyId: "company-1",
      adapterType: "copilot_local",
      config: {
        env: {
          COPILOT_HOME: copilotHome,
        },
      },
    } as const;

    const before = await listCopilotSkills(ctx);
    expect(before.adapterType).toBe("copilot_local");
    expect(before.mode).toBe("ephemeral");
    expect(before.desiredSkills).toContain(paperclipKey);
    expect(before.entries.find((entry) => entry.key === paperclipKey)?.state).toBe("configured");

    const after = await syncCopilotSkills(ctx, [paperclipKey]);
    expect(after.entries.find((entry) => entry.key === paperclipKey)?.state).toBe("configured");
    await expect(fs.lstat(path.join(copilotHome, "skills", "paperclip"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports skills a user installed into the Copilot home as external", async () => {
    const copilotHome = await makeTempDir("paperclip-copilot-skill-external-");
    cleanupDirs.add(copilotHome);
    const userSkill = path.join(copilotHome, "skills", "my-own-skill");
    await fs.mkdir(userSkill, { recursive: true });
    await fs.writeFile(path.join(userSkill, "SKILL.md"), "---\nname: my-own-skill\n---\n");

    const snapshot = await listCopilotSkills({
      agentId: "agent-1",
      companyId: "company-1",
      adapterType: "copilot_local",
      config: { env: { COPILOT_HOME: copilotHome } },
    });

    expect(snapshot.entries.find((entry) => entry.key === "my-own-skill")).toMatchObject({
      state: "external",
      origin: "user_installed",
    });
  });
});
