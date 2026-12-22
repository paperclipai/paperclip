import { describe, expect, it, vi } from "vitest";
import { MANAGED_CONFIG_ENV_KEY } from "../services/managed-config.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  getHiddenSettings,
  HIDDEN_SETTINGS_ENV_KEY,
  resolveVisibleExperimentalSettings,
  VISIBLE_EXPERIMENTAL_SETTINGS_ENV_KEY,
} from "../services/settings-visibility.js";

function managedConfigWith(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    v: 1,
    mode: "cloud",
    catalogVersion: "2026.720.0",
    features: {
      enableChatConnectors: false,
      enableIsolatedWorkspaces: false,
      enableEnvironments: true,
    },
    plugins: { autoInstall: [] },
    ...overrides,
  });
}

function makeFakeSettingsDb(storedExperimental: Record<string, unknown> = {}) {
  return {
    select: () => ({
      from: () => ({
        where: async () => [
          {
            id: "settings-1",
            defaultEnvironmentId: null,
            general: {},
            experimental: storedExperimental,
            createdAt: new Date("2026-01-01T00:00:00.000Z"),
            updatedAt: new Date("2026-01-01T00:00:00.000Z"),
          },
        ],
      }),
    }),
    insert: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
  } as unknown as Parameters<typeof instanceSettingsService>[0];
}

