import { describe, expect, it, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterSkillContext } from "@paperclipai/adapter-utils";
import { listVibeSkills, resolveVibeSkillsHome, syncVibeSkills } from "./skills.js";

const OPERATIONAL_SKILL_KEY = "paperclipai/paperclip/paperclip";

describe("vibe_local per-agent skill homes", () => {
  let root: string;
  let skillSource: string;
  let previousPaperclipHome: string | undefined;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-local-skills-test-"));
    skillSource = path.join(root, "skill-source");
    await fs.mkdir(skillSource, { recursive: true });
    await fs.writeFile(path.join(skillSource, "SKILL.md"), "---\nname: paperclip\n---\n", "utf8");
    previousPaperclipHome = process.env.PAPERCLIP_HOME;
    process.env.PAPERCLIP_HOME = path.join(root, "paperclip-home");
  });

  afterEach(async () => {
    if (previousPaperclipHome === undefined) {
      delete process.env.PAPERCLIP_HOME;
    } else {
      process.env.PAPERCLIP_HOME = previousPaperclipHome;
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  function makeCtx(agentId: string): AdapterSkillContext {
    return {
      agentId,
      companyId: "company-1",
      adapterType: "vibe_local",
      config: {
        paperclipRuntimeSkills: [
          { key: OPERATIONAL_SKILL_KEY, runtimeName: "paperclip", source: skillSource },
        ],
      },
    };
  }

  it("derives a distinct skills home per agent under the same per-agent VIBE_HOME as execution", () => {
    const homeA = resolveVibeSkillsHome({}, "company-1", "agent-1");
    const homeB = resolveVibeSkillsHome({}, "company-1", "agent-2");
    expect(homeA).not.toBe(homeB);
    expect(homeA.endsWith(path.join("agents", "agent-1", "home", "skills"))).toBe(true);
    expect(homeB.endsWith(path.join("agents", "agent-2", "home", "skills"))).toBe(true);
  });

  it("links the desired Paperclip skill into the correct per-agent home only", async () => {
    const ctxA = makeCtx("agent-1");
    const ctxB = makeCtx("agent-2");
    await syncVibeSkills(ctxA, []);

    const linkA = path.join(resolveVibeSkillsHome(ctxA.config, "company-1", "agent-1"), "paperclip");
    const linkB = path.join(resolveVibeSkillsHome(ctxB.config, "company-1", "agent-2"), "paperclip");

    const statA = await fs.lstat(linkA);
    expect(statA.isSymbolicLink()).toBe(true);
    expect(await fs.readlink(linkA)).toBe(skillSource);

    await expect(fs.lstat(linkB)).rejects.toThrow();
  });

  it("honors the vibeHome override for the skills home and lists installed state", async () => {
    const overrideHome = path.join(root, "custom-home");
    const ctx: AdapterSkillContext = {
      agentId: "agent-1",
      companyId: "company-1",
      adapterType: "vibe_local",
      config: {
        vibeHome: overrideHome,
        paperclipRuntimeSkills: [
          { key: OPERATIONAL_SKILL_KEY, runtimeName: "paperclip", source: skillSource },
        ],
      },
    };
    expect(resolveVibeSkillsHome(ctx.config, "company-1", "agent-1")).toBe(
      path.join(overrideHome, "skills"),
    );
    const snapshot = await syncVibeSkills(ctx, []);
    expect((await fs.stat(overrideHome)).mode & 0o777).toBe(0o700);
    const entry = snapshot.entries.find((item) => item.key === OPERATIONAL_SKILL_KEY);
    expect(entry).toBeDefined();
    expect(entry?.state).toBe("installed");
    expect(entry?.targetPath).toBe(path.join(overrideHome, "skills", "paperclip"));
    const listed = await listVibeSkills(ctx);
    expect(listed.entries.find((item) => item.key === OPERATIONAL_SKILL_KEY)?.state).toBe("installed");
  });
});
