import { describe, expect, it, vi } from "vitest";
import type { AdapterSkillSnapshot } from "@paperclipai/adapter-utils";
import type { Db } from "@paperclipai/db";
import {
  buildAgentSkillSnapshotPayload,
  loadAgentForRuntimeStateRoute,
  loadAgentForSkillsRoute,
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
  it("skips secret resolution for paperclip_runner, codex_local, and grok_local even with secret refs in env", () => {
    const rawConfig = {
      provider: "codex",
      env: {
        OPENAI_API_KEY: { type: "secret_ref", secretId: "sec-1", version: "latest" },
        GITHUB_TOKEN: { type: "user_secret_ref", key: "github_token", version: "latest" },
      },
    };
    for (const adapterType of ["paperclip_runner", "codex_local", "grok_local"]) {
      const result = resolveSkillListingAdapterConfig(adapterType, rawConfig);
      expect(result.needsSecretResolution).toBe(false);
      expect(result.config).toEqual(rawConfig);
    }
  });

  it("normalizes plain HOME binding and skips secret resolution for unrelated secret refs on claude_local", () => {
    const rawConfig = {
      env: {
        HOME: { type: "plain", value: "/tmp/claude-home" },
        ANTHROPIC_API_KEY: { type: "secret_ref", secretId: "sec-2", version: "latest" },
      },
    };
    const result = resolveSkillListingAdapterConfig("claude_local", rawConfig);
    expect(result.needsSecretResolution).toBe(false);
    expect(result.config.env).toEqual({ HOME: "/tmp/claude-home" });
  });

  it("falls back to secret resolution when a skills-home env key is a secret_ref", () => {
    const claudeResult = resolveSkillListingAdapterConfig("claude_local", {
      env: {
        HOME: { type: "secret_ref", secretId: "sec-home", version: "latest" },
      },
    });
    expect(claudeResult.needsSecretResolution).toBe(true);

    const hermesResult = resolveSkillListingAdapterConfig("hermes_local", {
      env: {
        HERMES_HOME: { type: "secret_ref", secretId: "sec-hermes", version: "latest" },
      },
    });
    expect(hermesResult.needsSecretResolution).toBe(true);
  });

  it("normalizes KIMI_CODE_HOME and HOME for kimi_local", () => {
    const result = resolveSkillListingAdapterConfig("kimi_local", {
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

  it("handles unknown external adapters conservatively", () => {
    const plainOnly = resolveSkillListingAdapterConfig("custom_external", {
      env: { CUSTOM_HOME: { type: "plain", value: "/tmp/custom" } },
    });
    expect(plainOnly.needsSecretResolution).toBe(false);
    expect(plainOnly.config.env).toEqual({ CUSTOM_HOME: "/tmp/custom" });

    const withSecret = resolveSkillListingAdapterConfig("custom_external", {
      env: { CUSTOM_SECRET: { type: "secret_ref", secretId: "sec-x", version: "latest" } },
    });
    expect(withSecret.needsSecretResolution).toBe(true);

    const withTopLevelSecret = resolveSkillListingAdapterConfig("custom_external", {
      apiKey: { type: "secret_ref", secretId: "sec-y", version: "latest" },
    });
    expect(withTopLevelSecret.needsSecretResolution).toBe(true);
  });
});

describe("narrow agent route projections", () => {
  it("prefers narrow getSkillConfigById over full getById when available", async () => {
    const narrow = {
      id: "agent-1",
      companyId: "company-1",
      adapterType: "paperclip_runner",
      adapterConfig: {},
    };
    const getSkillConfigById = vi.fn().mockResolvedValue(narrow);
    const getById = vi.fn();

    const loaded = await loadAgentForSkillsRoute({ getSkillConfigById, getById }, "agent-1");
    expect(loaded).toEqual(narrow);
    expect(getSkillConfigById).toHaveBeenCalledWith("agent-1");
    expect(getById).not.toHaveBeenCalled();
  });

  it("falls back to getById when getSkillConfigById is absent", async () => {
    const full = {
      id: "agent-1",
      companyId: "company-1",
      adapterType: "claude_local",
      adapterConfig: {},
    };
    const getById = vi.fn().mockResolvedValue(full);

    const loaded = await loadAgentForSkillsRoute({ getById }, "agent-1");
    expect(loaded).toEqual(full);
    expect(getById).toHaveBeenCalledWith("agent-1");
  });

  it("prefers narrow getRuntimeScopeById over full getById when available", async () => {
    const scope = {
      id: "agent-1",
      companyId: "company-1",
      adapterType: "paperclip_runner",
    };
    const getRuntimeScopeById = vi.fn().mockResolvedValue(scope);
    const getById = vi.fn();

    const loaded = await loadAgentForRuntimeStateRoute(
      { getRuntimeScopeById, getById },
      "agent-1",
    );
    expect(loaded).toEqual(scope);
    expect(getRuntimeScopeById).toHaveBeenCalledWith("agent-1");
    expect(getById).not.toHaveBeenCalled();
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
    const listRuntimeSkillEntries = vi.fn();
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
      resolveSecrets,
      getExperimentalSettings,
      listReadOnlyRuntimeSkillEntries,
      listRuntimeSkillEntries,
      withAssignedSkillVersions: (snap) => snap,
    });

    expect(result).toEqual(snapshot);
    expect(resolveSecrets).not.toHaveBeenCalled();
    expect(getExperimentalSettings).not.toHaveBeenCalled();
    expect(listReadOnlyRuntimeSkillEntries).toHaveBeenCalledWith("company-1", {
      versionSelections: new Map(),
    });
    expect(listRuntimeSkillEntries).not.toHaveBeenCalled();
    expect(adapterListSkills).toHaveBeenCalledTimes(1);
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
      resolveSecrets,
      getExperimentalSettings: vi.fn().mockResolvedValue({ enableBetaSkills: false }),
      listReadOnlyRuntimeSkillEntries: vi.fn().mockResolvedValue([]),
      listRuntimeSkillEntries: vi.fn(),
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
});
