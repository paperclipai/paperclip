import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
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
  assertConfinedHostPath,
  assertConfinedSandboxPath,
  performFoundrySyncIn,
  performFoundrySyncOut,
  validateHostTarArchive,
} from "./file-sync.js";
import {
  buildFoundryDeleteSessionUrl,
  buildFoundryGetSessionUrl,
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
  parseDeployArgs,
  redactHostedAgentPayloadForDisplay,
} from "../scripts/deploy-foundry-runner.mjs";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Crafts a valid USTAR 512-byte header + padded data blocks directly in memory
 * so tests can produce malicious `..` paths, hardlinks, FIFOs, and ` -> ` names
 * that host `tar -c` might sanitize or refuse to create.
 */
function buildRawTarGz(
  entries: Array<{
    name: string;
    typeFlag: string;
    linkname?: string;
    mode?: number;
    content?: Buffer;
  }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const hdr = Buffer.alloc(512, 0);
    const content = entry.content ?? Buffer.alloc(0);
    hdr.write(entry.name, 0, Math.min(Buffer.byteLength(entry.name), 100), "utf8");
    hdr.write(((entry.mode ?? 0o644) & 0o7777).toString(8).padStart(7, "0") + "\0", 100, 8, "ascii");
    hdr.write("0000000\0", 108, 8, "ascii");
    hdr.write("0000000\0", 116, 8, "ascii");
    hdr.write(content.byteLength.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    hdr.write("00000000000\0", 136, 12, "ascii");
    hdr.fill(0x20, 148, 156); // Checksum placeholder spaces
    hdr[156] = entry.typeFlag.charCodeAt(0);
    if (entry.linkname) {
      hdr.write(entry.linkname, 157, Math.min(Buffer.byteLength(entry.linkname), 100), "utf8");
    }
    hdr.write("ustar\0", 257, 6, "ascii");
    hdr.write("00", 263, 2, "ascii");

    let sum = 0;
    for (let i = 0; i < 512; i += 1) {
      sum += hdr[i]!;
    }
    hdr.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    blocks.push(hdr);

    if (content.byteLength > 0) {
      const padded = Buffer.alloc(Math.ceil(content.byteLength / 512) * 512, 0);
      content.copy(padded);
      blocks.push(padded);
    }
  }
  // Two 512-byte EOF zero blocks
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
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
      hostedAgentName: "paperclip-foundry-runner",
      resolvedConnection: {
        projectEndpoint: "https://myacct.services.ai.azure.com/api/projects/myproj",
        tenantId: "11111111-1111-4111-8111-111111111111",
        clientId: "22222222-2222-4222-8222-222222222222",
        clientSecret: "secret-from-connection",
      },
    });
    expect(validateAzureFoundryDriverConfig(expanded)).toEqual([]);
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

    // Sandbox mode keys on runId FIRST so retries and concurrent runs on the same issue get isolated microVMs!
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

  it("hardens deploy-foundry-runner.mjs auth defaults, rejects reserved prefixes, and redacts secrets on dry-run", () => {
    expect(() =>
      assertNoReservedFoundryEnvPrefixes({ PAPERCLIP_LAUNCHER_ADDR: "0.0.0.0:8088" }),
    ).not.toThrow();
    expect(() =>
      assertNoReservedFoundryEnvPrefixes({ FOUNDRY_DEBUG: "1" }),
    ).toThrow(/FOUNDRY_ or AGENT_/);
    expect(() =>
      assertNoReservedFoundryEnvPrefixes({ AGENT_NAME: "foo" }),
    ).toThrow(/FOUNDRY_ or AGENT_/);

    const prevSecret = process.env.PAPERCLIP_LAUNCHER_SECRET;
    const prevTrust = process.env.PAPERCLIP_TRUST_FOUNDRY_HEADERS;
    delete process.env.PAPERCLIP_LAUNCHER_SECRET;
    delete process.env.PAPERCLIP_TRUST_FOUNDRY_HEADERS;
    try {
      const parsedArgs = parseDeployArgs([
        "--acr",
        "myacr.azurecr.io",
        "--project-endpoint",
        "https://myacct.services.ai.azure.com/api/projects/myproj",
        "--dry-run",
      ]);
      expect(parsedArgs.trustFoundryHeaders).toBe("false");
      expect(parsedArgs.generatedLauncherSecret).toBe(true);
      expect(parsedArgs.launcherSecret).toMatch(/^[0-9a-f]{64}$/);

      const payload = buildHostedAgentVersionPayload(parsedArgs);
      expect(payload.definition.kind).toBe("hosted");
      expect(payload.definition.environment_variables.PAPERCLIP_TRUST_FOUNDRY_HEADERS).toBe("false");
      expect(payload.definition.environment_variables.PAPERCLIP_LAUNCHER_SECRET).toBe(
        parsedArgs.launcherSecret,
      );

      const redacted = redactHostedAgentPayloadForDisplay({
        description: "test",
        definition: payload.definition,
      });
      expect(redacted.definition.environment_variables.PAPERCLIP_LAUNCHER_SECRET).toBe("[REDACTED]");
      expect(JSON.stringify(redacted)).not.toContain(parsedArgs.launcherSecret);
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
    expect(driver?.sandboxCapabilities?.runnerWebSocketIngress).toBe(false);
    expect((driver?.configSchema as { properties?: Record<string, unknown> })?.properties?.idleTimeoutSeconds).toBeUndefined();
    expect(plugin.definition.onEnvironmentTask).toBeUndefined();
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

describe("Plugin lifecycle, non-waking inspect, probe cleanup, and file-sync boundary checks", () => {
  it("isolates sandbox sessions by runId, stops probe sessions, inspects via non-waking GET, and stops on release", async () => {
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
          return new Response(
            JSON.stringify({ ok: true, op: "trigger_async_snapshot", accepted: true }),
            { status: 202 },
          );
        }
        if (parsed.op === "snapshot_status") {
          return new Response(
            JSON.stringify({ ok: true, op: "snapshot_status", result: { state: "completed" } }),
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

    // 1. Probe stops its temporary pc-probe-* session immediately after describe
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

    // 2. Acquire keys sandbox session by runId (pc-task-run-99) and sends launcherToken in body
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
    expect(JSON.parse(acquireCall!.body).launcherToken).toBe("in-body-secret-xyz");

    // 3. Inspect uses non-waking GET .../endpoint/sessions/{id} (NEVER POST /invocations!)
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

    // 4. Release triggers async snapshot, checks snapshot_status, and calls :stop
    await plugin.definition.onEnvironmentReleaseLease!({
      driverKey: "azure-foundry",
      companyId: "comp-1",
      environmentId: "env-1",
      providerLeaseId: lease.providerLeaseId,
      config,
    });
    const snapCall = calls.find((c) => c.body.includes("trigger_async_snapshot"));
    expect(snapCall?.url).toContain("agent_session_id=pc-task-run-99");
    expect(snapCall?.body).toContain(`entra-${AZURE_STORAGE_ENTRA_SCOPE}`);
    const stopCall = calls.find((c) => c.url.includes("/sessions/pc-task-run-99:stop?api-version=v1"));
    expect(stopCall?.method).toBe("POST");

    // 5. Destroy calls DELETE .../sessions/{id}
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

  it("does not interrupt an unfinished Blob backup when waitForSnapshotBeforeStop times out", async () => {
    const client = createFoundryClient({
      config: parseAzureFoundryDriverConfig({
        projectEndpoint: "http://127.0.0.1:8088/api/projects/test",
        authMode: "launcher_token",
        launcherSecret: "sec-1",
        allowLoopbackHttpForTest: true,
      }),
      fetchFn: (async () =>
        new Response(
          JSON.stringify({ ok: true, op: "snapshot_status", result: { state: "running" } }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });

    const waitRes = await client.waitForSnapshotBeforeStop("pc-agent-busy", 50);
    expect(waitRes).toEqual({
      ok: false,
      completed: false,
      timedOut: true,
      state: "running",
    });
  });

  it("binary-parses tar headers portably across Linux/macOS and rejects delimiter spoofing, traversals, hardlinks, FIFOs, and chained symlinks", async () => {
    expect(() =>
      assertConfinedSandboxPath("/home/session", "/home/session/workspaces/a.txt", "target"),
    ).not.toThrow();
    expect(() =>
      assertConfinedSandboxPath("/home/session", "/etc/passwd", "target"),
    ).toThrow(/escapes sandbox root/);
    expect(() =>
      assertConfinedSandboxPath("/home/session", "/home/session/../../etc/shadow", "target"),
    ).toThrow(/escapes sandbox root/);

    const tmp = await makeTempDir("foundry-tar-guard-");
    const srcDir = path.join(tmp, "src");
    const destDir = path.join(tmp, "dest");
    await fs.mkdir(srcDir, { recursive: true });
    await fs.mkdir(destDir, { recursive: true });

    // 1. Real system `tar` archive with absolute escaping symlink (works identically on GNU tar and bsdtar!)
    await fs.symlink("/etc/passwd", path.join(srcDir, "evil-link"));
    const evilArchive = path.join(tmp, "evil.tar.gz");
    execFileSync("tar", ["-czf", evilArchive, "-C", srcDir, "evil-link"]);
    await expect(validateHostTarArchive(evilArchive, destDir)).rejects.toThrow(
      /forbidden absolute target|escapes destination/,
    );

    // 2. Crafted ` -> ` delimiter-spoofing symlink name (`link -> safe` targeting `/etc/passwd`)
    const delimiterSpoofArchive = path.join(tmp, "spoof.tar.gz");
    await fs.writeFile(
      delimiterSpoofArchive,
      buildRawTarGz([
        {
          name: "x y link -> safe",
          typeFlag: "2",
          linkname: "/etc/passwd",
        },
      ]),
    );
    await expect(validateHostTarArchive(delimiterSpoofArchive, destDir)).rejects.toThrow(
      /forbidden absolute target/,
    );

    // 3. Regular-file `..` path traversal
    const traversalArchive = path.join(tmp, "traversal.tar.gz");
    await fs.writeFile(
      traversalArchive,
      buildRawTarGz([
        {
          name: "sub/../../outside.txt",
          typeFlag: "0",
          content: Buffer.from("pwn"),
        },
      ]),
    );
    await expect(validateHostTarArchive(traversalArchive, destDir)).rejects.toThrow(
      /escapes destination/,
    );

    // 4. Hardlink ('1') and FIFO ('6') rejection
    const hardlinkArchive = path.join(tmp, "hardlink.tar.gz");
    await fs.writeFile(
      hardlinkArchive,
      buildRawTarGz([{ name: "hl", typeFlag: "1", linkname: "target" }]),
    );
    await expect(validateHostTarArchive(hardlinkArchive, destDir)).rejects.toThrow(
      /Refusing unsafe tar member type \(1\)/,
    );

    const fifoArchive = path.join(tmp, "fifo.tar.gz");
    await fs.writeFile(
      fifoArchive,
      buildRawTarGz([{ name: "pipe", typeFlag: "6" }]),
    );
    await expect(validateHostTarArchive(fifoArchive, destDir)).rejects.toThrow(
      /Refusing unsafe tar member type \(6\)/,
    );

    // 5. Chained symlink escape (`sub/hop -> ../up`, `up -> ..` -> escapes root)
    const chainedArchive = path.join(tmp, "chained.tar.gz");
    await fs.writeFile(
      chainedArchive,
      buildRawTarGz([
        { name: "up", typeFlag: "2", linkname: "." },
        { name: "sub/", typeFlag: "5" },
        { name: "sub/hop", typeFlag: "2", linkname: "../escape" },
        { name: "escape", typeFlag: "2", linkname: ".." },
        { name: "sub/hop2", typeFlag: "2", linkname: "../escape/outside" },
      ]),
    );
    await expect(validateHostTarArchive(chainedArchive, destDir)).rejects.toThrow(
      /escapes destination/,
    );

    // 6. Valid archive with regular files, nested directories, and confined in-tree relative symlink passes!
    const validSrc = path.join(tmp, "valid-src");
    await fs.mkdir(path.join(validSrc, "releases", "v1"), { recursive: true });
    await fs.writeFile(path.join(validSrc, "releases", "v1", "index.js"), "console.log('ok');\n");
    await fs.symlink("releases/v1", path.join(validSrc, "current"));
    const validArchive = path.join(tmp, "valid.tar.gz");
    execFileSync("tar", ["-czf", validArchive, "-C", validSrc, "releases", "current"]);
    await expect(validateHostTarArchive(validArchive, destDir)).resolves.toBeUndefined();
  });

  it("handles digest probe cache miss -> full upload, preserves postUploadCommands on digest hit, and skips unchanged bundles", async () => {
    const tmp = await makeTempDir("foundry-skill-skip-");
    const skillDir = path.join(tmp, "skill");
    await fs.mkdir(skillDir, { recursive: true });
    const digest = "b".repeat(64);
    await fs.writeFile(path.join(skillDir, ".paperclip-published"), `${digest}\n`);
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "# Skill\n");

    let remoteCached = false;
    const invokedPayloads: Array<Record<string, unknown>> = [];
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { payload?: Record<string, unknown> };
      const payload = parsed.payload ?? {};
      invokedPayloads.push(payload);

      if (payload.digestProbe && !remoteCached) {
        return new Response(
          JSON.stringify({
            ok: true,
            op: "sync_in",
            result: {
              targetPath: "/home/session/skills/test",
              skipped: false,
              cacheMiss: true,
              reason: "digest_miss",
              filesTransferred: 0,
              bytesTransferred: 0,
            },
          }),
          { status: 200 },
        );
      }

      if (!payload.digestProbe && typeof payload.contentBase64 === "string") {
        remoteCached = true;
        return new Response(
          JSON.stringify({
            ok: true,
            op: "sync_in",
            result: {
              targetPath: "/home/session/skills/test",
              skipped: false,
              filesTransferred: 2,
              bytesTransferred: 128,
            },
          }),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify({
          ok: true,
          op: "sync_in",
          result: {
            targetPath: "/home/session/skills/test",
            skipped: true,
            reason: "digest_match",
            filesTransferred: 0,
            bytesTransferred: 0,
          },
        }),
        { status: 200 },
      );
    });

    const client = createFoundryClient({
      config: parseAzureFoundryDriverConfig({
        projectEndpoint: "http://127.0.0.1:8088/api/projects/test",
        authMode: "launcher_token",
        launcherSecret: "sec-1",
        allowLoopbackHttpForTest: true,
      }),
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    // First upload: probe misses (HTTP 200 cacheMiss=true) -> performs full tarball upload!
    const firstResult = await performFoundrySyncIn({
      client,
      sessionId: "pc-agent-1",
      sandboxRoot: "/home/session",
      operations: [
        {
          operationId: "op-skill-first",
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
    expect(firstResult.operations[0]?.filesTransferred).toBe(2);
    expect(invokedPayloads).toHaveLength(2);
    expect(invokedPayloads[0]?.digestProbe).toBe(true);
    expect(invokedPayloads[0]?.contentBase64).toBeUndefined();
    expect(typeof invokedPayloads[1]?.contentBase64).toBe("string");

    // Second upload WITH postUploadCommands: probe hits AND forwards postUploadCommands to launcher!
    invokedPayloads.length = 0;
    const secondResult = await performFoundrySyncIn({
      client,
      sessionId: "pc-agent-1",
      sandboxRoot: "/home/session",
      operations: [
        {
          operationId: "op-skill-second",
          files: [
            {
              sourcePath: skillDir,
              targetPath: "/home/session/skills/test",
              kind: "directory",
            },
          ],
          postUploadCommands: [{ command: "chmod +x /home/session/skills/test/run.sh" }],
        },
      ],
    });
    expect(secondResult.operations[0]).toEqual({
      operationId: "op-skill-second",
      filesTransferred: 0,
      bytesTransferred: 0,
    });
    expect(invokedPayloads).toHaveLength(1);
    expect(invokedPayloads[0]?.postUploadCommands).toEqual([
      { command: "chmod +x /home/session/skills/test/run.sh" },
    ]);
  });

  it("enforces real host destination confinement, rejects host symlinks and '..' paths, bounds HTTP responses, and writes sync_out atomically", async () => {
    const tmp = await makeTempDir("foundry-syncout-");
    const allowedRoot = path.join(tmp, "workspace");
    const outsideDir = path.join(tmp, "outside");
    await fs.mkdir(allowedRoot, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    await expect(
      assertConfinedHostPath(allowedRoot, path.join(outsideDir, "escape.txt"), "test"),
    ).rejects.toThrow(/escapes root/);

    const hostFile = path.join(allowedRoot, "out", "secret.txt");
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
        launcherSecret: "sec-1",
        allowLoopbackHttpForTest: true,
      }),
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    // Rejects '..' segments in host targetPath even without allowedHostRoot
    await expect(
      performFoundrySyncOut({
        client,
        sessionId: "pc-agent-1",
        sandboxRoot: "/home/session",
        operations: [
          {
            operationId: "op-bad-dots",
            files: [
              {
                sourcePath: "/home/session/workspaces/secret.txt",
                targetPath: `${allowedRoot}/../outside/secret.txt`,
                kind: "file",
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/without "\.\."/);

    // Rejects path outside allowedHostRoot
    await expect(
      performFoundrySyncOut({
        client,
        sessionId: "pc-agent-1",
        sandboxRoot: "/home/session",
        allowedHostRoot: allowedRoot,
        operations: [
          {
            operationId: "op-bad-root",
            files: [
              {
                sourcePath: "/home/session/workspaces/secret.txt",
                targetPath: path.join(outsideDir, "secret.txt"),
                kind: "file",
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/escapes root/);

    // Rejects pre-existing leaf symlink escaping allowedHostRoot AND pre-existing leaf symlink without allowedHostRoot
    const symlinkTarget = path.join(allowedRoot, "link-out.txt");
    await fs.symlink(path.join(outsideDir, "pwn.txt"), symlinkTarget);
    await expect(
      performFoundrySyncOut({
        client,
        sessionId: "pc-agent-1",
        sandboxRoot: "/home/session",
        allowedHostRoot: allowedRoot,
        operations: [
          {
            operationId: "op-bad-symlink-escape",
            files: [
              {
                sourcePath: "/home/session/workspaces/secret.txt",
                targetPath: symlinkTarget,
                kind: "file",
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/host symlink escapes root/);

    await expect(
      performFoundrySyncOut({
        client,
        sessionId: "pc-agent-1",
        sandboxRoot: "/home/session",
        operations: [
          {
            operationId: "op-bad-symlink-leaf",
            files: [
              {
                sourcePath: "/home/session/workspaces/secret.txt",
                targetPath: symlinkTarget,
                kind: "file",
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/cannot be a symbolic link/);

    // Valid confined host target succeeds with restrictive 0o600 mode
    await performFoundrySyncOut({
      client,
      sessionId: "pc-agent-1",
      sandboxRoot: "/home/session",
      allowedHostRoot: allowedRoot,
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

    // Bounded HTTP response stream reader aborts oversized responses immediately
    const cappedClient = createFoundryClient({
      config: parseAzureFoundryDriverConfig({
        projectEndpoint: "http://127.0.0.1:8088/api/projects/test",
        authMode: "launcher_token",
        launcherSecret: "sec-1",
        allowLoopbackHttpForTest: true,
      }),
      maxResponseBytes: 128,
      fetchFn: (async () =>
        new Response("x".repeat(512), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch,
    });
    await expect(cappedClient.ping("pc-agent-1")).rejects.toThrow(/exceeded 128-byte limit/);
  });
});
