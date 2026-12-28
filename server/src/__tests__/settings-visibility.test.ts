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
      enableRecords: true,
    },
    plugins: { autoInstall: [] },
    ...overrides,
  });
}

function makeFakeSettingsDb(storedExperimental: Record<string, unknown> = {}) {
  const row = {
    id: "settings-1",
    defaultEnvironmentId: null,
    general: {},
    experimental: { ...storedExperimental } as Record<string, unknown>,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
  const persistedExperimental: Array<Record<string, unknown>> = [];
  const db = {
    execute: async () => [],
    select: () => ({
      from: () => ({
        where: async () => [row],
      }),
    }),
    insert: vi.fn(),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        if (values.experimental && typeof values.experimental === "object") {
          row.experimental = { ...(values.experimental as Record<string, unknown>) };
          persistedExperimental.push({ ...row.experimental });
        }
        return {
          where: () => ({
            returning: async () => [{ ...row, ...values }],
          }),
        };
      },
    }),
    transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  };
  return Object.assign(db as unknown as Parameters<typeof instanceSettingsService>[0], {
    row,
    persistedExperimental,
  });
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

  it("does not reveal experimental settings based on hostname alone when visibleExperimentalSettings is omitted", () => {
    const stagingHostnameEnv = {
      PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      PAPERCLIP_PRIMARY_HOST: "team.staging.paperclip.app",
      [HIDDEN_SETTINGS_ENV_KEY]: "instance.experimental,instance.experimental.*",
    };
    expect(resolveVisibleExperimentalSettings(stagingHostnameEnv)).toEqual({ configured: false });
    const hidden = getHiddenSettings(stagingHostnameEnv);
    expect(hidden.has("instance.experimental")).toBe(true);
    expect(hidden.has("instance.experimental.enableChatConnectors")).toBe(true);
    expect(hidden.has("instance.experimental.enableManagedSandboxOnly")).toBe(true);
  });

  it("relaxes managed false feature pins strictly for explicit visibleExperimentalSettings or PAPERCLIP_VISIBLE_EXPERIMENTAL_SETTINGS", async () => {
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
    expect(explicitExperimental.enableRecords).toBe(true);
    expect(explicitExperimental.managedKeys?.enableRecords).toMatchObject({ managed: true });

    const envVisibleSvc = instanceSettingsService(db, {
      runtimeEnv: {
        [VISIBLE_EXPERIMENTAL_SETTINGS_ENV_KEY]: "enableChatConnectors",
        [MANAGED_CONFIG_ENV_KEY]: managedConfigWith(),
      },
    });
    const envVisibleExperimental = await envVisibleSvc.getExperimental();
    expect(envVisibleExperimental.enableChatConnectors).toBe(true);
    expect(envVisibleExperimental.managedKeys?.enableChatConnectors).toBeUndefined();
    expect(envVisibleExperimental.enableIsolatedWorkspaces).toBe(false);
    expect(envVisibleExperimental.managedKeys?.enableIsolatedWorkspaces).toMatchObject({ managed: true });
    expect(envVisibleExperimental.enableRecords).toBe(true);
    expect(envVisibleExperimental.managedKeys?.enableRecords).toMatchObject({ managed: true });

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

    const omittedOnStagingHostnameSvc = instanceSettingsService(db, {
      runtimeEnv: {
        PAPERCLIP_PRIMARY_HOST: "team.staging.paperclip.app",
        [MANAGED_CONFIG_ENV_KEY]: managedConfigWith(),
      },
    });
    const hostnameOnlyExperimental = await omittedOnStagingHostnameSvc.getExperimental();
    expect(hostnameOnlyExperimental.enableChatConnectors).toBe(false);
    expect(hostnameOnlyExperimental.managedKeys?.enableChatConnectors).toMatchObject({ managed: true });
    expect(hostnameOnlyExperimental.enableIsolatedWorkspaces).toBe(false);
    expect(hostnameOnlyExperimental.managedKeys?.enableIsolatedWorkspaces).toMatchObject({ managed: true });
  });

  it("preserves hidden stored experimental values when updating an unrelated visible toggle", async () => {
    const db = makeFakeSettingsDb({
      enableIsolatedWorkspaces: true,
    });
    const restrictedEnv = {
      PAPERCLIP_PRIMARY_HOST: "team.paperclip.app",
      [MANAGED_CONFIG_ENV_KEY]: managedConfigWith({
        visibleExperimentalSettings: ["enableChatConnectors"],
      }),
    };

    const svc = instanceSettingsService(db, { runtimeEnv: restrictedEnv });
    const updated = await svc.updateExperimental({ enableChatConnectors: true });

    // Returned view still enforces the managed false pin on enableIsolatedWorkspaces.
    expect(updated.experimental.enableChatConnectors).toBe(true);
    expect(updated.experimental.enableIsolatedWorkspaces).toBe(false);
    expect(updated.experimental.managedKeys?.enableIsolatedWorkspaces).toMatchObject({ managed: true });

    // Stored row must keep the tenant's original enableIsolatedWorkspaces: true untouched
    // and must not freeze unrelated managed keys like enableRecords.
    expect(db.persistedExperimental).toHaveLength(1);
    expect(db.persistedExperimental[0]).toMatchObject({
      enableChatConnectors: true,
      enableIsolatedWorkspaces: true,
    });
    expect(db.persistedExperimental[0]).not.toHaveProperty("enableRecords");
    expect(db.persistedExperimental[0]).not.toHaveProperty("managedKeys");

    // A full-GET echo that includes the enforced managed value also preserves the stored value.
    await svc.updateExperimental({
      enableChatConnectors: false,
      enableIsolatedWorkspaces: false,
    });
    expect(db.persistedExperimental[1]).toMatchObject({
      enableChatConnectors: false,
      enableIsolatedWorkspaces: true,
    });

    // Removing the managed pin restores the tenant's original saved choice.
    const unpinnedSvc = instanceSettingsService(db, {
      runtimeEnv: {
        PAPERCLIP_PRIMARY_HOST: "team.paperclip.app",
        [MANAGED_CONFIG_ENV_KEY]: managedConfigWith({
          features: {
            enableChatConnectors: false,
            enableRecords: true,
          },
          visibleExperimentalSettings: ["enableChatConnectors"],
        }),
      },
    });
    const restored = await unpinnedSvc.getExperimental();
    expect(restored.enableIsolatedWorkspaces).toBe(true);
    expect(restored.managedKeys?.enableIsolatedWorkspaces).toBeUndefined();
  });
});
