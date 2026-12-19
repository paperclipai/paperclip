import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
const spawnMock = vi.hoisted(() => vi.fn());

vi.stubGlobal("fetch", fetchMock);

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, spawn: spawnMock };
});

import plugin, {
  MAX_OUTPUT_BYTES,
  buildLoginShellScript,
  commandUnit,
  buildPcName,
  normalizeNamePrefix,
  parseDriverConfig,
  PcPlaceCleanupError,
  inLeaseScope,
  remoteTimeoutCommand,
  stopActiveCommandsScript,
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

// A child that keeps printing until it is killed, like `yes` behind SSH. Reports close with the kill signal.
class FloodingChildProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = new MockStdin();
  emittedBytes = 0;
  killed: string[] = [];
  private closed = false;
  kill = vi.fn((signal: string) => {
    this.killed.push(signal);
    if (!this.closed) {
      this.closed = true;
      setImmediate(() => this.emit("close", null, signal));
    }
    return true;
  });

  constructor(stream: "stdout" | "stderr", chunk: Buffer) {
    super();
    const pump = () => {
      if (this.closed) return;
      // Several chunks per turn, as a fast pipe delivers them.
      for (let i = 0; i < 8 && !this.closed; i++) {
        this.emittedBytes += chunk.length;
        this[stream].emit("data", chunk);
      }
      setImmediate(pump);
    };
    setImmediate(pump);
  }
}

// A child that never answers until it is killed (a hung connection).
class HungChildProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = new MockStdin();
  kill = vi.fn((signal: string) => {
    queueMicrotask(() => this.emit("close", null, signal));
    return true;
  });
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

