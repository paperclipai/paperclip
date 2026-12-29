import { beforeEach, describe, expect, it, vi } from "vitest";
import { plugins, type Db } from "@paperclipai/db";
import { HttpError } from "../errors.js";

const mockSecretCreate = vi.hoisted(() => vi.fn());
const mockResolveEphemeralSecret = vi.hoisted(() => vi.fn());
const mockResolveSystemSecret = vi.hoisted(() => vi.fn());

vi.mock("../services/secrets.js", () => ({
  secretService: () => ({
    create: mockSecretCreate,
    resolveSecretValueForEphemeralAccess: mockResolveEphemeralSecret,
    resolveSystemSecretValue: mockResolveSystemSecret,
  }),
}));

import {
  normalizeEnvironmentConfig,
  normalizeEnvironmentConfigForPersistence,
  normalizeEnvironmentConfigForProbe,
  parseEnvironmentDriverConfig,
} from "../services/environment-config.ts";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.ts";
import { FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY } from "../services/microsoft-foundry/environment-hydration.ts";

const azureFoundryManifestFixture: PaperclipPluginManifestV1 = {
  id: "paperclip-cloud.plugin-byoc",
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Enterprise BYOC Providers",
  description: "External BYOC sandbox provider fixture",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: ["environment.drivers.register"],
  entrypoints: { worker: "./dist/worker.js" },
  environmentDrivers: [
    {
      driverKey: "azure-foundry",
      kind: "sandbox_provider",
      displayName: "Azure Foundry (Hosted Agents & BYO AKS)",
      supportsReusableLeases: true,
      configSchema: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["computer", "sandbox"], default: "computer" },
          connectionId: { type: "string" },
          projectEndpoint: { type: "string" },
          hostedAgentName: { type: "string", default: "paperclip-foundry-runner" },
          authMode: {
            type: "string",
            enum: ["entra_service_principal", "api_key", "launcher_token"],
            default: "entra_service_principal",
          },
          tenantId: { type: "string" },
          clientId: { type: "string" },
          clientSecret: { type: "string", format: "secret-ref" },
          apiKey: { type: "string", format: "secret-ref" },
        },
      },
    },
  ],
};

function validateAzureFoundryConfigFixture(params: {
  driverKey: string;
  config: Record<string, unknown>;
}) {
  const cfg = { ...params.config };
  const resolvedConnection =
    typeof cfg.resolvedConnection === "object" && cfg.resolvedConnection !== null
      ? (cfg.resolvedConnection as Record<string, unknown>)
      : null;
  const credentialBoundByHost = resolvedConnection?.credentialBound === true;
  delete cfg.resolvedConnection;
  const authMode = typeof cfg.authMode === "string" ? cfg.authMode : "entra_service_principal";
  if (authMode === "entra_service_principal") {
    const secret = typeof cfg.clientSecret === "string" ? cfg.clientSecret.trim() : "";
    if (!secret && !credentialBoundByHost) {
      return {
        ok: false,
        errors: ["clientSecret is required for entra_service_principal authentication."],
      };
    }
  } else if (authMode === "api_key") {
    const key = typeof cfg.apiKey === "string" ? cfg.apiKey.trim() : "";
    if (!key && !credentialBoundByHost) {
      return {
        ok: false,
        errors: ["apiKey is required for api_key authentication."],
      };
    }
  }
  return {
    ok: true,
    normalizedConfig: {
      ...cfg,
      mode: typeof cfg.mode === "string" ? cfg.mode : "computer",
      hostedAgentName:
        typeof cfg.hostedAgentName === "string" && cfg.hostedAgentName.trim()
          ? cfg.hostedAgentName.trim()
          : "paperclip-foundry-runner",
      authMode,
    },
  };
}

