import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
const spawnMock = vi.hoisted(() => vi.fn());

vi.stubGlobal("fetch", fetchMock);

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, spawn: spawnMock };
});

import plugin, {
  buildLoginShellScript,
  buildPcName,
  normalizeNamePrefix,
  parseDriverConfig,
  remoteTimeoutCommand,
} from "./plugin.js";
import manifest from "./manifest.js";

const PRIVATE_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----\n";
const PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK0wmN/Cr3JXqmLW7u+g9pTh+wyqDHpSQEIQczXkVx9q paperclip";

class MockStdin extends EventEmitter {
  written = "";
  ended = false;
  failWith: Error | null = null;
  write(chunk: string) {
    this.written += chunk;
    return true;
  }
  end(chunk?: string) {
    if (chunk) this.written += chunk;
    this.ended = true;
    // A real pipe reports EPIPE as an "error" event when the reader has exited.
    if (this.failWith) this.emit("error", this.failWith);
  }
}

class MockChildProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = new MockStdin();
  kill = vi.fn();

  constructor(input: { code?: number; stdout?: string; stderr?: string; stdinError?: Error }) {
    super();
    if (input.stdinError) this.stdin.failWith = input.stdinError;
    queueMicrotask(() => {
      if (input.stdout) this.stdout.emit("data", input.stdout);
      if (input.stderr) this.stderr.emit("data", input.stderr);
      this.emit("close", input.code ?? 0, null);
    });
  }
}

const children: MockChildProcess[] = [];
function queueSpawn(input: { code?: number; stdout?: string; stderr?: string; stdinError?: Error } = {}) {
  spawnMock.mockImplementationOnce(() => {
    const child = new MockChildProcess(input);
    children.push(child);
    return child;
  });
}

function jsonResponse(status: number, body: unknown) {
  return { status, text: async () => JSON.stringify(body) };
}

function runningPc(name: string) {
  return {
    name,
    size: "4gb",
    state: "running",
    desktop: `https://${name}.on.pc.place`,
    ssh_host: `${name}.on.pc.place`,
    ssh_port: 22007,
    user: "pc",
  };
}

const baseConfig = { apiKey: "pcp_test", sshPrivateKey: PRIVATE_KEY, size: "4gb" };

function fetchCalls() {
  return fetchMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    method: (init as RequestInit).method,
    body: (init as RequestInit).body ? JSON.parse(String((init as RequestInit).body)) : undefined,
    auth: ((init as RequestInit).headers as Record<string, string>).Authorization,
  }));
}