// The remote command inside its own named systemd scope under the lease's slice (inLeaseScope), with the
// command's id marker taken off its timeout wrapper.
function commandIdOf(remote: string): string {
  const id = remote.match(/--unit=paperclip-cmd-([0-9a-f]{12})\.scope /)?.[1];
  expect(id).toBeTruthy();
  return id as string;
}
function unscoped(remote: string): string {
  const id = commandIdOf(remote);
  const prefix = inLeaseScope("", commandUnit(id));
  expect(remote.startsWith(prefix)).toBe(true);
  const inner = remote.slice(prefix.length);
  expect(inner).toMatch(new RegExp(`^timeout -k 5 \\d+ env PAPERCLIP_PCPLACE_COMMAND_ID=${id} `));
  return inner.replace(` env PAPERCLIP_PCPLACE_COMMAND_ID=${id} `, " ");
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
    expect(unscoped((spawnMock.mock.calls[3][1] as string[]).at(-1) as string)).toMatch(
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

  it("takes a PC that PC Place hands over ready at once (201)", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(201, runningPc("paperclip-ccc333")))
      .mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-ccc333")));
    queueSpawn({ stdout: PUBLIC_KEY }); // ssh-keygen -y
    queueSpawn(); // ssh true
    queueSpawn(); // setup
    queueSpawn(); // mkdir
    const lease = await plugin.definition.onEnvironmentAcquireLease?.({ driverKey: "pcplace", config: baseConfig } as never);
    expect(lease?.providerLeaseId).toBe("paperclip-ccc333");
    expect(fetchCalls().some((call) => call.method === "DELETE")).toBe(false);
  });

  it("retries deleting a PC that failed to start, and names it when it cannot", async () => {
    const failed = { name: "paperclip-ddd444", state: "failed", error: "boot failed" };
    fetchMock
      .mockResolvedValueOnce(jsonResponse(202, { name: "paperclip-ddd444", state: "creating" }))
      .mockResolvedValueOnce(jsonResponse(200, failed))
      .mockResolvedValueOnce(jsonResponse(500, { error: "busy" }))
      .mockResolvedValueOnce(jsonResponse(500, { error: "busy" }))
      .mockResolvedValueOnce(jsonResponse(500, { error: "still busy" }));
    queueSpawn({ stdout: PUBLIC_KEY }); // ssh-keygen -y
    const error = await plugin.definition
      .onEnvironmentAcquireLease?.({ driverKey: "pcplace", config: baseConfig } as never)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PcPlaceCleanupError);
    expect((error as PcPlaceCleanupError).pcName).toBe("paperclip-ddd444");
    expect((error as Error).message).toContain("boot failed");
    expect((error as Error).message).toContain("PC paperclip-ddd444 could not be deleted and may still be billed");
    expect(fetchCalls().filter((call) => call.method === "DELETE")).toHaveLength(3);

    fetchMock.mockReset();
    spawnMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(jsonResponse(202, { name: "paperclip-ddd444", state: "creating" }))
      .mockResolvedValueOnce(jsonResponse(200, failed))
      .mockResolvedValueOnce(jsonResponse(500, { error: "busy" }))
      .mockResolvedValueOnce(jsonResponse(500, { error: "busy" }))
      .mockResolvedValueOnce(jsonResponse(200, { deleted: true }));
    queueSpawn({ stdout: PUBLIC_KEY });
    await expect(
      plugin.definition.onEnvironmentAcquireLease?.({ driverKey: "pcplace", config: baseConfig } as never),
    ).rejects.toThrow(/^PC Place could not make PC paperclip-ddd444: boot failed$/);
    expect(fetchCalls().filter((call) => call.method === "DELETE")).toHaveLength(3);
  }, 15_000);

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
      .mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-abc123"))) // GET before the stop script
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
    expect(receipt).toEqual({ providerLeaseId: "paperclip-abc123", state: "stopped" });
    expect(fetchCalls().map((call) => `${call.method} ${call.url.replace("https://api.pc.place", "")}`)).toEqual([
      "GET /v1/pcs/paperclip-abc123",
      "POST /v1/pcs/paperclip-abc123/pause",
      "GET /v1/pcs/paperclip-abc123",
    ]);
  });

  it("runs each command in a systemd scope under the lease's slice, or as is without a user manager", () => {
    const wrapped = inLeaseScope("timeout -k 5 3 sh -c 'true'");
    expect(wrapped).toContain("systemctl --user show-environment");
    expect(wrapped).toContain('exec systemd-run --user --scope --quiet --collect $x --slice=paperclip.slice -- "$@"');
    // "$VAR" in the command reaches the command's own shell: no systemd-side expansion where the switch exists
    // (systemd >= 254), and no unknown switch for older systemd-run, which never expands for scopes.
    expect(wrapped).toContain("x=; systemd-run --help 2>/dev/null | grep -q -e --expand-environment && x=--expand-environment=no; exec systemd-run");
    expect(wrapped.endsWith("run timeout -k 5 3 sh -c 'true'")).toBe(true);
    // The fallback still runs the command; only cancellation then fails closed.
    expect(wrapped).toContain('fi; exec "$@"; }');
  });

  it("scope wrapper: passes --expand-environment=no only to a systemd-run that knows it, and keeps $VAR literal", () => {
    // Fake systemctl and systemd-run: systemd-run logs its arguments and runs what follows "--".
    const run = (knowsSwitch: boolean) => {
      const dir = mkdtempSync(join(tmpdir(), "pcplace-scope-"));
      try {
        const help = knowsSwitch ? "     --expand-environment=BOOL    Control expansion" : "     --no-block";
        writeFileSync(join(dir, "systemctl"), "#!/bin/sh\nexit 0\n");
        writeFileSync(
          join(dir, "systemd-run"),
          `#!/bin/sh\n[ "$1" = --help ] && { echo '${help}'; exit 0; }\n` +
            `echo "$*" > "${dir}/args"\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"\n`,
        );
        chmodSync(join(dir, "systemctl"), 0o755);
        chmodSync(join(dir, "systemd-run"), 0o755);
        const out = spawnSync("sh", ["-c", inLeaseScope(`env FOO=inner sh -c 'echo "$FOO" "\${FOO}"; echo "$1"' sh '$HOME'`)], {
          env: { PATH: `${dir}:/usr/bin:/bin`, HOME: "/home/x" },
          encoding: "utf8",
        });
        return { stdout: out.stdout, args: readFileSync(join(dir, "args"), "utf8") };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const modern = run(true);
    expect(modern.args).toContain("--scope --quiet --collect --expand-environment=no --slice=paperclip.slice --");
    expect(modern.stdout).toBe("inner inner\n$HOME\n");
    const old = run(false);
    expect(old.args).toContain("--scope --quiet --collect --slice=paperclip.slice --");
    expect(old.args).not.toContain("expand-environment");
    expect(old.stdout).toBe("inner inner\n$HOME\n");
  });

  it("stop script: empties the lease's cgroup (TERM, wait, cgroup.kill, verify) and fails closed", () => {
    const script = stopActiveCommandsScript();
    const lines = script.split("\n");
    const at = (fragment: string) => lines.findIndex((line) => line.includes(fragment));
    // Containment: the slice's cgroup tree holds daemons and sudo children too.
    expect(at("systemctl --user show -p ControlGroup --value paperclip.slice")).toBeGreaterThan(0);
    expect(script).toContain('find "$cg" -name cgroup.procs -exec cat {} +');
    expect(at("$S kill -TERM $pids")).toBeLessThan(at('echo 1 > "$cg/cgroup.kill"'));
    expect(lines[at("$S kill -TERM $pids") + 1]).toContain('-lt 20 ]'); // 10 s grace
    expect(lines[at('echo 1 > "$cg/cgroup.kill"') + 1]).toContain('-lt 10 ]'); // 5 s after SIGKILL
    expect(script).toContain('[ -n "$pids" ] && { echo "processes still in $cg after SIGKILL');
    expect(script).toContain("exit 3;");
    // It cannot look: exit 4, never success.
    expect(script).toContain('cannot read the paperclip.slice cgroup" >&2; exit 4;');
    expect(script).toContain('cannot list the processes in $cg" >&2; exit 4;');
    // No user manager: it still stops what it can find, then fails closed (exit 5).
    expect(script).toMatch(/done_ok\(\) \{ \[ "\$contained" = 1 \] && exit 0; .* exit 5; \}/);
    // The fallback sweep: commands' sessions and descendants, SIGTERM then SIGKILL, never its own session.
    expect(lines[0]).toBe("p='^timeout -k 5 [0-9]+ '");
    expect(at("pkill -TERM")).toBeLessThan(at("pkill -KILL"));
    expect(script).toContain("d[i]>1&&d[i]!=me");
    expect(lines.at(-1)).toBe("exit 3");
  });

  it("fails closed when the PC has no systemd user manager to contain the commands", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-abc123")));
    queueSpawn({ code: 5, stderr: "no systemd user manager on the PC" });
    await expect(
      plugin.definition.onEnvironmentStopLease?.({
        driverKey: "pcplace",
        providerLeaseId: "paperclip-abc123",
        cancelActiveWork: true,
        config: baseConfig,
      } as never),
    ).rejects.toThrow("no systemd user manager");
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(fetchCalls().some((call) => call.url.endsWith("/pause"))).toBe(false);
  });

  it("stop script: runs in a POSIX shell", () => {
    const result = spawnSync("sh", ["-n", "-c", stopActiveCommandsScript()], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("does not pause when it cannot confirm that cancelled commands stopped", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-abc123")));
    queueSpawn({ code: 3, stderr: "commands still running after SIGKILL" });
    await expect(
      plugin.definition.onEnvironmentStopLease?.({
        driverKey: "pcplace",
        providerLeaseId: "paperclip-abc123",
        cancelActiveWork: true,
        config: baseConfig,
      } as never),
    ).rejects.toThrow("commands still running");
    expect(spawnMock).toHaveBeenCalledTimes(1); // a definite answer is not retried
    expect(fetchCalls().some((call) => call.url.endsWith("/pause"))).toBe(false);
  });

  it("treats an SSH timeout or a dropped connection as a failure: retries once, then throws without pausing", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-abc123")));
    queueSpawn({ code: 255, stderr: "Connection reset" });
    queueSpawn({ code: 255, stderr: "Connection reset" });
    await expect(
      plugin.definition.onEnvironmentStopLease?.({
        driverKey: "pcplace",
        providerLeaseId: "paperclip-abc123",
        cancelActiveWork: true,
        config: baseConfig,
      } as never),
    ).rejects.toThrow("Connection reset");
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(fetchCalls().some((call) => call.url.endsWith("/pause"))).toBe(false);

    fetchMock.mockReset();
    spawnMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-abc123")))
      .mockResolvedValueOnce(jsonResponse(200, { name: "paperclip-abc123", state: "paused" }))
      .mockResolvedValueOnce(jsonResponse(200, { ...runningPc("paperclip-abc123"), state: "paused" }));
    queueSpawn({ code: 255, stderr: "Connection reset" });
    queueSpawn(); // the retry confirms the commands are gone
    expect(
      await plugin.definition.onEnvironmentStopLease?.({
        driverKey: "pcplace",
        providerLeaseId: "paperclip-abc123",
        cancelActiveWork: true,
        config: baseConfig,
      } as never),
    ).toEqual({ providerLeaseId: "paperclip-abc123", state: "stopped" });
  });

  it("honours cancelActiveWork on stop: stops commands only when asked, then pauses", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { name: "paperclip-abc123", state: "paused" }))
      .mockResolvedValueOnce(jsonResponse(200, { ...runningPc("paperclip-abc123"), state: "paused" }));
    expect(
      await plugin.definition.onEnvironmentStopLease?.({ driverKey: "pcplace", providerLeaseId: "paperclip-abc123", config: baseConfig } as never),
    ).toEqual({ providerLeaseId: "paperclip-abc123", state: "stopped" });
    expect(spawnMock).not.toHaveBeenCalled();

    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-abc123")))
      .mockResolvedValueOnce(jsonResponse(200, { name: "paperclip-abc123", state: "paused" }))
      .mockResolvedValueOnce(jsonResponse(200, { ...runningPc("paperclip-abc123"), state: "paused" }));
    queueSpawn();
    expect(
      await plugin.definition.onEnvironmentStopLease?.({
        driverKey: "pcplace",
        providerLeaseId: "paperclip-abc123",
        cancelActiveWork: true,
        config: baseConfig,
      } as never),
    ).toEqual({ providerLeaseId: "paperclip-abc123", state: "stopped" });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect((spawnMock.mock.calls[0][1] as string[]).at(-1)).toContain("pkill -KILL");
  });

  it("starts a paused PC to stop commands frozen in it, then pauses it again", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { ...runningPc("paperclip-abc123"), state: "paused" })) // GET: paused
      .mockResolvedValueOnce(jsonResponse(200, { name: "paperclip-abc123", state: "running" })) // POST start
      .mockResolvedValueOnce(jsonResponse(200, runningPc("paperclip-abc123"))) // GET: running
      .mockResolvedValueOnce(jsonResponse(200, { name: "paperclip-abc123", state: "paused" })) // POST pause
      .mockResolvedValueOnce(jsonResponse(200, { ...runningPc("paperclip-abc123"), state: "paused" })); // GET: paused
    queueSpawn(); // ssh true
    queueSpawn(); // stop script
    expect(
      await plugin.definition.onEnvironmentStopLease?.({
        driverKey: "pcplace",
        providerLeaseId: "paperclip-abc123",
        cancelActiveWork: true,
        config: baseConfig,
      } as never),
    ).toEqual({ providerLeaseId: "paperclip-abc123", state: "stopped" });
    expect(fetchCalls().map((call) => `${call.method} ${call.url.replace("https://api.pc.place", "")}`)).toEqual([
      "GET /v1/pcs/paperclip-abc123",
      "POST /v1/pcs/paperclip-abc123/start",
      "GET /v1/pcs/paperclip-abc123",
      "POST /v1/pcs/paperclip-abc123/pause",
      "GET /v1/pcs/paperclip-abc123",
    ]);
    expect((spawnMock.mock.calls[1][1] as string[]).at(-1)).toContain("pkill -KILL");
  });

  it("cancelling on a PC that is gone returns a destroyed receipt; one with no SSH address fails", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(404, { error: "no such PC" })) // GET before the stop script
      .mockResolvedValueOnce(jsonResponse(404, { error: "no such PC" })) // POST pause
      .mockResolvedValueOnce(jsonResponse(404, { error: "no such PC" })); // GET after pause
    expect(
      await plugin.definition.onEnvironmentStopLease?.({
        driverKey: "pcplace",
        providerLeaseId: "paperclip-gone",
        cancelActiveWork: true,
        config: baseConfig,
      } as never),
    ).toEqual({ providerLeaseId: "paperclip-gone", state: "destroyed" });
    expect(spawnMock).not.toHaveBeenCalled();

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { ...runningPc("paperclip-abc123"), ssh_host: null, ssh_port: null }));
    await expect(
      plugin.definition.onEnvironmentStopLease?.({
        driverKey: "pcplace",
        providerLeaseId: "paperclip-abc123",
        cancelActiveWork: true,
        config: baseConfig,
      } as never),
    ).rejects.toThrow("no SSH address");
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
    expect(unscoped((spawnMock.mock.calls[0][1] as string[]).at(-1) as string)).toMatch(/^timeout -k 5 2 sh -c /);
    expect(result).toMatchObject({ exitCode: null, timedOut: true });
  });

  it("reads a timeoutMs of 0 as the configured timeout, on the PC and locally, never as no deadline", async () => {
    queueSpawn({ code: 0, stdout: "ok" });
    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "pcplace",
      config: { ...baseConfig, timeoutMs: 120_000 },
      lease: { providerLeaseId: "paperclip-abc123", metadata: { sshHost: "paperclip-abc123.on.pc.place", sshPort: 22007 } },
      command: "sleep",
      args: ["99"],
      timeoutMs: 0,
    } as never);
    expect(unscoped((spawnMock.mock.calls[0][1] as string[]).at(-1) as string)).toMatch(/^timeout -k 5 120 sh -c /);
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, stdout: "ok" });

    // A hung SSH connection with timeoutMs 0 is still stopped by the local timer.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const hung = new HungChildProcess();
      let spawned!: () => void;
      const spawnedNow = new Promise<void>((resolve) => (spawned = resolve));
      spawnMock.mockImplementationOnce(() => {
        spawned();
        return hung;
      });
      const pending = plugin.definition.onEnvironmentExecute?.({
        driverKey: "pcplace",
        config: { ...baseConfig, timeoutMs: 1_000 },
        lease: { providerLeaseId: "paperclip-abc123", metadata: { sshHost: "paperclip-abc123.on.pc.place", sshPort: 22007 } },
        command: "sleep",
        args: ["99"],
        timeoutMs: 0,
      } as never);
      await spawnedNow;
      await vi.advanceTimersByTimeAsync(1_000 + 15_000 + 1_000);
      await expect(pending).resolves.toMatchObject({ exitCode: null, timedOut: true });
      expect(hung.kill).toHaveBeenCalledWith("SIGTERM");
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps stdout: keeps the first maxOutputBytes, kills SSH, flags the result (more than the cap streamed)", async () => {
    const cap = 64 * 1024;
    const flood = new FloodingChildProcess("stdout", Buffer.alloc(10_000, "y"));
    spawnMock.mockImplementationOnce(() => flood);
    queueSpawn({ code: 0 }); // the stop of the capped command on the PC
    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "pcplace",
      config: { ...baseConfig, maxOutputBytes: cap },
      lease: { providerLeaseId: "paperclip-abc123", metadata: { sshHost: "paperclip-abc123.on.pc.place", sshPort: 22007 } },
      command: "yes",
      args: [],
    } as never);
    expect(flood.emittedBytes).toBeGreaterThan(cap);
    expect(flood.kill).toHaveBeenCalledWith("SIGTERM");
    expect(Buffer.byteLength(result?.stdout ?? "")).toBe(cap);
    expect(result?.stdout).toBe("y".repeat(cap));
    expect(result).toMatchObject({ exitCode: null, timedOut: false, signal: "SIGTERM" });
    expect(result?.stderr).toContain(`[pcplace] stdout exceeded the ${cap}-byte cap`);
    expect(result?.metadata).toMatchObject({ outputTruncated: true, outputLimitExceeded: "stdout", maxOutputBytes: cap });
    // Before returning, it stopped that command on the PC: its own scope and marked wrapper, not the whole slice.
    expect(spawnMock).toHaveBeenCalledTimes(2);
    const id = commandIdOf((spawnMock.mock.calls[0][1] as string[]).at(-1) as string);
    const stop = (spawnMock.mock.calls[1][1] as string[]).at(-1) as string;
    expect(stop).toContain(`systemctl --user show -p ControlGroup --value paperclip-cmd-${id}.scope`);
    expect(stop).toContain(`timeout -k 5 [0-9]+ env PAPERCLIP_PCPLACE_COMMAND_ID=${id} `);
    expect(stop).not.toContain("--value paperclip.slice");
  });

  it("caps stderr the same way", async () => {
    const cap = 4096;
    const flood = new FloodingChildProcess("stderr", Buffer.alloc(1_000, "e"));
    spawnMock.mockImplementationOnce(() => flood);
    queueSpawn({ code: 0 });
    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "pcplace",
      config: { ...baseConfig, maxOutputBytes: cap },
      lease: { providerLeaseId: "paperclip-abc123", metadata: { sshHost: "paperclip-abc123.on.pc.place", sshPort: 22007 } },
      command: "sh",
      args: ["-c", "yes >&2"],
    } as never);
    expect(flood.emittedBytes).toBeGreaterThan(cap);
    expect(flood.kill).toHaveBeenCalledWith("SIGTERM");
    expect(result?.stderr.startsWith("e".repeat(cap) + "\n[pcplace] stderr exceeded the 4096-byte cap")).toBe(true);
    expect(result).toMatchObject({ exitCode: null, timedOut: false, stdout: "" });
    expect(result?.metadata).toMatchObject({ outputTruncated: true, outputLimitExceeded: "stderr" });
  });

  it("holds an unvalidated or oversized cap to the 8 MiB maximum, and still stops a flood", async () => {
    const flood = new FloodingChildProcess("stdout", Buffer.alloc(1024 * 1024, "y"));
    spawnMock.mockImplementationOnce(() => flood);
    queueSpawn({ code: 0 });
    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "pcplace",
      config: { ...baseConfig, maxOutputBytes: 0 },
      lease: { providerLeaseId: "paperclip-abc123", metadata: { sshHost: "paperclip-abc123.on.pc.place", sshPort: 22007 } },
      command: "yes",
      args: [],
    } as never);
    expect(flood.emittedBytes).toBeGreaterThan(MAX_OUTPUT_BYTES);
    expect(result?.stdout.length).toBe(MAX_OUTPUT_BYTES);
    expect(result?.metadata).toMatchObject({ outputTruncated: true, maxOutputBytes: MAX_OUTPUT_BYTES });

    const bad = await plugin.definition.onEnvironmentValidateConfig?.({
      driverKey: "pcplace",
      config: { ...baseConfig, maxOutputBytes: 64 * 1024 * 1024 },
    });
    expect(bad?.ok).toBe(false);
    expect(bad?.errors?.join("\n")).toContain("maxOutputBytes must be between 1024 and 8388608");
  });

  it("fails closed when a capped command cannot be confirmed stopped on the PC", async () => {
    const flood = new FloodingChildProcess("stdout", Buffer.alloc(10_000, "y"));
    spawnMock.mockImplementationOnce(() => flood);
    queueSpawn({ code: 3, stderr: "processes still in /sys/fs/cgroup/x after SIGKILL: 42" });
    await expect(
      plugin.definition.onEnvironmentExecute?.({
        driverKey: "pcplace",
        config: { ...baseConfig, maxOutputBytes: 4096 },
        lease: { providerLeaseId: "paperclip-abc123", metadata: { sshHost: "paperclip-abc123.on.pc.place", sshPort: 22007 } },
        command: "yes",
        args: [],
      } as never),
    ).rejects.toThrow(/went past the 4096-byte output cap.*could not confirm it stopped.*still in/);
    // Exit 3 is a definite answer: no second try.
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("stop script for one command: its own scope, short grace, POSIX shell", () => {
    const script = stopActiveCommandsScript("0123456789ab");
    const lines = script.split("\n");
    const at = (fragment: string) => lines.findIndex((line) => line.includes(fragment));
    expect(lines[0]).toBe("p='^timeout -k 5 [0-9]+ env PAPERCLIP_PCPLACE_COMMAND_ID=0123456789ab '");
    expect(script).toContain("systemctl --user show -p ControlGroup --value paperclip-cmd-0123456789ab.scope");
    expect(lines[at("$S kill -TERM $pids") + 1]).toContain("-lt 4 ]"); // 2 s grace
    expect(script).toContain('echo 1 > "$cg/cgroup.kill"');
    const result = spawnSync("sh", ["-n", "-c", script], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(inLeaseScope("true", commandUnit("0123456789ab"))).toContain(
      "--collect $x --unit=paperclip-cmd-0123456789ab.scope --slice=paperclip.slice --",
    );
  });

  it("keeps output under the cap whole and unflagged", async () => {
    queueSpawn({ code: 0, stdout: "x".repeat(2048) });
    const result = await plugin.definition.onEnvironmentExecute?.({
      driverKey: "pcplace",
      config: { ...baseConfig, maxOutputBytes: 2048 },
      lease: { providerLeaseId: "paperclip-abc123", metadata: { sshHost: "paperclip-abc123.on.pc.place", sshPort: 22007 } },
      command: "true",
      args: [],
    } as never);
    expect(result).toMatchObject({ exitCode: 0, stdout: "x".repeat(2048), stderr: "" });
    expect(result?.metadata).not.toHaveProperty("outputTruncated");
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