describe("environment config helpers", () => {
  it("uses a connected tailnet within the SSH driver and requires a complete machine selection", () => {
    const config = { host: "100.64.0.1", username: "developer", remoteWorkspacePath: "/Users/developer/Paperclip", network: "tailscale",
      tailscaleConnectionId: "11111111-1111-4111-8111-111111111111", tailscaleDeviceId: "stable-device-id" };
    const normalized = normalizeEnvironmentConfig({ driver: "ssh", config });
    expect(normalized).toMatchObject(config);
    expect(parseEnvironmentDriverConfig({ driver: "ssh", config: normalized })).toMatchObject({ driver: "ssh", config });
    expect(() => normalizeEnvironmentConfig({ driver: "ssh", config: { ...config, tailscaleDeviceId: "" } })).toThrow(HttpError);
    expect(() => normalizeEnvironmentConfig({ driver: "ssh", config: { ...config, tailscaleConnectionId: undefined } })).toThrow(HttpError);
    expect(() => normalizeEnvironmentConfig({ driver: "ssh", config: { ...config, network: "direct" } })).toThrow(HttpError);
    expect(() => normalizeEnvironmentConfig({ driver: "ssh", config: { ...config, tailscaleAuthKey: "raw-token" } })).toThrow(HttpError);
  });
  it.each([undefined, true, false])("preserves SSH authentication compatibility when useHostAuth is %s", useHostAuth => {
    const config = normalizeEnvironmentConfig({ driver: "ssh", config: {
      host: "ssh.example.test", username: "fixture", remoteWorkspacePath: "/workspace",
      ...(useHostAuth !== undefined ? { useHostAuth } : {}),
    } });
    expect(config.useHostAuth).toBe(useHostAuth);
    expect(Object.hasOwn(config, "useHostAuth")).toBe(useHostAuth !== undefined);
    expect(() => normalizeEnvironmentConfig({ driver: "ssh", config: { ...config, useHostAuth: "false" } })).toThrow(HttpError);
  });

  it("normalizes SSH config into its canonical stored shape", () => {
    const config = normalizeEnvironmentConfig({
      driver: "ssh",
      config: {
        host: "ssh.example.test",
        port: "2222",
        username: "ssh-user",
        remoteWorkspacePath: "/srv/paperclip/workspace",
        privateKeySecretRef: {
          type: "secret_ref",
          secretId: "11111111-1111-1111-1111-111111111111",
          version: "latest",
        },
        knownHosts: "",
      },
    });

    expect(config).toEqual({
      host: "ssh.example.test",
      port: 2222,
      username: "ssh-user",
      remoteWorkspacePath: "/srv/paperclip/workspace",
      privateKey: null,
      privateKeySecretRef: {
        type: "secret_ref",
        secretId: "11111111-1111-1111-1111-111111111111",
        version: "latest",
      },
      knownHosts: null,
      strictHostKeyChecking: true,
    });
  });

  it("accepts a secret-backed Tailscale machine and rejects runtime socket injection", () => {
    const config = { host: "workstation", username: "developer", remoteWorkspacePath: "/workspace", network: "tailscale",
      tailscaleConnectionId: "22222222-2222-4222-8222-222222222222", tailscaleDeviceId: "fixture-device",
      tailscaleAuthKeySecretRef: { type: "secret_ref", secretId: "11111111-1111-1111-1111-111111111111", version: "latest" } };
    expect(normalizeEnvironmentConfig({ driver: "ssh", config })).toMatchObject(config);
    expect(() => normalizeEnvironmentConfig({ driver: "ssh", config: { ...config, tailscaleConnectionId: undefined, tailscaleDeviceId: undefined } })).toThrow(HttpError);
    expect(() => normalizeEnvironmentConfig({ driver: "ssh", config: { ...config, tailscaleAuthKey: "tskey-auth-fixture" } })).toThrow(HttpError);
    expect(() => normalizeEnvironmentConfig({ driver: "ssh", config: { ...config, tailscaleSocket: "/tmp/other-company" } })).toThrow(HttpError);
    expect(() => normalizeEnvironmentConfig({ driver: "ssh", config: { ...config, tailscaleAuthKeySecretRef: { ...config.tailscaleAuthKeySecretRef, version: 1 } } })).toThrow(HttpError);
  });

  it("rejects raw SSH private keys in the stored config shape", () => {
    expect(() =>
      normalizeEnvironmentConfig({
        driver: "ssh",
        config: {
          host: "ssh.example.test",
          port: "2222",
          username: "ssh-user",
          remoteWorkspacePath: "/srv/paperclip/workspace",
          privateKey: "PRIVATE KEY",
        },
      }),
    ).toThrow(HttpError);
  });

  it("rejects SSH config without an absolute remote workspace path", () => {
    expect(() =>
      normalizeEnvironmentConfig({
        driver: "ssh",
        config: {
          host: "ssh.example.test",
          username: "ssh-user",
          remoteWorkspacePath: "workspace",
        },
      }),
    ).toThrow(HttpError);

    expect(() =>
      normalizeEnvironmentConfig({
        driver: "ssh",
        config: {
          host: "ssh.example.test",
          username: "ssh-user",
          remoteWorkspacePath: "workspace",
        },
      }),
    ).toThrow("absolute");
  });

  it("parses a persisted SSH environment into a typed driver config", () => {
    const parsed = parseEnvironmentDriverConfig({
      driver: "ssh",
      config: {
        host: "ssh.example.test",
        port: 22,
        username: "ssh-user",
        remoteWorkspacePath: "/srv/paperclip/workspace",
        privateKey: null,
        privateKeySecretRef: null,
        knownHosts: null,
        strictHostKeyChecking: false,
      },
    });

    expect(parsed).toEqual({
      driver: "ssh",
      config: {
        host: "ssh.example.test",
        port: 22,
        username: "ssh-user",
        remoteWorkspacePath: "/srv/paperclip/workspace",
        privateKey: null,
        privateKeySecretRef: null,
        knownHosts: null,
        strictHostKeyChecking: false,
      },
    });
  });

  it("normalizes sandbox config into its canonical stored shape", () => {
    const config = normalizeEnvironmentConfig({
      driver: "sandbox",
      config: {
        provider: "fake",
        image: "  ubuntu:24.04  ",
      },
    });

    expect(config).toEqual({
      provider: "fake",
      image: "ubuntu:24.04",
      reuseLease: false,
    });
  });

  it("loads a strict fake sandbox config that still carries the removed streamAgentSessionOutput key and drops it", () => {
    // Session-output streaming moved from an operator flag to the capability
    // snapshot. The fake sandbox schema is `.strict()`, so an undeclared key
    // would fail validation. A saved config that still carries the removed key
    // must load, and the removed key must not reach the stored config.
    const config = normalizeEnvironmentConfig({
      driver: "sandbox",
      config: {
        provider: "fake",
        image: "ubuntu:24.04",
        streamAgentSessionOutput: true,
      },
    });

    expect(config).toEqual({
      provider: "fake",
      image: "ubuntu:24.04",
      reuseLease: false,
    });
    expect(config).not.toHaveProperty("streamAgentSessionOutput");
  });

  it("loads a plugin sandbox config that still carries the removed streamAgentSessionOutput key and drops it", () => {
    // The plugin sandbox schema uses `.catchall`, so an unknown key passes
    // through. The removed key must still drop, so no consumer reads a stale
    // operator flag.
    const config = normalizeEnvironmentConfig({
      driver: "sandbox",
      config: {
        provider: "fake-plugin",
        image: "fake:test",
        streamAgentSessionOutput: true,
      },
    });

    expect(config).not.toHaveProperty("streamAgentSessionOutput");
    expect(config).toMatchObject({ provider: "fake-plugin", image: "fake:test" });
  });

  it("parses a persisted sandbox environment into a typed driver config", () => {
    const parsed = parseEnvironmentDriverConfig({
      driver: "sandbox",
      config: {
        provider: "fake",
        image: "ubuntu:24.04",
        reuseLease: true,
      },
    });

    expect(parsed).toEqual({
      driver: "sandbox",
      config: {
        provider: "fake",
        image: "ubuntu:24.04",
        reuseLease: true,
      },
    });
  });

  it("normalizes schema-driven sandbox config into the generic plugin-backed stored shape", () => {
    const config = normalizeEnvironmentConfig({
      driver: "sandbox",
      config: {
        provider: "secure-plugin",
        template: "  base  ",
        apiKey: "22222222-2222-2222-2222-222222222222",
        timeoutMs: "450000",
      },
    });

    expect(config).toEqual({
      provider: "secure-plugin",
      template: "  base  ",
      apiKey: "22222222-2222-2222-2222-222222222222",
      timeoutMs: 450000,
      reuseLease: false,
    });
  });

  it("normalizes plugin-backed sandbox provider config without server provider changes", () => {
    const config = normalizeEnvironmentConfig({
      driver: "sandbox",
      config: {
        provider: "fake-plugin",
        image: "  fake:test  ",
        timeoutMs: "120000",
        reuseLease: true,
        customFlag: "kept",
      },
    });

    expect(config).toEqual({
      provider: "fake-plugin",
      image: "  fake:test  ",
      timeoutMs: 120000,
      reuseLease: true,
      customFlag: "kept",
    });
  });

  it("parses a persisted schema-driven sandbox environment into a typed driver config", () => {
    const parsed = parseEnvironmentDriverConfig({
      driver: "sandbox",
      config: {
        provider: "secure-plugin",
        template: "base",
        apiKey: "22222222-2222-2222-2222-222222222222",
        timeoutMs: 300000,
        reuseLease: true,
      },
    });

    expect(parsed).toEqual({
      driver: "sandbox",
      config: {
        provider: "secure-plugin",
        template: "base",
        apiKey: "22222222-2222-2222-2222-222222222222",
        timeoutMs: 300000,
        reuseLease: true,
      },
    });
  });

  it("parses a persisted plugin-backed sandbox environment into a typed driver config", () => {
    const parsed = parseEnvironmentDriverConfig({
      driver: "sandbox",
      config: {
        provider: "fake-plugin",
        image: "fake:test",
        timeoutMs: 300000,
        reuseLease: true,
      },
    });

    expect(parsed).toEqual({
      driver: "sandbox",
      config: {
        provider: "fake-plugin",
        image: "fake:test",
        timeoutMs: 300000,
        reuseLease: true,
      },
    });
  });

  it("normalizes plugin environment config into its canonical stored shape", () => {
    const config = normalizeEnvironmentConfig({
      driver: "plugin",
      config: {
        pluginKey: "acme.environments",
        driverKey: "fake-plugin",
        driverConfig: {
          template: "base",
        },
      },
    });

    expect(config).toEqual({
      pluginKey: "acme.environments",
      driverKey: "fake-plugin",
      driverConfig: {
        template: "base",
      },
    });
  });
});

