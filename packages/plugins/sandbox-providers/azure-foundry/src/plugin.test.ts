import { execFileSync } from "node:child_process";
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
  assertConfinedSandboxPath,
  performFoundrySyncIn,
  performFoundrySyncOut,
  validateHostTarArchive,
} from "./file-sync.js";
import {
  buildFoundryDeleteSessionUrl,
  buildFoundryInvocationsUrl,
  buildFoundryInvocationsWsUrl,
  buildFoundrySessionId,
  buildFoundryStopSessionUrl,
  createFoundryClient,
} from "./foundry-client.js";
import manifest from "./manifest.js";
import plugin from "./plugin.js";
import {
  assertNoReservedFoundryEnvPrefixes,
  buildHostedAgentVersionPayload,
} from "../scripts/deploy-foundry-runner.mjs";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  defaultEntraTokenCache.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("@paperclipai/plugin-azure-foundry config & wire contracts", () => {
  it("validates linked connectionId configs without duplicating credentials", () => {
    const cfg = parseAzureFoundryDriverConfig({
      mode: "computer",
      connectionId: "11111111-1111-4111-8111-111111111111",
      hostedAgentName: "paperclip-foundry-runner",
    });
    expect(validateAzureFoundryDriverConfig(cfg)).toEqual([]);
  });

  it("rejects non-Foundry endpoints unless allowLoopbackHttpForTest is true", () => {
    const bad = parseAzureFoundryDriverConfig({
      projectEndpoint: "http://127.0.0.1:8088/api/projects/demo",
      authMode: "launcher_token",
    });
    expect(validateAzureFoundryDriverConfig(bad)).toEqual(
      expect.arrayContaining([expect.stringContaining("projectEndpoint")]),
    );

    const allowed = parseAzureFoundryDriverConfig({
      projectEndpoint: "http://127.0.0.1:8088/api/projects/demo",
      authMode: "launcher_token",
      allowLoopbackHttpForTest: true,
    });
    expect(validateAzureFoundryDriverConfig(allowed)).toEqual([]);
  });

  it("enforces agent_session_id in query string and never calls preview :exec", () => {
    const cfg = parseAzureFoundryDriverConfig({
      projectEndpoint: "https://myacct.services.ai.azure.com/api/projects/myproj",
      hostedAgentName: "paperclip-foundry-runner",
      tenantId: "11111111-1111-4111-8111-111111111111",
      clientId: "22222222-2222-4222-8222-222222222222",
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

    const stopUrl = buildFoundryStopSessionUrl(cfg, "pc-task-42");
    expect(stopUrl).toBe(
      "https://myacct.services.ai.azure.com/api/projects/myproj/agents/paperclip-foundry-runner/endpoint/sessions/pc-task-42:stop?api-version=v1",
    );

    const delUrl = buildFoundryDeleteSessionUrl(cfg, "pc-task-42");
    expect(delUrl).toBe(
      "https://myacct.services.ai.azure.com/api/projects/myproj/agents/paperclip-foundry-runner/endpoint/sessions/pc-task-42?api-version=v1",
    );
  });

  it("maps computer mode to pc-agent-<id> and sandbox mode to pc-task-<id>", () => {
    expect(
      buildFoundrySessionId({
        mode: "computer",
        agentId: "Agent-123",
        issueId: "issue-999",
        environmentId: "env-1",
      }),
    ).toBe("pc-agent-agent-123");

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

  it("rejects FOUNDRY_ and AGENT_ env prefixes in deploy-foundry-runner.mjs", () => {
    expect(() =>
      assertNoReservedFoundryEnvPrefixes({ PAPERCLIP_LAUNCHER_ADDR: "0.0.0.0:8088" }),
    ).not.toThrow();
    expect(() =>
      assertNoReservedFoundryEnvPrefixes({ FOUNDRY_DEBUG: "1" }),
    ).toThrow(/FOUNDRY_ or AGENT_/);
    expect(() =>
      assertNoReservedFoundryEnvPrefixes({ AGENT_NAME: "foo" }),
    ).toThrow(/FOUNDRY_ or AGENT_/);

    const payload = buildHostedAgentVersionPayload({
      acr: "myacr.azurecr.io",
      agentName: "paperclip-foundry-runner",
      imageTag: "v1",
      cpu: "2",
      memory: "4Gi",
      launcherSecret: "sec",
      trustFoundryHeaders: "true",
    });
    expect(payload.definition.kind).toBe("hosted");
    expect(payload.definition.container_protocol_versions).toEqual([
      { protocol: "invocations", version: "1.0.0" },
    ]);
  });

  it("declares a valid Paperclip sandbox provider manifest", () => {
    expect(manifest.id).toBe("paperclip.azure-foundry-sandbox-provider");
    expect(manifest.environmentDrivers?.[0]?.driverKey).toBe("azure-foundry");
    expect(manifest.environmentDrivers?.[0]?.supportsReusableLeases).toBe(true);
    expect(manifest.environmentDrivers?.[0]?.sandboxCapabilities?.runnerWebSocketIngress).toBe(false);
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

    // Concurrent calls deduplicate to 1 HTTP call.
    const [t1, t2] = await Promise.all([
      cache.getAccessToken(creds, FOUNDRY_ENTRA_SCOPE),
      cache.getAccessToken(creds, FOUNDRY_ENTRA_SCOPE),
    ]);
    expect(t1).toBe(t2);
    expect(callCount).toBe(1);

    // Storage scope caches independently.
    const storageTok = await cache.getAccessToken(creds, AZURE_STORAGE_ENTRA_SCOPE);
    expect(storageTok).toContain(AZURE_STORAGE_ENTRA_SCOPE);
    expect(callCount).toBe(2);

    // Advance into proactive refresh margin (56 min -> 4 min left < 5 min margin):
    // returns current token immediately (0ms) and triggers 1 background refresh.
    clockMs += 56 * 60 * 1000;
    const hotTurnToken = await cache.getAccessToken(creds, FOUNDRY_ENTRA_SCOPE);
    expect(hotTurnToken).toBe(t1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(callCount).toBe(3);

    // Subsequent call gets the refreshed token with 0 network calls.
    const refreshedToken = await cache.getAccessToken(creds, FOUNDRY_ENTRA_SCOPE);
    expect(refreshedToken).toBe(`tok-${FOUNDRY_ENTRA_SCOPE}-3`);
    expect(callCount).toBe(3);
    expect(seenScopes).toEqual([FOUNDRY_ENTRA_SCOPE, AZURE_STORAGE_ENTRA_SCOPE, FOUNDRY_ENTRA_SCOPE]);
  });
});

describe("Plugin lifecycle, sandbox stop/delete, and file-sync boundary checks", () => {
  it("passes ?agent_session_id=, fires async snapshot + :stop on sandbox release, and DELETE on destroy", async () => {
    const calls: Array<{ method: string; url: string; body: string; auth?: string }> = [];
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
        if (method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        const parsed = JSON.parse(body) as { op: string; payload?: Record<string, unknown> };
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
          return new Response(
            JSON.stringify({ ok: true, op: "trigger_async_snapshot", accepted: true }),
            { status: 202 },
          );
        }
        if (parsed.op === "runner_task") {
          return new Response(
            JSON.stringify({
              ok: true,
              op: "runner_task",
              result: { kind: "accepted", taskId: parsed.payload?.taskId },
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
      aksResourceId:
        "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/rg/providers/Microsoft.ContainerService/managedClusters/aks-1",
      blobSnapshotEnabled: true,
      blobContainerUrl: "https://myblob.blob.core.windows.net/paperclip-home-snapshots",
    };

    const lease = await plugin.definition.onEnvironmentAcquireLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      runId: "run-99",
      issueId: "issue-77",
      config,
    });
    expect(lease.providerLeaseId).toBe("pc-task-issue-77");
    expect(lease.metadata?.homeDir).toBe("/home/session");
    expect(lease.metadata?.computeBackend).toBe("byo_aks_kata_vm");

    const wsMuxUrl = buildFoundryInvocationsWsUrl(
      parseAzureFoundryDriverConfig(config),
      lease.providerLeaseId!,
    );
    expect(wsMuxUrl).toContain("invocations_ws?api-version=v1&agent_session_id=pc-task-issue-77");

    await plugin.definition.onEnvironmentReleaseLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      providerLeaseId: lease.providerLeaseId,
      config,
    });

    const snapCall = calls.find((c) => c.body.includes("trigger_async_snapshot"));
    expect(snapCall).toBeDefined();
    expect(snapCall!.url).toContain("agent_session_id=pc-task-issue-77");
    expect(snapCall!.body).toContain(`entra-${AZURE_STORAGE_ENTRA_SCOPE}`);

    const stopCall = calls.find((c) => c.url.includes("/sessions/pc-task-issue-77:stop?api-version=v1"));
    expect(stopCall?.method).toBe("POST");

    await plugin.definition.onEnvironmentDestroyLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      providerLeaseId: lease.providerLeaseId,
      config,
    });
    const deleteCall = calls.find(
      (c) => c.method === "DELETE" && c.url.includes("/sessions/pc-task-issue-77?api-version=v1"),
    );
    expect(deleteCall).toBeDefined();

    // Never once called Foundry preview :exec
    expect(calls.some((c) => c.url.includes(":exec"))).toBe(false);
  });

  it("enforces sandbox path confinement and blocks malicious host tar symlinks/traversals", async () => {
    expect(() =>
      assertConfinedSandboxPath("/home/session", "/home/session/workspaces/a.txt", "target"),
    ).not.toThrow();
    expect(() =>
      assertConfinedSandboxPath("/home/session", "/etc/passwd", "target"),
    ).toThrow(/escapes sandbox root/);
    expect(() =>
      assertConfinedSandboxPath("/home/session", "/home/session/../../etc/shadow", "target"),
    ).toThrow(/escapes sandbox root/);

    // Create a malicious tar archive containing an escaping symlink.
    const tmp = await makeTempDir("foundry-tar-guard-");
    const srcDir = path.join(tmp, "src");
    const destDir = path.join(tmp, "dest");
    await fs.mkdir(srcDir, { recursive: true });
    await fs.mkdir(destDir, { recursive: true });
    await fs.symlink("/etc/passwd", path.join(srcDir, "evil-link"));
    const archivePath = path.join(tmp, "evil.tar.gz");
    execFileSync("tar", ["-czf", archivePath, "-C", srcDir, "evil-link"]);

    await expect(validateHostTarArchive(archivePath, destDir)).rejects.toThrow(
      /forbidden absolute target|escapes destination/,
    );
  });

  it("skips re-uploading unchanged skill bundles via .paperclip-published SHA-256 digest", async () => {
    const tmp = await makeTempDir("foundry-skill-skip-");
    const skillDir = path.join(tmp, "skill");
    await fs.mkdir(skillDir, { recursive: true });
    const digest = "b".repeat(64);
    await fs.writeFile(path.join(skillDir, ".paperclip-published"), `${digest}\n`);
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "# Skill\n");

    const invokedPayloads: unknown[] = [];
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { payload?: unknown };
      invokedPayloads.push(parsed.payload);
      return new Response(
        JSON.stringify({
          ok: true,
          op: "sync_in",
          result: { targetPath: "/home/session/skills/test", skipped: true, reason: "digest_match", filesTransferred: 0, bytesTransferred: 0 },
        }),
        { status: 200 },
      );
    });

    const client = createFoundryClient({
      config: parseAzureFoundryDriverConfig({
        projectEndpoint: "http://127.0.0.1:8088/api/projects/test",
        authMode: "launcher_token",
        allowLoopbackHttpForTest: true,
      }),
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    const result = await performFoundrySyncIn({
      client,
      sessionId: "pc-agent-1",
      sandboxRoot: "/home/session",
      operations: [
        {
          operationId: "op-skill-1",
          files: [
            {
              sourcePath: skillDir,
              targetPath: "/home/session/skills/test",
              kind: "directory",
            },
          ],
        },
      ],
    });

    expect(result.operations[0]).toEqual({
      operationId: "op-skill-1",
      filesTransferred: 0,
      bytesTransferred: 0,
    });
    expect(invokedPayloads).toHaveLength(1);
    expect((invokedPayloads[0] as Record<string, unknown>).contentBase64).toBeUndefined();
    expect((invokedPayloads[0] as Record<string, unknown>).skillDigest).toBe(digest);
  });

  it("writes sync_out files atomically with restrictive mode", async () => {
    const tmp = await makeTempDir("foundry-syncout-");
    const hostFile = path.join(tmp, "out", "secret.txt");
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          op: "sync_out",
          result: {
            sourcePath: "/home/session/workspaces/secret.txt",
            kind: "file",
            contentBase64: Buffer.from("top-secret-bytes").toString("base64"),
            filesTransferred: 1,
            bytesTransferred: 16,
          },
        }),
        { status: 200 },
      ),
    );

    const client = createFoundryClient({
      config: parseAzureFoundryDriverConfig({
        projectEndpoint: "http://127.0.0.1:8088/api/projects/test",
        authMode: "launcher_token",
        allowLoopbackHttpForTest: true,
      }),
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    await performFoundrySyncOut({
      client,
      sessionId: "pc-agent-1",
      sandboxRoot: "/home/session",
      operations: [
        {
          operationId: "op-out-1",
          files: [
            {
              sourcePath: "/home/session/workspaces/secret.txt",
              targetPath: hostFile,
              kind: "file",
              mode: 0o600,
            },
          ],
        },
      ],
    });

    expect(await fs.readFile(hostFile, "utf8")).toBe("top-secret-bytes");
    const stat = await fs.stat(hostFile);
    expect(stat.mode & 0o777).toBe(0o600);
  });
});