describe("PC Place sandbox provider plugin", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    spawnMock.mockReset();
    children.length = 0;
    delete process.env.PCPLACE_API_TOKEN;
  });

  it("declares the driver and its lifecycle handlers", async () => {
    expect(manifest.environmentDrivers?.[0]?.driverKey).toBe("pcplace");
    expect(manifest.environmentDrivers?.[0]?.sandboxCapabilities).toEqual({ reusableLeases: true });
    expect(await plugin.definition.onHealth?.()).toEqual({
      status: "ok",
      message: "PC Place sandbox provider plugin healthy",
    });
    expect(plugin.definition.onEnvironmentAcquireLease).toBeTypeOf("function");
    expect(plugin.definition.onEnvironmentResumeLease).toBeTypeOf("function");
    expect(plugin.definition.onEnvironmentStopLease).toBeTypeOf("function");
    expect(plugin.definition.onEnvironmentInspectLease).toBeTypeOf("function");
    expect(plugin.definition.onEnvironmentExecute).toBeTypeOf("function");
  });

  it("validates config: token, SSH key and size", async () => {
    const bad = await plugin.definition.onEnvironmentValidateConfig?.({
      driverKey: "pcplace",
      config: { size: "64gb", sshPrivateKey: PUBLIC_KEY },
    });
    expect(bad?.ok).toBe(false);
    expect(bad?.errors?.join("\n")).toContain("API token");
    expect(bad?.errors?.join("\n")).toContain("size must be one of");
    expect(bad?.errors?.join("\n")).toContain("not a public key");

    const good = await plugin.definition.onEnvironmentValidateConfig?.({
      driverKey: "pcplace",
      config: { ...baseConfig, size: "8G", namePrefix: " My Agents " },
    });
    expect(good?.ok).toBe(true);
    expect(good?.normalizedConfig).toMatchObject({ size: "8gb", namePrefix: "my-agents", apiUrl: "https://api.pc.place" });
  });

  it("makes PC names PC Place accepts", () => {
    for (const prefix of ["paperclip", "A very long prefix for these names, really", "123-agents", "---"]) {
      const name = buildPcName(parseDriverConfig({ namePrefix: prefix }));
      expect(name).toMatch(/^[a-z][a-z0-9-]{2,31}$/);
      expect(name).not.toContain("--");
    }
    expect(normalizeNamePrefix("123 Agents")).toBe("agents");
  });

  it("acquires a lease: creates a PC with the key's public half, waits for SSH, sets up, makes the workspace", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(202, { name: "paperclip-abc123", state: "creating" }))
      .mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-abc123")));
    queueSpawn({ stdout: `${PUBLIC_KEY}\n` }); // ssh-keygen -y
    queueSpawn(); // ssh true
    queueSpawn(); // setup script
    queueSpawn(); // mkdir workspace

    const lease = await plugin.definition.onEnvironmentAcquireLease?.({
      driverKey: "pcplace",
      companyId: "company-1",
      environmentId: "env-1",
      runId: "run-1",
      config: baseConfig,
    } as never);

    const calls = fetchCalls();
    expect(calls[0]).toMatchObject({ url: "https://api.pc.place/v1/pcs", method: "POST", auth: "Bearer pcp_test" });
    expect(calls[0].body).toMatchObject({ size: "4gb", ssh_key: PUBLIC_KEY });
    expect(calls[0].body.name).toMatch(/^paperclip-[0-9a-f]{6}$/);
    expect(calls[1]).toMatchObject({ url: "https://api.pc.place/v1/pcs/paperclip-abc123", method: "GET" });

    expect(spawnMock.mock.calls[0][0]).toBe("ssh-keygen");
    const sshArgs = spawnMock.mock.calls[1][1] as string[];
    expect(spawnMock.mock.calls[1][0]).toBe("ssh");
    expect(sshArgs).toEqual(expect.arrayContaining(["-p", "22007", "pc@paperclip-abc123.on.pc.place", "BatchMode=yes"]));
    expect((spawnMock.mock.calls[2][1] as string[]).at(-1)).toContain("nodesource");
    expect((spawnMock.mock.calls[3][1] as string[]).at(-1)).toMatch(
      /^timeout -k 5 \d+ mkdir -p '\/home\/pc\/paperclip-workspace'$/,
    );

    expect(lease).toMatchObject({
      providerLeaseId: "paperclip-abc123",
      metadata: {
        provider: "pcplace",
        sshHost: "paperclip-abc123.on.pc.place",
        sshPort: 22007,
        remoteCwd: "/home/pc/paperclip-workspace",
        resumedLease: false,
      },
    });
  });

  it("picks a new name when one is taken", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(409, { error: "the name is taken" }))
      .mockResolvedValueOnce(jsonResponse(202, { name: "paperclip-def456", state: "creating" }))
      .mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-def456")));
    queueSpawn({ stdout: PUBLIC_KEY });
    queueSpawn();
    queueSpawn();
    queueSpawn();

    const lease = await plugin.definition.onEnvironmentAcquireLease?.({
      driverKey: "pcplace",
      config: baseConfig,
    } as never);
    const calls = fetchCalls();
    expect(calls[0].body.name).not.toBe(calls[1].body.name);
    expect(lease?.providerLeaseId).toBe("paperclip-def456");
  });

  it("deletes the PC when setup fails, and reports PC Place's own error", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(202, { name: "paperclip-aaa111", state: "creating" }))
      .mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-aaa111")))
      .mockResolvedValueOnce(jsonResponse(200, { name: "paperclip-aaa111", deleted: true }));
    queueSpawn({ stdout: PUBLIC_KEY });
    queueSpawn();
    queueSpawn({ code: 1, stderr: "E: Unable to locate package nodejs" });

    await expect(
      plugin.definition.onEnvironmentAcquireLease?.({ driverKey: "pcplace", config: baseConfig } as never),
    ).rejects.toThrow("setup script");
    expect(fetchCalls().at(-1)).toMatchObject({ url: "https://api.pc.place/v1/pcs/paperclip-aaa111", method: "DELETE" });

    fetchMock.mockReset();
    spawnMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      jsonResponse(402, { error: "no card on this account yet: start your first PC at https://pc.place/api/start?size=8gb" }),
    );
    queueSpawn({ stdout: PUBLIC_KEY });
    await expect(
      plugin.definition.onEnvironmentAcquireLease?.({ driverKey: "pcplace", config: baseConfig } as never),
    ).rejects.toThrow("no card on this account yet");
  });

  it("pauses on release when leases are reused, deletes otherwise, and returns confirmed receipts", async () => {
    const paused = { ...runningPc("paperclip-abc123"), state: "paused" };
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { name: "paperclip-abc123", state: "paused" })) // POST pause
      .mockResolvedValueOnce(jsonResponse(200, paused)) // GET: confirmed paused
      .mockResolvedValueOnce(jsonResponse(200, { name: "paperclip-abc123", deleted: true })) // DELETE
      .mockResolvedValueOnce(jsonResponse(404, { error: "no such PC" })); // GET: confirmed gone
    const stopped = await plugin.definition.onEnvironmentReleaseLease?.({
      driverKey: "pcplace",
      providerLeaseId: "paperclip-abc123",
      config: { ...baseConfig, reuseLease: true },
    } as never);
    const destroyed = await plugin.definition.onEnvironmentReleaseLease?.({
      driverKey: "pcplace",
      providerLeaseId: "paperclip-abc123",
      config: baseConfig,
    } as never);
    expect(stopped).toEqual({ providerLeaseId: "paperclip-abc123", state: "stopped" });
    expect(destroyed).toEqual({ providerLeaseId: "paperclip-abc123", state: "destroyed" });
    const calls = fetchCalls();
    expect(calls[0]).toMatchObject({ url: "https://api.pc.place/v1/pcs/paperclip-abc123/pause", method: "POST" });
    expect(calls[1]).toMatchObject({ url: "https://api.pc.place/v1/pcs/paperclip-abc123", method: "GET" });
    expect(calls[2]).toMatchObject({ url: "https://api.pc.place/v1/pcs/paperclip-abc123", method: "DELETE" });
    expect(calls[3]).toMatchObject({ url: "https://api.pc.place/v1/pcs/paperclip-abc123", method: "GET" });
  });

  it("stops the plugin's commands before a cancelled run pauses the PC", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-abc123"))) // GET before pkill
      .mockResolvedValueOnce(jsonResponse(200, { name: "paperclip-abc123", state: "paused" }))
      .mockResolvedValueOnce(jsonResponse(200, { ...runningPc("paperclip-abc123"), state: "paused" }));
    queueSpawn();
    const receipt = await plugin.definition.onEnvironmentReleaseLease?.({
      driverKey: "pcplace",
      providerLeaseId: "paperclip-abc123",
      cancelActiveWork: true,
      config: { ...baseConfig, reuseLease: true },
    } as never);
    const script = (spawnMock.mock.calls[0][1] as string[]).at(-1) as string;
    expect(script.startsWith("sh -c ")).toBe(true); // not wrapped in timeout, so it cannot match its own pattern
    expect(script).toContain("pkill -TERM -u pc");
    expect(script).toContain("pkill -KILL -u pc");
    expect(receipt).toEqual({ providerLeaseId: "paperclip-abc123", state: "stopped" });
  });

  it("does not pause when it cannot confirm that cancelled commands stopped", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-abc123")));
    queueSpawn({ code: 3, stderr: "commands still running" });
    await expect(
      plugin.definition.onEnvironmentStopLease?.({
        driverKey: "pcplace",
        providerLeaseId: "paperclip-abc123",
        cancelActiveWork: true,
        config: baseConfig,
      } as never),
    ).rejects.toThrow("commands still running");
    expect(fetchCalls().some((call) => call.url.endsWith("/pause"))).toBe(false);
  });

  it("stops, destroys and inspects with receipts, including a PC that is already gone", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(404, { error: "no such PC" })) // DELETE: already gone
      .mockResolvedValueOnce(jsonResponse(404, { error: "no such PC" })); // GET: confirmed gone
    expect(
      await plugin.definition.onEnvironmentDestroyLease?.({ driverKey: "pcplace", providerLeaseId: "paperclip-gone", config: baseConfig } as never),
    ).toEqual({ providerLeaseId: "paperclip-gone", state: "destroyed" });

    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { name: "paperclip-abc123", state: "running" })) // POST pause
      .mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-abc123"))); // GET: still running
    await expect(
      plugin.definition.onEnvironmentStopLease?.({ driverKey: "pcplace", providerLeaseId: "paperclip-abc123", config: baseConfig } as never),
    ).rejects.toThrow("did not pause");

    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-abc123")))
      .mockResolvedValueOnce(jsonResponse(200, { ...runningPc("paperclip-abc123"), state: "paused" }))
      .mockResolvedValueOnce(jsonResponse(404, { error: "no such PC" }));
    const inspect = (providerLeaseId: string) =>
      plugin.definition.onEnvironmentInspectLease?.({ driverKey: "pcplace", providerLeaseId, config: baseConfig } as never);
    expect(await inspect("paperclip-abc123")).toEqual({ providerLeaseId: "paperclip-abc123", state: "active" });
    expect(await inspect("paperclip-abc123")).toEqual({ providerLeaseId: "paperclip-abc123", state: "stopped" });
    expect(await inspect("paperclip-gone")).toEqual({ providerLeaseId: "paperclip-gone", state: "destroyed" });
  });

  it("resumes a paused PC, and reports a deleted one as expired", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { ...runningPc("paperclip-abc123"), state: "running" }))
      .mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-abc123")));
    queueSpawn(); // ssh true
    queueSpawn(); // mkdir
    const lease = await plugin.definition.onEnvironmentResumeLease?.({
      driverKey: "pcplace",
      providerLeaseId: "paperclip-abc123",
      leaseMetadata: { remoteCwd: "/home/pc/work" },
      config: { ...baseConfig, reuseLease: true },
    } as never);
    expect(fetchCalls()[0]).toMatchObject({ url: "https://api.pc.place/v1/pcs/paperclip-abc123/start", method: "POST" });
    expect(lease).toMatchObject({ providerLeaseId: "paperclip-abc123", metadata: { remoteCwd: "/home/pc/work", resumedLease: true } });

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(jsonResponse(404, { error: "no PC named paperclip-gone on your account" }));
    const expired = await plugin.definition.onEnvironmentResumeLease?.({
      driverKey: "pcplace",
      providerLeaseId: "paperclip-gone",
      config: baseConfig,
    } as never);
    expect(expired).toEqual({ providerLeaseId: null, metadata: { expired: true } });
  });

  it("executes over SSH with the login profile, cwd, env and stdin", async () => {
    queueSpawn({ code: 3, stdout: "out", stderr: "err" });
    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "pcplace",
      config: baseConfig,
      lease: {
        providerLeaseId: "paperclip-abc123",
        metadata: { sshHost: "paperclip-abc123.on.pc.place", sshPort: 22007, remoteCwd: "/home/pc/paperclip-workspace" },
      },
      command: "claude",
      args: ["-p", "it's done"],
      env: { FOO: "a b" },
      stdin: "hello",
    } as never);
    expect(result).toMatchObject({ exitCode: 3, stdout: "out", stderr: "err", timedOut: false });
    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args).toEqual(expect.arrayContaining(["-p", "22007", "pc@paperclip-abc123.on.pc.place"]));
    expect(args.at(-1)).toContain("cd ");
    expect(args.at(-1)).toContain("FOO=");
    expect(children[0].stdin.written).toBe("hello");
  });

  it("returns a failed result, not a crash, when SSH exits before it reads stdin", async () => {
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    queueSpawn({ code: 255, stderr: "Connection closed", stdinError: epipe });
    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "pcplace",
      config: baseConfig,
      lease: { providerLeaseId: "paperclip-abc123", metadata: { sshHost: "paperclip-abc123.on.pc.place", sshPort: 22007 } },
      command: "cat",
      args: [],
      stdin: "x".repeat(1024),
    } as never);
    expect(result).toMatchObject({ exitCode: 255, timedOut: false, stderr: "Connection closed" });
  });

  it("stops the remote command at the deadline with timeout on the PC", async () => {
    expect(remoteTimeoutCommand("sh -c 'sleep 99'", 2500)).toBe("timeout -k 5 3 sh -c 'sleep 99'");
    queueSpawn({ code: 124 });
    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "pcplace",
      config: baseConfig,
      lease: { providerLeaseId: "paperclip-abc123", metadata: { sshHost: "paperclip-abc123.on.pc.place", sshPort: 22007 } },
      command: "sleep",
      args: ["99"],
      timeoutMs: 2000,
    } as never);
    expect((spawnMock.mock.calls[0][1] as string[]).at(-1)).toMatch(/^timeout -k 5 2 sh -c /);
    expect(result).toMatchObject({ exitCode: null, timedOut: true });
  });

  it("fails the probe and names the PC when the probe PC cannot be deleted", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(202, { name: "paperclip-bbb222", state: "creating" }))
      .mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-bbb222")))
      .mockResolvedValue(jsonResponse(500, { error: "server busy" }));
    queueSpawn({ stdout: PUBLIC_KEY });
    queueSpawn();
    queueSpawn();
    queueSpawn();
    const result = await plugin.definition.onEnvironmentProbe?.({ driverKey: "pcplace", config: baseConfig } as never);
    expect(result).toMatchObject({ ok: false, metadata: { cleanupPcName: "paperclip-bbb222" } });
    expect(result?.summary).toContain("paperclip-bbb222");
    expect(String(result?.metadata?.cleanupError)).toContain("server busy");
    expect(fetchCalls().filter((call) => call.method === "DELETE")).toHaveLength(3);
  }, 15_000);

  it("refuses env keys that are not shell names", () => {
    expect(() => buildLoginShellScript({ command: "true", args: [], env: { "BAD-KEY": "x" } })).toThrow(
      "Invalid environment variable key",
    );
  });
});