describe("operator-driven visibleExperimentalSettings", () => {
  it("uses explicit visibleExperimentalSettings from PAPERCLIP_MANAGED_CONFIG without consulting staging hostname", () => {
    const env = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      PAPERCLIP_PRIMARY_HOST: "team.paperclip.app",
      [HIDDEN_SETTINGS_ENV_KEY]: "instance.plugins,instance.experimental,instance.experimental.*",
      [MANAGED_CONFIG_ENV_KEY]: managedConfigWith({
        visibleExperimentalSettings: ["enableChatConnectors", "enableRecords"],
      }),
    };

    expect(resolveVisibleExperimentalSettings(env)).toEqual({
      configured: true,
      keys: new Set(["enableChatConnectors", "enableRecords"]),
    });

    const hidden = getHiddenSettings(env);
    expect(hidden.has("instance.plugins")).toBe(true);
    expect(hidden.has("instance.experimental")).toBe(false);
    expect(hidden.has("instance.experimental.enableChatConnectors")).toBe(false);
    expect(hidden.has("instance.experimental.enableRecords")).toBe(false);
    expect(hidden.has("instance.experimental.enableIsolatedWorkspaces")).toBe(true);
    expect(hidden.has("instance.experimental.enableManagedSandboxOnly")).toBe(true);
  });

  it("honors an explicit empty visibleExperimentalSettings list even on a staging hostname", () => {
    const env = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      PAPERCLIP_PRIMARY_HOST: "team.staging.paperclip.app",
      [HIDDEN_SETTINGS_ENV_KEY]: "instance.experimental,instance.experimental.*",
      [MANAGED_CONFIG_ENV_KEY]: managedConfigWith({
        visibleExperimentalSettings: [],
      }),
    };

    const hidden = getHiddenSettings(env);
    expect(hidden.has("instance.experimental")).toBe(true);
    expect(hidden.has("instance.experimental.enableChatConnectors")).toBe(true);
    expect(hidden.has("instance.experimental.enableRecords")).toBe(true);
  });

  it("supports PAPERCLIP_VISIBLE_EXPERIMENTAL_SETTINGS env var including empty and unknown keys", () => {
    const customEnv = {
      PAPERCLIP_PRIMARY_HOST: "team.paperclip.app",
      [HIDDEN_SETTINGS_ENV_KEY]: "instance.experimental,instance.experimental.*",
      [VISIBLE_EXPERIMENTAL_SETTINGS_ENV_KEY]: "enableChatConnectors,enableFutureUnknownKey",
    };
    const customHidden = getHiddenSettings(customEnv);
    expect(customHidden.has("instance.experimental")).toBe(false);
    expect(customHidden.has("instance.experimental.enableChatConnectors")).toBe(false);
    expect(customHidden.has("instance.experimental.enableRecords")).toBe(true);

    const onlyUnknownEnv = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      PAPERCLIP_PRIMARY_HOST: "team.staging.paperclip.app",
      [HIDDEN_SETTINGS_ENV_KEY]: "instance.experimental,instance.experimental.*",
      [VISIBLE_EXPERIMENTAL_SETTINGS_ENV_KEY]: "enableFutureUnknownKey",
    };
    const onlyUnknownHidden = getHiddenSettings(onlyUnknownEnv);
    expect(onlyUnknownHidden.has("instance.experimental")).toBe(true);
    expect(onlyUnknownHidden.has("instance.experimental.enableChatConnectors")).toBe(true);

    const emptyEnv = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      PAPERCLIP_PRIMARY_HOST: "team.staging.paperclip.app",
      [HIDDEN_SETTINGS_ENV_KEY]: "instance.experimental,instance.experimental.*",
      [VISIBLE_EXPERIMENTAL_SETTINGS_ENV_KEY]: "",
    };
    expect(getHiddenSettings(emptyEnv).has("instance.experimental")).toBe(true);
  });

  it("falls back to legacy isCloudStagingInstance behavior when visibleExperimentalSettings is omitted", () => {
    const stagingEnv = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      PAPERCLIP_PRIMARY_HOST: "team.staging.paperclip.app",
      [HIDDEN_SETTINGS_ENV_KEY]: "instance.experimental,instance.experimental.*",
    };
    expect(resolveVisibleExperimentalSettings(stagingEnv)).toEqual({ configured: false });
    const stagingHidden = getHiddenSettings(stagingEnv);
    expect(stagingHidden.has("instance.experimental")).toBe(false);
    expect(stagingHidden.has("instance.experimental.enableChatConnectors")).toBe(false);
    expect(stagingHidden.has("instance.experimental.enableManagedSandboxOnly")).toBe(true);
  });

  it("relaxes managed false feature pins strictly for explicit visibleExperimentalSettings in instanceSettingsService", async () => {
    const db = makeFakeSettingsDb({
      enableChatConnectors: true,
      enableIsolatedWorkspaces: true,
    });

    const explicitSvc = instanceSettingsService(db, {
      runtimeEnv: {
        PAPERCLIP_PRIMARY_HOST: "team.paperclip.app",
        [MANAGED_CONFIG_ENV_KEY]: managedConfigWith({
          visibleExperimentalSettings: ["enableChatConnectors"],
        }),
      },
    });
    const explicitExperimental = await explicitSvc.getExperimental();
    expect(explicitExperimental.enableChatConnectors).toBe(true);
    expect(explicitExperimental.managedKeys?.enableChatConnectors).toBeUndefined();
    expect(explicitExperimental.enableIsolatedWorkspaces).toBe(false);
    expect(explicitExperimental.managedKeys?.enableIsolatedWorkspaces).toMatchObject({ managed: true });
    expect(explicitExperimental.enableEnvironments).toBe(true);
    expect(explicitExperimental.managedKeys?.enableEnvironments).toMatchObject({ managed: true });

    const emptyOnStagingSvc = instanceSettingsService(db, {
      runtimeEnv: {
        PAPERCLIP_PRIMARY_HOST: "team.staging.paperclip.app",
        [MANAGED_CONFIG_ENV_KEY]: managedConfigWith({
          visibleExperimentalSettings: [],
        }),
      },
    });
    const lockedExperimental = await emptyOnStagingSvc.getExperimental();
    expect(lockedExperimental.enableChatConnectors).toBe(false);
    expect(lockedExperimental.managedKeys?.enableChatConnectors).toMatchObject({ managed: true });
    expect(lockedExperimental.enableIsolatedWorkspaces).toBe(false);
    expect(lockedExperimental.managedKeys?.enableIsolatedWorkspaces).toMatchObject({ managed: true });

    const fallbackStagingSvc = instanceSettingsService(db, {
      runtimeEnv: {
        PAPERCLIP_PRIMARY_HOST: "team.staging.paperclip.app",
        [MANAGED_CONFIG_ENV_KEY]: managedConfigWith(),
      },
    });
    const stagingExperimental = await fallbackStagingSvc.getExperimental();
    expect(stagingExperimental.enableChatConnectors).toBe(true);
    expect(stagingExperimental.managedKeys?.enableChatConnectors).toBeUndefined();
    expect(stagingExperimental.enableIsolatedWorkspaces).toBe(true);
    expect(stagingExperimental.managedKeys?.enableIsolatedWorkspaces).toBeUndefined();
  });
});
