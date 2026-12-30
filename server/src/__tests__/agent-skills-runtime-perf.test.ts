import { describe, expect, it, vi } from "vitest";
import type { AdapterSkillSnapshot } from "@paperclipai/adapter-utils";
import type { Db } from "@paperclipai/db";
import { findServerAdapter } from "../adapters/registry.js";
import {
  buildAgentSkillSnapshotPayload,
  resolveSkillListingAdapterConfig,
} from "../routes/agent-skills-runtime-helpers.js";

const mockConnectorRuntime = vi.hoisted(() => ({
  resolveConnectorAssignments: vi.fn(),
  applyConnectorSkills: vi.fn(),
  annotateConnectorSkills: vi.fn(),
}));

vi.mock("../services/connector-runtime.js", () => ({
  resolveConnectorAssignments: mockConnectorRuntime.resolveConnectorAssignments,
  applyConnectorSkills: mockConnectorRuntime.applyConnectorSkills,
  annotateConnectorSkills: mockConnectorRuntime.annotateConnectorSkills,
}));

describe("resolveSkillListingAdapterConfig", () => {
  it("skips secret resolution when adapter declares empty skillListingEnvKeys even with secret refs in env", () => {
    const rawConfig = {
      provider: "codex",
      env: {
        OPENAI_API_KEY: { type: "secret_ref", secretId: "sec-1", version: "latest" },
        GITHUB_TOKEN: { type: "user_secret_ref", key: "github_token", version: "latest" },
      },
    };
    for (const adapterType of ["paperclip_runner", "codex_local", "grok_local"]) {
      const adapter = findServerAdapter(adapterType);
      expect(adapter?.skillListingEnvKeys).toEqual([]);
      const result = resolveSkillListingAdapterConfig(adapter?.skillListingEnvKeys, rawConfig);
      expect(result.needsSecretResolution).toBe(false);
      expect(result.config).toEqual(rawConfig);
    }
  });

  it("normalizes plain HOME binding and skips secret resolution for unrelated secret refs on claude_local", () => {
    const adapter = findServerAdapter("claude_local");
    expect(adapter?.skillListingEnvKeys).toEqual(["HOME"]);
    const rawConfig = {
      env: {
        HOME: { type: "plain", value: "/tmp/claude-home" },
        ANTHROPIC_API_KEY: { type: "secret_ref", secretId: "sec-2", version: "latest" },
      },
    };
    const result = resolveSkillListingAdapterConfig(adapter?.skillListingEnvKeys, rawConfig);
    expect(result.needsSecretResolution).toBe(false);
    expect(result.config.env).toEqual({ HOME: "/tmp/claude-home" });
  });

  it("falls back to secret resolution when a declared skills-home env key is a secret_ref", () => {
    const claudeResult = resolveSkillListingAdapterConfig(
      findServerAdapter("claude_local")?.skillListingEnvKeys,
      {
        env: {
          HOME: { type: "secret_ref", secretId: "sec-home", version: "latest" },
        },
      },
    );
    expect(claudeResult.needsSecretResolution).toBe(true);
  });

  it("normalizes KIMI_CODE_HOME and HOME for kimi_local", () => {
    const adapter = findServerAdapter("kimi_local");
    expect(adapter?.skillListingEnvKeys).toEqual(["KIMI_CODE_HOME", "HOME"]);
    const result = resolveSkillListingAdapterConfig(adapter?.skillListingEnvKeys, {
      env: {
        KIMI_CODE_HOME: { type: "plain", value: "/tmp/kimi" },
        HOME: "/tmp/home",
        KIMI_API_KEY: { type: "secret_ref", secretId: "sec-kimi", version: "latest" },
      },
    });
    expect(result.needsSecretResolution).toBe(false);
    expect(result.config.env).toEqual({
      KIMI_CODE_HOME: "/tmp/kimi",
      HOME: "/tmp/home",
    });
  });

  it("normalizes OPENCODE_CONFIG_DIR and HOME for opencode_local", () => {
    const adapter = findServerAdapter("opencode_local");
    expect(adapter?.skillListingEnvKeys).toEqual(["OPENCODE_CONFIG_DIR", "HOME"]);
    const result = resolveSkillListingAdapterConfig(adapter?.skillListingEnvKeys, {
      env: {
        OPENCODE_CONFIG_DIR: { type: "plain", value: "/tmp/opencode-config" },
        HOME: "/tmp/home",
        OPENAI_API_KEY: { type: "secret_ref", secretId: "sec-openai", version: "latest" },
      },
    });
    expect(result.needsSecretResolution).toBe(false);
    expect(result.config.env).toEqual({
      OPENCODE_CONFIG_DIR: "/tmp/opencode-config",
      HOME: "/tmp/home",
    });
  });

  it("falls back to secret resolution when skillListingEnvKeys is undefined (external overrides or unknown adapters)", () => {
    const result = resolveSkillListingAdapterConfig(undefined, {
      env: { SOME_CUSTOM_KEY: { type: "plain", value: "/tmp/custom" } },
    });
    expect(result.needsSecretResolution).toBe(true);
  });
});

