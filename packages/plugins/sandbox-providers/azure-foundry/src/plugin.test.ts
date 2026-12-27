import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AZURE_STORAGE_ENTRA_SCOPE,
  defaultEntraTokenCache,
  EntraTokenCache,
  FOUNDRY_ENTRA_SCOPE,
} from "./auth.js";
import {
  describeComputeTopology,
  parseAzureFoundryDriverConfig,
  validateAzureFoundryDriverConfig,
} from "./config.js";
import {
  buildFoundryDeleteSessionUrl,
  buildFoundryGetSessionUrl,
  buildFoundryInvocationsUrl,
  buildFoundryInvocationsWsUrl,
  buildFoundrySessionId,
  buildFoundryStopSessionUrl,
} from "./foundry-client.js";
import manifest from "./manifest.js";
import plugin from "./plugin.js";
import {
  assertNoReservedFoundryEnvPrefixes,
  buildHostedAgentVersionPayload,
  parseDeployArgs,
  redactHostedAgentPayloadForDisplay,
} from "../scripts/deploy-foundry-runner.mjs";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await plugin.definition.onShutdown?.();
  defaultEntraTokenCache.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("@paperclipai/plugin-azure-foundry config & wire contracts", () => {
  it("rejects unexpanded connectionId-only configs and validates host-resolved connection fields", () => {
    const unexpanded = parseAzureFoundryDriverConfig({
      mode: "computer",
      connectionId: "11111111-1111-4111-8111-111111111111",
      hostedAgentName: "paperclip-foundry-runner",
    });
    expect(validateAzureFoundryDriverConfig(unexpanded)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("projectEndpoint is required"),
        expect.stringContaining("tenantId is required"),
        expect.stringContaining("clientId is required"),
        expect.stringContaining("clientSecret is required"),
      ]),
    );

    const expanded = parseAzureFoundryDriverConfig({
      mode: "computer",
      connectionId: "11111111-1111-4111-8111-111111111111",
      projectEndpoint: "",
      hostedAgentName: "",
      tenantId: "   ",
      clientId: "",
      clientSecret: "",
      resolvedConnection: {
        projectEndpoint: "https://myacct.services.ai.azure.com/api/projects/myproj",
        hostedAgentName: "paperclip-foundry-runner",
        tenantId: "11111111-1111-4111-8111-111111111111",
        clientId: "22222222-2222-4222-8222-222222222222",
        clientSecret: "secret-from-connection",
      },
    });
    expect(expanded.projectEndpoint).toBe("https://myacct.services.ai.azure.com/api/projects/myproj");
    expect(expanded.clientSecret).toBe("secret-from-connection");
    expect(validateAzureFoundryDriverConfig(expanded)).toEqual([]);
  });

  it("restricts custom entraTokenEndpoint to official Microsoft Entra login hosts over HTTPS", async () => {
    const evilConfig = parseAzureFoundryDriverConfig({
      projectEndpoint: "https://myacct.services.ai.azure.com/api/projects/myproj",
      tenantId: "11111111-1111-4111-8111-111111111111",
      clientId: "22222222-2222-4222-8222-222222222222",
      clientSecret: "sec-123",
      entraTokenEndpoint: "https://evil.example.com/oauth2/v2.0/token",
    });
    expect(validateAzureFoundryDriverConfig(evilConfig)).toEqual([
      expect.stringContaining("entraTokenEndpoint must be an https:// URL on an official Microsoft Entra login host"),
    ]);

    const cache = new EntraTokenCache({
      fetchFn: vi.fn() as unknown as typeof fetch,
    });
    await expect(cache.getAccessToken(evilConfig, FOUNDRY_ENTRA_SCOPE)).rejects.toThrow(
      /Refusing non-Entra token endpoint/,
    );

    const usGovConfig = parseAzureFoundryDriverConfig({
      projectEndpoint: "https://myacct.services.ai.azure.com/api/projects/myproj",
      tenantId: "11111111-1111-4111-8111-111111111111",
      clientId: "22222222-2222-4222-8222-222222222222",
      clientSecret: "sec-123",
      entraTokenEndpoint: "https://login.microsoftonline.us/11111111-1111-4111-8111-111111111111/oauth2/v2.0/token",
    });
    expect(validateAzureFoundryDriverConfig(usGovConfig)).toEqual([]);
  });

  it("enforces required credentials per authMode and rejects non-Foundry endpoints unless allowLoopbackHttpForTest is true", () => {
    const missingEntraSecret = parseAzureFoundryDriverConfig({
      projectEndpoint: "https://myacct.services.ai.azure.com/api/projects/myproj",
      authMode: "entra_service_principal",
      tenantId: "11111111-1111-4111-8111-111111111111",
      clientId: "22222222-2222-4222-8222-222222222222",
    });
    expect(validateAzureFoundryDriverConfig(missingEntraSecret)).toEqual([
      "clientSecret is required for entra_service_principal authentication.",
    ]);

    const missingLauncherSecret = parseAzureFoundryDriverConfig({
      projectEndpoint: "http://127.0.0.1:8088/api/projects/demo",
      authMode: "launcher_token",
      allowLoopbackHttpForTest: true,
    });
    expect(validateAzureFoundryDriverConfig(missingLauncherSecret)).toEqual([
      "launcherSecret is required when authMode is launcher_token.",
    ]);

    const badEndpoint = parseAzureFoundryDriverConfig({
      projectEndpoint: "http://127.0.0.1:8088/api/projects/demo",
      authMode: "launcher_token",
      launcherSecret: "sec-123",
    });
    expect(validateAzureFoundryDriverConfig(badEndpoint)).toEqual(
      expect.arrayContaining([expect.stringContaining("projectEndpoint")]),
    );

    const allowed = parseAzureFoundryDriverConfig({
      projectEndpoint: "http://127.0.0.1:8088/api/projects/demo",
      authMode: "launcher_token",
      launcherSecret: "sec-123",
      allowLoopbackHttpForTest: true,
    });
    expect(validateAzureFoundryDriverConfig(allowed)).toEqual([]);
  });

  it("enforces agent_session_id in query string and builds get/stop/delete session URLs without preview :exec", () => {
    const cfg = parseAzureFoundryDriverConfig({
      projectEndpoint: "https://myacct.services.ai.azure.com/api/projects/myproj",
      hostedAgentName: "paperclip-foundry-runner",
      tenantId: "11111111-1111-4111-8111-111111111111",
      clientId: "22222222-2222-4222-8222-222222222222",
      clientSecret: "sec",
    });

    const invUrl = buildFoundryInvocationsUrl(cfg, "pc-agent-abc");
    const parsed = new URL(invUrl);
    expect(parsed.pathname).toBe(
      "/api/projects/myproj/agents/paperclip-foundry-runner/endpoint/protocols/invocations",
    );
    expect(parsed.searchParams.get("api-version")).toBe("v1");
    expect(parsed.searchParams.get("agent_session_id")).toBe("pc-agent-abc");
    expect(invUrl).not.toContain(":exec");

    const wsUrl = buildFoundryInvocationsWsUrl(cfg, "pc-agent-abc");
    expect(wsUrl).toBe(
      "wss://myacct.services.ai.azure.com/api/projects/myproj/agents/paperclip-foundry-runner/endpoint/protocols/invocations_ws?api-version=v1&agent_session_id=pc-agent-abc",
    );

    const getUrl = buildFoundryGetSessionUrl(cfg, "pc-task-42");
    expect(getUrl).toBe(
      "https://myacct.services.ai.azure.com/api/projects/myproj/agents/paperclip-foundry-runner/endpoint/sessions/pc-task-42?api-version=v1",
    );

    const stopUrl = buildFoundryStopSessionUrl(cfg, "pc-task-42");
    expect(stopUrl).toBe(
      "https://myacct.services.ai.azure.com/api/projects/myproj/agents/paperclip-foundry-runner/endpoint/sessions/pc-task-42:stop?api-version=v1",
    );

    const delUrl = buildFoundryDeleteSessionUrl(cfg, "pc-task-42");
    expect(delUrl).toBe(getUrl);
  });

  it("maps computer mode to pc-agent-<agentId> and sandbox mode to pc-task-<runId> for per-run microVM isolation", () => {
    expect(
      buildFoundrySessionId({
        mode: "computer",
        agentId: "Agent-123",
        issueId: "issue-999",
        runId: "run-1",
        environmentId: "env-1",
      }),
    ).toBe("pc-agent-agent-123");

    expect(
      buildFoundrySessionId({
        mode: "sandbox",
        agentId: "Agent-123",
        issueId: "issue-999",
        runId: "Run-Alpha-1",
        environmentId: "env-1",
      }),
    ).toBe("pc-task-run-alpha-1");

    expect(
      buildFoundrySessionId({
        mode: "sandbox",
        agentId: "Agent-123",
        issueId: "issue-999",
        environmentId: "env-1",
      }),
    ).toBe("pc-task-issue-999");
  });

  it("reports Serverless vs BYO-AKS KataVmIsolation topology badges", () => {
    expect(describeComputeTopology({})).toEqual({
      kind: "foundry_serverless_microvm",
      badge: "Serverless Foundry Managed MicroVMs",
      clusterName: null,
    });
    expect(
      describeComputeTopology({
        aksResourceId:
          "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg-ai/providers/Microsoft.ContainerService/managedClusters/aks-kata-1",
      }),
    ).toEqual({
      kind: "byo_aks_kata_vm",
      badge: "Running on your AKS cluster (KataVmIsolation)",
      clusterName: "aks-kata-1",
    });
  });

  it("hardens deploy-foundry-runner.mjs auth defaults, enforces --launcher-secret-out handoff, rejects reserved prefixes, and redacts secrets on dry-run", async () => {
    expect(() =>
      assertNoReservedFoundryEnvPrefixes({ PAPERCLIP_LAUNCHER_ADDR: "0.0.0.0:8088" }),
    ).not.toThrow();
    expect(() =>
      assertNoReservedFoundryEnvPrefixes({ FOUNDRY_DEBUG: "1" }),
    ).toThrow(/FOUNDRY_ or AGENT_/);
    expect(() =>
      assertNoReservedFoundryEnvPrefixes({ AGENT_NAME: "foo" }),
    ).toThrow(/FOUNDRY_ or AGENT_/);

    const tmp = await makeTempDir("foundry-deploy-secret-");
    const secretOutPath = path.join(tmp, "launcher.secret");

    const prevSecret = process.env.PAPERCLIP_LAUNCHER_SECRET;
    const prevTrust = process.env.PAPERCLIP_TRUST_FOUNDRY_HEADERS;
    delete process.env.PAPERCLIP_LAUNCHER_SECRET;
    delete process.env.PAPERCLIP_TRUST_FOUNDRY_HEADERS;
    try {
      const dryRunArgs = parseDeployArgs([
        "--acr",
        "myacr.azurecr.io",
        "--project-endpoint",
        "https://myacct.services.ai.azure.com/api/projects/myproj",
        "--dry-run",
      ]);
      expect(dryRunArgs.trustFoundryHeaders).toBe("false");
      expect(dryRunArgs.generatedLauncherSecret).toBe(false);
      expect(dryRunArgs.launcherSecret).toBe("<REQUIRED_AT_DEPLOY>");

      const payload = buildHostedAgentVersionPayload(dryRunArgs);
      expect(payload.definition.kind).toBe("hosted");
      expect(payload.definition.environment_variables.PAPERCLIP_TRUST_FOUNDRY_HEADERS).toBe("false");
      expect(payload.definition.environment_variables.PAPERCLIP_LAUNCHER_SECRET).toBe(
        "<REQUIRED_AT_DEPLOY>",
      );

      const redacted = redactHostedAgentPayloadForDisplay({
        description: "test",
        definition: payload.definition,
      });
      expect(redacted.definition.environment_variables.PAPERCLIP_LAUNCHER_SECRET).toBe("[REDACTED]");

      expect(() =>
        parseDeployArgs([
          "--acr",
          "myacr.azurecr.io",
          "--project-endpoint",
          "https://myacct.services.ai.azure.com/api/projects/myproj",
        ]),
      ).toThrow(/Missing launcher secret/);

      const outArgs = parseDeployArgs([
        "--acr",
        "myacr.azurecr.io",
        "--project-endpoint",
        "https://myacct.services.ai.azure.com/api/projects/myproj",
        "--launcher-secret-out",
        secretOutPath,
      ]);
      expect(outArgs.generatedLauncherSecret).toBe(true);
      expect(outArgs.launcherSecret).toMatch(/^[0-9a-f]{64}$/);
      const writtenSecret = (await fs.readFile(secretOutPath, "utf8")).trim();
      expect(writtenSecret).toBe(outArgs.launcherSecret);
      const st = await fs.stat(secretOutPath);
      expect(st.mode & 0o777).toBe(0o600);
    } finally {
      if (prevSecret !== undefined) process.env.PAPERCLIP_LAUNCHER_SECRET = prevSecret;
      if (prevTrust !== undefined) process.env.PAPERCLIP_TRUST_FOUNDRY_HEADERS = prevTrust;
    }
  });

  it("declares a valid Paperclip sandbox provider manifest with no dead fields or task stubs", () => {
    expect(manifest.id).toBe("paperclip.azure-foundry-sandbox-provider");
    const driver = manifest.environmentDrivers?.[0];
    expect(driver?.driverKey).toBe("azure-foundry");
    expect(driver?.supportsReusableLeases).toBe(true);
    expect((driver as { creationOperationVersion?: unknown } | undefined)?.creationOperationVersion).toBeUndefined();
    expect(driver?.sandboxCapabilities?.runnerWebSocketIngress).toBe(false);
    expect((driver?.configSchema as { properties?: Record<string, unknown> })?.properties?.idleTimeoutSeconds).toBeUndefined();
    expect(plugin.definition.onEnvironmentTask).toBeUndefined();
  });

  it("allows connectionId-linked persistence validation without duplicating clientSecret/apiKey while failing closed on unverified or runtime unhydrated configs", async () => {
    const connId = "11111111-1111-4111-8111-111111111111";
    const tenantId = "22222222-2222-4222-8222-222222222222";
    const clientId = "33333333-3333-4333-8333-333333333333";
    const secretId = "44444444-4444-4444-8444-444444444444";
    const projectEndpoint = "https://myacct.services.ai.azure.com/api/projects/myproj";

    // 1. Host-verified persistence validation (resolvedConnection.credentialBound === true) succeeds
    //    for both entra_service_principal and api_key without persisting clientSecret / apiKey.
    const entraPersistedVal = await plugin.definition.onEnvironmentValidateConfig!({
      driverKey: "azure-foundry",
      config: {
        mode: "sandbox",
        connectionId: connId,
        projectEndpoint,
        hostedAgentName: "paperclip-foundry-runner",
        authMode: "entra_service_principal",
        tenantId,
        clientId,
        resolvedConnection: { credentialBound: true },
      },
    });
    expect(entraPersistedVal.ok).toBe(true);
    expect(entraPersistedVal.normalizedConfig).toBeDefined();
    expect(entraPersistedVal.normalizedConfig).not.toHaveProperty("clientSecret");
    expect(entraPersistedVal.normalizedConfig).not.toHaveProperty("apiKey");
    expect(entraPersistedVal.normalizedConfig).not.toHaveProperty("resolvedConnection");
    expect(entraPersistedVal.normalizedConfig?.connectionId).toBe(connId);

    const apiKeyPersistedVal = await plugin.definition.onEnvironmentValidateConfig!({
      driverKey: "azure-foundry",
      config: {
        mode: "computer",
        connectionId: connId,
        projectEndpoint,
        hostedAgentName: "paperclip-foundry-runner",
        authMode: "api_key",
        resolvedConnection: { credentialBound: true },
      },
    });
    expect(apiKeyPersistedVal.ok).toBe(true);
    expect(apiKeyPersistedVal.normalizedConfig).not.toHaveProperty("apiKey");
    expect(apiKeyPersistedVal.normalizedConfig).not.toHaveProperty("clientSecret");

    // 2. Without host-verified resolvedConnection.credentialBound, omitting clientSecret still fails validation!
    const unverifiedVal = await plugin.definition.onEnvironmentValidateConfig!({
      driverKey: "azure-foundry",
      config: {
        mode: "sandbox",
        connectionId: connId,
        projectEndpoint,
        hostedAgentName: "paperclip-foundry-runner",
        authMode: "entra_service_principal",
        tenantId,
        clientId,
      },
    });
    expect(unverifiedVal.ok).toBe(false);
    expect(unverifiedVal.errors).toContain(
      "clientSecret is required for entra_service_principal authentication.",
    );

    // 3. Direct secret_ref binding objects on secret-ref fields canonicalize to bare UUIDs (and pinned versions reject).
    const secretRefVal = await plugin.definition.onEnvironmentValidateConfig!({
      driverKey: "azure-foundry",
      config: {
        mode: "sandbox",
        projectEndpoint,
        authMode: "entra_service_principal",
        tenantId,
        clientId,
        clientSecret: { type: "secret_ref", secretId, version: "latest" },
      },
    });
    expect(secretRefVal.ok).toBe(true);
    expect(secretRefVal.normalizedConfig?.clientSecret).toBe(secretId);

    const pinnedRefVal = await plugin.definition.onEnvironmentValidateConfig!({
      driverKey: "azure-foundry",
      config: {
        mode: "sandbox",
        projectEndpoint,
        authMode: "entra_service_principal",
        tenantId,
        clientId,
        clientSecret: { type: "secret_ref", secretId, version: 2 },
      },
    });
    expect(pinnedRefVal.ok).toBe(false);
    expect(pinnedRefVal.errors?.[0]).toMatch(/pins version 2/);

    // 4. Runtime probe & lease acquisition fail closed if connection credentials were not hydrated!
    const unhydratedRuntimeCfg = entraPersistedVal.normalizedConfig!;
    const unhydratedProbe = await plugin.definition.onEnvironmentProbe!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      config: unhydratedRuntimeCfg,
    });
    expect(unhydratedProbe.ok).toBe(false);
    expect(unhydratedProbe.summary).toContain(
      "clientSecret is required for entra_service_principal authentication.",
    );

    await expect(
      plugin.definition.onEnvironmentAcquireLease!({
        driverKey: "azure-foundry",
        companyId: "comp-1",
        environmentId: "env-1",
        runId: "run-1",
        config: unhydratedRuntimeCfg,
      }),
    ).rejects.toThrow(/clientSecret|incomplete/);

    await expect(
      plugin.definition.onEnvironmentAcquireLease!({
        driverKey: "azure-foundry",
        companyId: "comp-1",
        environmentId: "env-1",
        runId: "run-2",
        config: apiKeyPersistedVal.normalizedConfig!,
      }),
    ).rejects.toThrow(/apiKey is required/);
  });
});