describe("azure-foundry environment persistence & probe normalization (real plugin validator)", () => {
  const companyId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const pluginId = "99999999-9999-4999-8999-999999999999";
  const connId = "11111111-1111-4111-8111-111111111111";
  const grantId = "22222222-2222-4222-8222-222222222222";
  const connSecretId = "33333333-3333-4333-8333-333333333333";
  const pickerSecretId = "44444444-4444-4444-8444-444444444444";
  const tenantId = "55555555-5555-4555-8555-555555555555";
  const clientId = "66666666-6666-4666-8666-666666666666";
  const projectEndpoint = "https://contoso.services.ai.azure.com/api/projects/prod-proj";

  function makeFoundryEnvironmentDb(authMode: "entra_service_principal" | "api_key" = "entra_service_principal"): Db {
    const pluginRow = {
      id: pluginId,
      pluginKey: azureFoundryManifestFixture.id,
      packageName: "paperclip-cloud.plugin-byoc",
      version: azureFoundryManifestFixture.version,
      status: "ready",
      installOrder: 1,
      manifestJson: azureFoundryManifestFixture,
    };
    const foundryRouting =
      authMode === "entra_service_principal"
        ? {
            projectEndpoint,
            authMode: "entra_service_principal",
            tenantId,
            clientId,
          }
        : {
            projectEndpoint,
            authMode: "api_key",
          };
    const joinedConnectionRow = {
      connection: {
        id: connId,
        companyId,
        name: "Contoso Foundry",
        connectionPurpose: "ai",
        enabled: true,
        status: "active",
        healthStatus: "ok",
        config: {
          ai: {
            provider: "openai",
            method: "api_key",
            routing: {
              kind: "microsoft-foundry",
              protocol: "responses",
              auth: "bearer",
              foundry: foundryRouting,
              models: [{ id: "gpt-5.4" }],
            },
          },
        },
      },
      grant: {
        id: grantId,
        companyId,
        connectionId: connId,
        kind: "organization",
        subjectUserId: null,
        status: "active",
        credentialSecretRefs: [
          {
            secretId: connSecretId,
            configPath: "ai.credential",
            versionSelector: "latest",
          },
        ],
      },
    };

    return {
      select: () => ({
        from: (table: unknown) => {
          if (table === plugins) {
            return {
              where: () => ({
                orderBy: async () => [pluginRow],
              }),
              orderBy: async () => [pluginRow],
            };
          }
          return {
            innerJoin: () => ({
              where: async () => [joinedConnectionRow],
            }),
            where: () =>
              Object.assign(Promise.resolve([]), {
                limit: async () => [
                  {
                    id: connSecretId,
                    latestVersion: 1,
                  },
                ],
              }),
          };
        },
      }),
    } as unknown as Db;
  }

  function makeRealAzureFoundryWorkerManager(): PluginWorkerManager {
    return {
      isRunning: (id: string) => id === pluginId,
      call: vi.fn(async (_id: string, method: string, params: unknown) => {
        if (method === "environmentValidateConfig") {
          return validateAzureFoundryConfigFixture(
            params as { driverKey: string; config: Record<string, unknown> },
          );
        }
        throw new Error(`Unexpected worker call: ${method}`);
      }),
    } as unknown as PluginWorkerManager;
  }

  beforeEach(() => {
    mockSecretCreate.mockReset();
    mockResolveEphemeralSecret.mockReset();
    mockResolveSystemSecret.mockReset();
  });

  it("saves an azure-foundry environment linked to connectionId without clientSecret/apiKey and persists no duplicate secrets", async () => {
    const workerManager = makeRealAzureFoundryWorkerManager();

    const persistedEntra = await normalizeEnvironmentConfigForPersistence({
      db: makeFoundryEnvironmentDb("entra_service_principal"),
      operation: "create",
      companyId,
      environmentName: "Foundry Entra Sandbox",
      driver: "sandbox",
      secretProvider: "local_encrypted",
      actor: { userId: "user-1" },
      pluginWorkerManager: workerManager,
      config: {
        provider: "azure-foundry",
        mode: "sandbox",
        connectionId: connId,
        hostedAgentName: "paperclip-foundry-runner",
        streamRunLogs: true,
      },
    });

    expect(persistedEntra).toMatchObject({
      provider: "azure-foundry",
      mode: "sandbox",
      connectionId: connId,
      projectEndpoint,
      authMode: "entra_service_principal",
      tenantId,
      clientId,
      hostedAgentName: "paperclip-foundry-runner",
      streamRunLogs: true,
      [FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY]: "user-1",
    });
    expect(persistedEntra).not.toHaveProperty("clientSecret");
    expect(persistedEntra).not.toHaveProperty("apiKey");
    expect(persistedEntra).not.toHaveProperty("resolvedConnection");
    expect(mockSecretCreate).not.toHaveBeenCalled();

    const persistedApiKey = await normalizeEnvironmentConfigForPersistence({
      db: makeFoundryEnvironmentDb("api_key"),
      operation: "create",
      companyId,
      environmentName: "Foundry API Key Computer",
      driver: "sandbox",
      secretProvider: "local_encrypted",
      actor: { userId: "user-1" },
      pluginWorkerManager: workerManager,
      config: {
        provider: "azure-foundry",
        mode: "computer",
        connectionId: connId,
      },
    });
    expect(persistedApiKey).toMatchObject({
      provider: "azure-foundry",
      mode: "computer",
      connectionId: connId,
      projectEndpoint,
      authMode: "api_key",
      [FOUNDRY_CONNECTION_BOUND_BY_USER_ID_KEY]: "user-1",
    });
    expect(persistedApiKey).not.toHaveProperty("apiKey");
    expect(persistedApiKey).not.toHaveProperty("clientSecret");
    expect(persistedApiKey).not.toHaveProperty("resolvedConnection");
    expect(mockSecretCreate).not.toHaveBeenCalled();
  });

  it("strips client-smuggled resolvedConnection hints when connectionId is absent so missing clientSecret still fails 422", async () => {
    const workerManager = makeRealAzureFoundryWorkerManager();

    await expect(
      normalizeEnvironmentConfigForPersistence({
        db: makeFoundryEnvironmentDb("entra_service_principal"),
        operation: "create",
        companyId,
        environmentName: "Smuggled Foundry",
        driver: "sandbox",
        secretProvider: "local_encrypted",
        actor: { userId: "user-1" },
        pluginWorkerManager: workerManager,
        config: {
          provider: "azure-foundry",
          mode: "sandbox",
          projectEndpoint,
          authMode: "entra_service_principal",
          tenantId,
          clientId,
          resolvedConnection: { credentialBound: true },
        },
      }),
    ).rejects.toThrow("clientSecret is required for entra_service_principal authentication.");
  });

  it("probes and persists an unlinked azure-foundry environment submitted with a UI secret_ref binding object", async () => {
    const workerManager = makeRealAzureFoundryWorkerManager();
    mockResolveEphemeralSecret.mockResolvedValue("resolved-picker-entra-secret");

    const draftInputConfig = {
      provider: "azure-foundry",
      mode: "sandbox",
      projectEndpoint,
      hostedAgentName: "paperclip-foundry-runner",
      authMode: "entra_service_principal",
      tenantId,
      clientId,
      clientSecret: {
        type: "secret_ref" as const,
        secretId: pickerSecretId,
        version: "latest" as const,
      },
    };

    const probeConfig = await normalizeEnvironmentConfigForProbe({
      db: makeFoundryEnvironmentDb("entra_service_principal"),
      companyId,
      driver: "sandbox",
      config: draftInputConfig,
      accessContext: { actorType: "user", actorId: "user-1", actorSource: "session" },
      pluginWorkerManager: workerManager,
    });
    expect(probeConfig).toMatchObject({
      provider: "azure-foundry",
      projectEndpoint,
      authMode: "entra_service_principal",
      tenantId,
      clientId,
      clientSecret: "resolved-picker-entra-secret",
    });
    expect(mockResolveEphemeralSecret).toHaveBeenCalledWith(
      companyId,
      pickerSecretId,
      "latest",
      expect.objectContaining({
        consumerId: "environment-probe-config",
        configPath: "clientSecret",
      }),
    );

    const persisted = await normalizeEnvironmentConfigForPersistence({
      db: makeFoundryEnvironmentDb("entra_service_principal"),
      operation: "create",
      companyId,
      environmentName: "Manual SecretRef Foundry",
      driver: "sandbox",
      secretProvider: "local_encrypted",
      actor: { userId: "user-1" },
      pluginWorkerManager: workerManager,
      config: draftInputConfig,
    });
    expect(persisted.clientSecret).toBe(pickerSecretId);
    expect(mockSecretCreate).not.toHaveBeenCalled();
  });
});