describe("buildAgentSkillSnapshotPayload", () => {
  it("skips resolveSecrets for paperclip_runner with env secret refs and preserves snapshot output", async () => {
    const snapshot: AdapterSkillSnapshot = {
      adapterType: "paperclip_runner",
      supported: true,
      mode: "ephemeral",
      desiredSkills: ["org/skill-a"],
      entries: [],
      warnings: [],
    };
    mockConnectorRuntime.resolveConnectorAssignments.mockResolvedValue([]);
    mockConnectorRuntime.applyConnectorSkills.mockImplementation(async (cfg) => cfg);
    mockConnectorRuntime.annotateConnectorSkills.mockImplementation((snap) => snap);

    const resolveSecrets = vi.fn();
    const getExperimentalSettings = vi.fn();
    const listReadOnlyRuntimeSkillEntries = vi.fn().mockResolvedValue([]);
    const adapterListSkills = vi.fn().mockResolvedValue(snapshot);

    const result = await buildAgentSkillSnapshotPayload({
      db: {} as Db,
      agent: {
        id: "agent-1",
        companyId: "company-1",
        adapterType: "paperclip_runner",
        adapterConfig: {
          env: {
            OPENAI_API_KEY: { type: "secret_ref", secretId: "sec-1", version: "latest" },
          },
        },
      },
      adapterListSkills,
      skillListingEnvKeys: [],
      resolveSecrets,
      getExperimentalSettings,
      listReadOnlyRuntimeSkillEntries,
      withAssignedSkillVersions: (snap) => snap,
    });

    expect(result).toEqual(snapshot);
    expect(resolveSecrets).not.toHaveBeenCalled();
    expect(getExperimentalSettings).not.toHaveBeenCalled();
    expect(listReadOnlyRuntimeSkillEntries).toHaveBeenCalledWith("company-1", {
      versionSelections: new Map(),
    });
    expect(adapterListSkills).toHaveBeenCalledTimes(1);
  });

  it("falls back to resolveSecrets for an external override of a built-in adapter type without skillListingEnvKeys", async () => {
    const snapshot: AdapterSkillSnapshot = {
      adapterType: "claude_local",
      supported: true,
      mode: "ephemeral",
      desiredSkills: [],
      entries: [],
      warnings: [],
    };
    mockConnectorRuntime.resolveConnectorAssignments.mockResolvedValue([]);
    mockConnectorRuntime.applyConnectorSkills.mockImplementation(async (cfg) => cfg);
    mockConnectorRuntime.annotateConnectorSkills.mockImplementation((snap) => snap);

    const resolveSecrets = vi.fn().mockResolvedValue({
      config: { env: { SOME_KEY: "override-value", HOME: "/resolved/claude-home" } },
    });
    const adapterListSkills = vi.fn().mockResolvedValue(snapshot);

    await buildAgentSkillSnapshotPayload({
      db: {} as Db,
      agent: {
        id: "agent-override",
        companyId: "company-1",
        adapterType: "claude_local",
        adapterConfig: {
          env: {
            SOME_KEY: { type: "plain", value: "override-value" },
          },
        },
      },
      adapterListSkills,
      skillListingEnvKeys: undefined,
      resolveSecrets,
      getExperimentalSettings: vi.fn().mockResolvedValue({ enableBetaSkills: false }),
      listReadOnlyRuntimeSkillEntries: vi.fn().mockResolvedValue([]),
      withAssignedSkillVersions: (snap) => snap,
    });

    expect(resolveSecrets).toHaveBeenCalledTimes(1);
    expect(adapterListSkills).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          env: { SOME_KEY: "override-value", HOME: "/resolved/claude-home" },
        }),
      }),
    );
  });

  it("invokes resolveSecrets when claude_local HOME is a secret_ref", async () => {
    const snapshot: AdapterSkillSnapshot = {
      adapterType: "claude_local",
      supported: true,
      mode: "ephemeral",
      desiredSkills: [],
      entries: [],
      warnings: [],
    };
    mockConnectorRuntime.resolveConnectorAssignments.mockResolvedValue([]);
    mockConnectorRuntime.applyConnectorSkills.mockImplementation(async (cfg) => cfg);
    mockConnectorRuntime.annotateConnectorSkills.mockImplementation((snap) => snap);

    const resolveSecrets = vi.fn().mockResolvedValue({
      config: { env: { HOME: "/resolved/claude-home" } },
    });
    const adapterListSkills = vi.fn().mockResolvedValue(snapshot);

    await buildAgentSkillSnapshotPayload({
      db: {} as Db,
      agent: {
        id: "agent-2",
        companyId: "company-1",
        adapterType: "claude_local",
        adapterConfig: {
          env: {
            HOME: { type: "secret_ref", secretId: "sec-home", version: "latest" },
          },
        },
      },
      adapterListSkills,
      skillListingEnvKeys: ["HOME"],
      resolveSecrets,
      getExperimentalSettings: vi.fn().mockResolvedValue({ enableBetaSkills: false }),
      listReadOnlyRuntimeSkillEntries: vi.fn().mockResolvedValue([]),
      withAssignedSkillVersions: (snap) => snap,
    });

    expect(resolveSecrets).toHaveBeenCalledTimes(1);
    expect(adapterListSkills).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          env: { HOME: "/resolved/claude-home" },
        }),
      }),
    );
  });

  it("lists opencode_local skills from the agent's OPENCODE_CONFIG_DIR skills home", async () => {
    const adapter = findServerAdapter("opencode_local");
    mockConnectorRuntime.resolveConnectorAssignments.mockResolvedValue([]);
    mockConnectorRuntime.applyConnectorSkills.mockImplementation(async (cfg) => cfg);
    mockConnectorRuntime.annotateConnectorSkills.mockImplementation((snap) => snap);
    const resolveSecrets = vi.fn();

    const result = await buildAgentSkillSnapshotPayload({
      db: {} as Db,
      agent: {
        id: "agent-3",
        companyId: "company-1",
        adapterType: "opencode_local",
        adapterConfig: {
          env: {
            HOME: { type: "plain", value: "/tmp/paperclip-opencode-listing-home" },
            OPENCODE_CONFIG_DIR: { type: "plain", value: "/tmp/paperclip-opencode-listing-config" },
            OPENAI_API_KEY: { type: "secret_ref", secretId: "sec-openai", version: "latest" },
          },
        },
      },
      adapterListSkills: adapter!.listSkills!,
      skillListingEnvKeys: adapter!.skillListingEnvKeys,
      resolveSecrets,
      getExperimentalSettings: vi.fn().mockResolvedValue({ enableBetaSkills: false }),
      listReadOnlyRuntimeSkillEntries: vi.fn().mockResolvedValue([
        { key: "org/skill-a", runtimeName: "skill-a", source: "/tmp/paperclip-opencode-listing-source/skill-a" },
      ]),
      withAssignedSkillVersions: (snap) => snap,
    });

    expect(resolveSecrets).not.toHaveBeenCalled();
    expect(result.entries.find((entry) => entry.key === "org/skill-a")?.targetPath).toBe(
      "/tmp/paperclip-opencode-listing-config/skills/skill-a",
    );
    expect(result.warnings).not.toContain("OpenCode currently uses the shared Claude skills home (~/.claude/skills).");
  });
});