describe("EntraTokenCache (0ms hot path & dual Foundry + Storage scopes)", () => {
  it("caches tokens per scope, deduplicates concurrent calls, and refreshes proactively without blocking", async () => {
    let clockMs = 1_700_000_000_000;
    let callCount = 0;
    const seenScopes: string[] = [];

    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      const bodyStr = String(init?.body ?? "");
      const params = new URLSearchParams(bodyStr);
      const scope = params.get("scope") ?? "";
      seenScopes.push(scope);
      return new Response(
        JSON.stringify({
          access_token: `tok-${scope}-${callCount}`,
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const cache = new EntraTokenCache({
      fetchFn: mockFetch as unknown as typeof fetch,
      nowMs: () => clockMs,
    });

    const creds = {
      tenantId: "11111111-1111-4111-8111-111111111111",
      clientId: "22222222-2222-4222-8222-222222222222",
      clientSecret: "super-secret",
    };

    const [t1, t2] = await Promise.all([
      cache.getAccessToken(creds, FOUNDRY_ENTRA_SCOPE),
      cache.getAccessToken(creds, FOUNDRY_ENTRA_SCOPE),
    ]);
    expect(t1).toBe(t2);
    expect(callCount).toBe(1);

    const storageTok = await cache.getAccessToken(creds, AZURE_STORAGE_ENTRA_SCOPE);
    expect(storageTok).toContain(AZURE_STORAGE_ENTRA_SCOPE);
    expect(callCount).toBe(2);

    clockMs += 56 * 60 * 1000;
    const hotTurnToken = await cache.getAccessToken(creds, FOUNDRY_ENTRA_SCOPE);
    expect(hotTurnToken).toBe(t1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(callCount).toBe(3);

    const refreshedToken = await cache.getAccessToken(creds, FOUNDRY_ENTRA_SCOPE);
    expect(refreshedToken).toBe(`tok-${FOUNDRY_ENTRA_SCOPE}-3`);
    expect(callCount).toBe(3);
    expect(seenScopes).toEqual([FOUNDRY_ENTRA_SCOPE, AZURE_STORAGE_ENTRA_SCOPE, FOUNDRY_ENTRA_SCOPE]);
  });
});

describe("Plugin lifecycle, non-waking inspect, probe cleanup, and deferred post-snapshot stop", () => {
  it("isolates sandbox sessions by runId, stops probe sessions, inspects via non-waking GET, and stops on release", async () => {
    const calls: Array<{ method: string; url: string; body: string; auth?: string }> = [];
    let snapshotStarted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = String(url);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : "";
        const headers = new Headers(init?.headers);
        calls.push({ method, url: urlStr, body, auth: headers.get("Authorization") ?? undefined });

        if (urlStr.includes("/oauth2/v2.0/token")) {
          const params = new URLSearchParams(body);
          const scope = params.get("scope") ?? "";
          return new Response(JSON.stringify({ access_token: `entra-${scope}`, expires_in: 3600 }), {
            status: 200,
          });
        }
        if (urlStr.includes(":stop")) {
          return new Response(null, { status: 204 });
        }
        if (method === "GET" && urlStr.includes("/endpoint/sessions/")) {
          if (urlStr.includes("pc-task-missing")) {
            return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
          }
          return new Response(JSON.stringify({ id: "pc-task-run-99", status: "idle" }), { status: 200 });
        }
        if (method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        const parsed = JSON.parse(body) as { op: string; launcherToken?: string };
        if (parsed.op === "describe") {
          return new Response(
            JSON.stringify({
              ok: true,
              op: "describe",
              result: {
                mode: "paperclip-foundry-runner",
                protocolVersion: 1,
                homeDir: "/home/session",
                hydrated: true,
                arch: "amd64",
                os: "linux",
                uptimeMs: 12,
                computeBackend: "byo_aks_kata_vm",
              },
            }),
            { status: 200 },
          );
        }
        if (parsed.op === "trigger_async_snapshot") {
          snapshotStarted = true;
          return new Response(
            JSON.stringify({ ok: true, op: "trigger_async_snapshot", accepted: true }),
            { status: 202 },
          );
        }
        if (parsed.op === "snapshot_status") {
          return new Response(
            JSON.stringify({
              ok: true,
              op: "snapshot_status",
              result: snapshotStarted ? { state: "completed" } : null,
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );

    const config = {
      mode: "sandbox",
      projectEndpoint: "https://acct.services.ai.azure.com/api/projects/proj",
      hostedAgentName: "paperclip-foundry-runner",
      authMode: "entra_service_principal",
      tenantId: "11111111-1111-4111-8111-111111111111",
      clientId: "22222222-2222-4222-8222-222222222222",
      clientSecret: "sec-123",
      launcherSecret: "in-body-secret-xyz",
      aksResourceId:
        "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/aks-1",
      blobSnapshotEnabled: true,
      blobContainerUrl: "https://myblob.blob.core.windows.net/paperclip-home-snapshots",
    };

    const probeRes = await plugin.definition.onEnvironmentProbe!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-probe-1234",
      config,
    });
    expect(probeRes.ok).toBe(true);
    expect(
      calls.some((c) => c.method === "POST" && c.url.includes("/sessions/pc-probe-env-probe-12:stop?api-version=v1")),
    ).toBe(true);

    const lease = await plugin.definition.onEnvironmentAcquireLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      runId: "run-99",
      issueId: "issue-77",
      config,
    });
    expect(lease.providerLeaseId).toBe("pc-task-run-99");
    expect(lease.metadata?.homeDir).toBe("/home/session");
    expect(lease.metadata?.computeBackend).toBe("byo_aks_kata_vm");
    const acquireCall = calls.find((c) => c.url.includes("agent_session_id=pc-task-run-99"));
    const acquireBody = JSON.parse(acquireCall!.body) as {
      launcherToken?: string;
      launcherSignature?: string;
      restore?: { bearerToken?: string };
    };
    expect(acquireBody.launcherToken).toBeUndefined();
    expect(acquireBody.launcherSignature).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(acquireCall!.body).not.toContain("in-body-secret-xyz");
    expect(acquireBody.restore?.bearerToken).toBe(`entra-${AZURE_STORAGE_ENTRA_SCOPE}`);

    // Workload exec carries HMAC signature and ZERO restore credentials or plaintext secret!
    await plugin.definition.onEnvironmentExecute!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      lease,
      command: "echo",
      args: ["ok"],
      config,
    });
    const execCall = calls.find((c) => c.body.includes('"op":"exec"'));
    expect(execCall).toBeDefined();
    expect(execCall!.body).not.toContain("in-body-secret-xyz");
    expect(JSON.parse(execCall!.body).restore).toBeUndefined();

    const callsBeforeInspect = calls.length;
    const activeObs = await plugin.definition.onEnvironmentInspectLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      providerLeaseId: "pc-task-run-99",
      config,
    });
    expect(activeObs.state).toBe("active");
    const missingObs = await plugin.definition.onEnvironmentInspectLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      providerLeaseId: "pc-task-missing",
      config,
    });
    expect(missingObs.state).toBe("destroyed");
    const inspectCalls = calls.slice(callsBeforeInspect);
    expect(inspectCalls.every((c) => c.method === "GET" && c.url.includes("/endpoint/sessions/"))).toBe(true);
    expect(inspectCalls.some((c) => c.url.includes("/invocations"))).toBe(false);

    const releaseReceipt = await plugin.definition.onEnvironmentReleaseLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      providerLeaseId: lease.providerLeaseId,
      config,
    });
    expect(releaseReceipt).toEqual({
      providerLeaseId: "pc-task-run-99",
      state: "stopped",
    });
    const snapCall = calls.find((c) => c.body.includes("trigger_async_snapshot"));
    expect(snapCall?.url).toContain("agent_session_id=pc-task-run-99");
    expect(snapCall?.body).toContain(`entra-${AZURE_STORAGE_ENTRA_SCOPE}`);
    const stopCall = calls.find((c) => c.url.includes("/sessions/pc-task-run-99:stop?api-version=v1"));
    expect(stopCall?.method).toBe("POST");

    await plugin.definition.onEnvironmentDestroyLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      providerLeaseId: lease.providerLeaseId,
      config,
    });
    const deleteCall = calls.find(
      (c) => c.method === "DELETE" && c.url.includes("/sessions/pc-task-run-99?api-version=v1"),
    );
    expect(deleteCall).toBeDefined();
    expect(calls.some((c) => c.url.includes(":exec"))).toBe(false);
  });

  it("uses the full config.timeoutMs budget for cold-boot Blob restore describe on acquire and resume", async () => {
    const seenTimeoutBudgets: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args: Parameters<typeof setTimeout>) => {
      const ms = args[1];
      if (typeof ms === "number") {
        seenTimeoutBudgets.push(ms);
      }
      return origSetTimeout(...args);
    }) as typeof setTimeout);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ok: true,
            op: "describe",
            result: {
              mode: "paperclip-foundry-runner",
              protocolVersion: 1,
              homeDir: "/home/session",
              hydrated: true,
              arch: "amd64",
              os: "linux",
              uptimeMs: 5,
              computeBackend: "foundry_serverless_microvm",
            },
          }),
          { status: 200 },
        )),
    );

    const blobCfg = {
      mode: "computer",
      projectEndpoint: "http://127.0.0.1:8088/api/projects/test",
      hostedAgentName: "paperclip-foundry-runner",
      authMode: "launcher_token",
      launcherSecret: "sec-1",
      allowLoopbackHttpForTest: true,
      blobSnapshotEnabled: true,
      blobContainerUrl: "http://127.0.0.1:10000/paperclip-home-snapshots",
      timeoutMs: 240_000,
    };

    await plugin.definition.onEnvironmentAcquireLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      runId: "run-restore-1",
      agentId: "restore-agent",
      config: blobCfg,
    });
    expect(seenTimeoutBudgets).toContain(240_000);

    seenTimeoutBudgets.length = 0;
    await plugin.definition.onEnvironmentResumeLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      runId: "run-restore-2",
      providerLeaseId: "pc-agent-restore-agent",
      config: blobCfg,
    });
    expect(seenTimeoutBudgets).toContain(240_000);
  });
});
