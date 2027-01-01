import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROVIDER_SKILL_LIMITS,
  RECOMMENDED_MAX_PINNED_SKILLS,
  validateAgentSkillLimits,
} from "../services/agent-skill-limits.js";

const tempDirs: string[] = [];

async function makeSkillDir(files: Record<string, string | Buffer>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paperclip-skill-limit-"));
  tempDirs.push(dir);
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(dir, relativePath);
    await mkdir(path.dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content);
  }
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("agent-skill-limits", () => {
  it("exports the verified provider caps and recommended soft budget", () => {
    expect(RECOMMENDED_MAX_PINNED_SKILLS).toBe(10);
    expect(PROVIDER_SKILL_LIMITS.aws_agentcore.maxSkills).toBe(49);
    expect(PROVIDER_SKILL_LIMITS.claude_managed.maxSkills).toBe(499);
    expect(PROVIDER_SKILL_LIMITS.claude_managed.maxTotalBytes).toBe(32 * 1024 * 1024);
    expect(PROVIDER_SKILL_LIMITS.cursor_cloud.maxTotalFiles).toBe(1024);
    expect(PROVIDER_SKILL_LIMITS.cursor_cloud.maxTotalBytes).toBe(1024 * 1024);
    expect(PROVIDER_SKILL_LIMITS.cursor_cloud.requireUtf8Text).toBe(true);
  });

  it("rejects aws_agentcore agents above 49 skills and allows 49 skills", async () => {
    const keys49 = Array.from({ length: 49 }, (_, i) => `org/skill-${i + 1}`);
    const ok = await validateAgentSkillLimits({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "aws_agentcore" },
      desiredSkills: keys49,
      runtimeSkillEntries: [],
    });
    expect(ok).toEqual({ ok: true });

    const keys50 = [...keys49, "org/skill-50"];
    const exceeded = await validateAgentSkillLimits({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "aws_agentcore" },
      desiredSkills: keys50,
      runtimeSkillEntries: [],
    });
    expect(exceeded).toMatchObject({
      ok: false,
      code: "agent_skill_limit_exceeded",
      provider: "aws_agentcore",
      limit: 49,
      current: 50,
    });
  });

  it("rejects claude_managed agents above 499 skills", async () => {
    const keys500 = Array.from({ length: 500 }, (_, i) => `org/skill-${i + 1}`);
    const exceeded = await validateAgentSkillLimits({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "claude_managed" },
      desiredSkills: keys500,
      runtimeSkillEntries: [],
    });
    expect(exceeded).toMatchObject({
      ok: false,
      code: "agent_skill_limit_exceeded",
      provider: "claude_managed",
      limit: 499,
      current: 500,
    });
  });

  it("rejects cursor_cloud skills containing binary files or exceeding 1 MiB", async () => {
    const binaryDir = await makeSkillDir({
      "SKILL.md": "# Binary skill\n",
      "asset.bin": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    });
    const binaryResult = await validateAgentSkillLimits({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "cursor_cloud" },
      desiredSkills: ["org/binary-skill"],
      runtimeSkillEntries: [{ key: "org/binary-skill", source: binaryDir }],
    });
    expect(binaryResult).toMatchObject({
      ok: false,
      code: "agent_skill_limit_exceeded",
      provider: "cursor_cloud",
      limit: "utf8_text",
    });

    const largeDir = await makeSkillDir({
      "SKILL.md": "a".repeat(1024 * 1024 + 64),
    });
    const largeResult = await validateAgentSkillLimits({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "cursor_cloud" },
      desiredSkills: ["org/large-skill"],
      runtimeSkillEntries: [{ key: "org/large-skill", source: largeDir }],
    });
    expect(largeResult).toMatchObject({
      ok: false,
      code: "agent_skill_limit_exceeded",
      provider: "cursor_cloud",
      limit: 1024 * 1024,
    });
  });

  it("allows legacy non-runner adapters without enforcing native provider caps", async () => {
    const keys60 = Array.from({ length: 60 }, (_, i) => `org/skill-${i + 1}`);
    const result = await validateAgentSkillLimits({
      adapterType: "claude_local",
      adapterConfig: { provider: "aws_agentcore" },
      desiredSkills: keys60,
      runtimeSkillEntries: [],
    });
    expect(result).toEqual({ ok: true });
  });

  it("includes agent instruction files when checking combined cursor_cloud and claude_managed budgets", async () => {
    const instructionsDir = await makeSkillDir({
      "AGENTS.md": "x".repeat(600 * 1024),
    });
    const skillDir = await makeSkillDir({
      "SKILL.md": "y".repeat(500 * 1024),
    });
    const smallSkillDir = await makeSkillDir({
      "SKILL.md": "z".repeat(200 * 1024),
    });

    const combinedOk = await validateAgentSkillLimits({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "cursor_cloud", instructionsRootPath: instructionsDir },
      desiredSkills: ["org/small-skill"],
      runtimeSkillEntries: [{ key: "org/small-skill", source: smallSkillDir }],
    });
    expect(combinedOk).toEqual({ ok: true });

    const combinedExceeded = await validateAgentSkillLimits({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "cursor_cloud", instructionsRootPath: instructionsDir },
      desiredSkills: ["org/skill"],
      runtimeSkillEntries: [{ key: "org/skill", source: skillDir }],
    });
    expect(combinedExceeded).toMatchObject({
      ok: false,
      code: "agent_skill_limit_exceeded",
      provider: "cursor_cloud",
      limit: 1024 * 1024,
    });

    // Combined claude_managed 32 MiB boundary across instructions + skills (using sparse files for speed).
    const managedInstrDir = await makeSkillDir({ "AGENTS.md": "" });
    const managedSkillDir = await makeSkillDir({ "SKILL.md": "" });
    await truncate(path.join(managedInstrDir, "AGENTS.md"), 20 * 1024 * 1024);
    await truncate(path.join(managedSkillDir, "SKILL.md"), 13 * 1024 * 1024);
    const managedExceeded = await validateAgentSkillLimits({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "claude_managed", instructionsRootPath: managedInstrDir },
      desiredSkills: ["org/large-managed"],
      runtimeSkillEntries: [{ key: "org/large-managed", runtimeName: "large-managed", source: managedSkillDir }],
    });
    expect(managedExceeded).toMatchObject({
      ok: false,
      code: "agent_skill_limit_exceeded",
      provider: "claude_managed",
      limit: 32 * 1024 * 1024,
    });

    // Connection instructions also count toward the combined cursor_cloud 1 MiB budget.
    const connCombinedExceeded = await validateAgentSkillLimits({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "cursor_cloud" },
      desiredSkills: ["org/skill"],
      runtimeSkillEntries: [{ key: "org/skill", runtimeName: "skill", source: skillDir }],
      connectionInstructionsText: "c".repeat(600 * 1024),
    });
    expect(connCombinedExceeded).toMatchObject({
      ok: false,
      code: "agent_skill_limit_exceeded",
      provider: "cursor_cloud",
      limit: 1024 * 1024,
    });
  });

  it("ignores .git, node_modules, and Python caches in both instructionsRootPath and skill directories, and allows clearing all skills", async () => {
    const externalDir = await makeSkillDir({
      "AGENTS.md": "# Valid instructions\n",
      ".git/objects/pack.bin": Buffer.from([0x00, 0x01, 0x02, 0x03]),
      "node_modules/pkg/large.bin": Buffer.alloc(2 * 1024 * 1024, 0),
      "__pycache__/mod.pyc": Buffer.from([0x00, 0xff]),
    });
    const skillDirWithIgnored = await makeSkillDir({
      "SKILL.md": "# Small skill\n",
      ".git/index": Buffer.from([0x00, 0x01]),
      "node_modules/dep/huge.bin": Buffer.alloc(2 * 1024 * 1024, 0),
    });

    const okWithIgnoredDirs = await validateAgentSkillLimits({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "cursor_cloud", instructionsRootPath: externalDir },
      desiredSkills: ["org/small-skill"],
      runtimeSkillEntries: [{ key: "org/small-skill", source: skillDirWithIgnored }],
    });
    expect(okWithIgnoredDirs).toEqual({ ok: true });

    const exceededWithInlinePrompt = await validateAgentSkillLimits({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "cursor_cloud", promptTemplate: "a".repeat(1024 * 1024) },
      desiredSkills: ["org/small-skill"],
      runtimeSkillEntries: [{ key: "org/small-skill", source: skillDirWithIgnored }],
    });
    expect(exceededWithInlinePrompt).toMatchObject({
      ok: false,
      code: "agent_skill_limit_exceeded",
      provider: "cursor_cloud",
      limit: 1024 * 1024,
    });

    const clearAllOk = await validateAgentSkillLimits({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "cursor_cloud", promptTemplate: "a".repeat(2 * 1024 * 1024) },
      desiredSkills: [],
      runtimeSkillEntries: [],
    });
    expect(clearAllOk).toEqual({ ok: true });

    // Skill directories only exclude .git/node_modules (matching runtime delivery),
    // so binary .DS_Store or __pycache__ files inside a skill are still rejected for cursor_cloud.
    const skillWithBinaryCache = await makeSkillDir({
      "SKILL.md": "# Skill with pycache\n",
      "__pycache__/mod.pyc": Buffer.from([0x00, 0x01, 0x02]),
    });
    const rejectedSkillBinary = await validateAgentSkillLimits({
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "cursor_cloud" },
      desiredSkills: ["org/pycache-skill"],
      runtimeSkillEntries: [{ key: "org/pycache-skill", source: skillWithBinaryCache }],
    });
    expect(rejectedSkillBinary).toMatchObject({
      ok: false,
      code: "agent_skill_limit_exceeded",
      provider: "cursor_cloud",
      limit: "utf8_text",
    });
  });
});
