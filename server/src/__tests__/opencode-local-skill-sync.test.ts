import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  listOpenCodeSkills,
  syncOpenCodeSkills,
} from "@paperclipai/adapter-opencode-local/server";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("opencode local skill sync", () => {
  const paperclipKey = "paperclipai/paperclip/paperclip";
  const cleanupDirs = new Set<string>();

  beforeEach(() => {
    vi.stubEnv("OPENCODE_CONFIG_DIR", "");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(Array.from(cleanupDirs).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    cleanupDirs.clear();
  });

  it("defaults and installs the operational Paperclip skill in the shared Claude/OpenCode skills home", async () => {
    const home = await makeTempDir("paperclip-opencode-skill-sync-");
    cleanupDirs.add(home);

    const ctx = {
      agentId: "agent-1",
      companyId: "company-1",
      adapterType: "opencode_local",
      config: {
        env: {
          HOME: home,
        },
      },
    } as const;

    const before = await listOpenCodeSkills(ctx);
    expect(before.mode).toBe("persistent");
    expect(before.warnings).toContain("OpenCode currently uses the shared Claude skills home (~/.claude/skills).");
    expect(before.desiredSkills).toContain(paperclipKey);
    expect(before.entries.find((entry) => entry.key === paperclipKey)?.state).toBe("missing");

    const after = await syncOpenCodeSkills(ctx, [paperclipKey]);
    expect(after.entries.find((entry) => entry.key === paperclipKey)?.state).toBe("installed");
    expect((await fs.lstat(path.join(home, ".claude", "skills", "paperclip"))).isSymbolicLink()).toBe(true);
  });

  it("installs skills into OPENCODE_CONFIG_DIR from the agent env and leaves the Claude skills home alone", async () => {
    const home = await makeTempDir("paperclip-opencode-skill-sync-home-");
    const configDir = await makeTempDir("paperclip-opencode-skill-sync-config-");
    cleanupDirs.add(home);
    cleanupDirs.add(configDir);

    const ctx = {
      agentId: "agent-1",
      companyId: "company-1",
      adapterType: "opencode_local",
      config: {
        env: {
          HOME: home,
          OPENCODE_CONFIG_DIR: configDir,
        },
      },
    } as const;

    const before = await listOpenCodeSkills(ctx);
    expect(before.warnings).not.toContain("OpenCode currently uses the shared Claude skills home (~/.claude/skills).");
    expect(before.entries.find((entry) => entry.key === paperclipKey)?.state).toBe("missing");

    const after = await syncOpenCodeSkills(ctx, [paperclipKey]);
    expect(after.entries.find((entry) => entry.key === paperclipKey)?.state).toBe("installed");
    expect((await fs.lstat(path.join(configDir, "skills", "paperclip"))).isSymbolicLink()).toBe(true);
    await expect(fs.lstat(path.join(home, ".claude"))).rejects.toThrow();
  });

  it("falls back to OPENCODE_CONFIG_DIR from the server env and prefers the agent env", async () => {
    const home = await makeTempDir("paperclip-opencode-skill-sync-home-");
    const serverConfigDir = await makeTempDir("paperclip-opencode-skill-sync-server-config-");
    const agentConfigDir = await makeTempDir("paperclip-opencode-skill-sync-agent-config-");
    cleanupDirs.add(home);
    cleanupDirs.add(serverConfigDir);
    cleanupDirs.add(agentConfigDir);
    vi.stubEnv("OPENCODE_CONFIG_DIR", serverConfigDir);

    const base = { agentId: "agent-1", companyId: "company-1", adapterType: "opencode_local" } as const;

    await syncOpenCodeSkills({ ...base, config: { env: { HOME: home } } }, [paperclipKey]);
    expect((await fs.lstat(path.join(serverConfigDir, "skills", "paperclip"))).isSymbolicLink()).toBe(true);

    await syncOpenCodeSkills(
      { ...base, config: { env: { HOME: home, OPENCODE_CONFIG_DIR: agentConfigDir } } },
      [paperclipKey],
    );
    expect((await fs.lstat(path.join(agentConfigDir, "skills", "paperclip"))).isSymbolicLink()).toBe(true);
    await expect(fs.lstat(path.join(home, ".claude"))).rejects.toThrow();
  });
});
