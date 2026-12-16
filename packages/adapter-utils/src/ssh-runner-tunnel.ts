import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { createSshAuthArgs, runSshCommand, type SshConnectionConfig, type SshRemoteExecutionSpec } from "./ssh.js";
import { hasSshTunnelSpec, parseLoopbackListenerPort, type RunnerIngressEndpoint } from "./runner-connectivity.js";

export { hasSshTunnelSpec, parseLoopbackListenerPort };

const DEFAULT_TUNNEL_READY_TIMEOUT_MS = 15_000;
const DEFAULT_PORT_ALLOCATION_TIMEOUT_MS = 10_000;
const MAX_LOCAL_BIND_ATTEMPTS = 3;
const MAX_STDERR_TAIL_BYTES = 4_096;
const CLOSE_KILL_GRACE_MS = 2_000;
const RUNNER_CONNECT_PATH_PATTERN = /^\/api\/runner\/v1\/connect\/[A-Za-z0-9._-]+$/;
const REMOTE_ALLOCATE_PORT_SCRIPT = [
  "if command -v python3 >/dev/null 2>&1; then",
  "  python3 -c 'import socket; s=socket.socket(); s.bind((\"127.0.0.1\",0)); print(s.getsockname()[1]); s.close()'",
  "elif command -v node >/dev/null 2>&1; then",
  "  node -e 'const s=require(\"net\").createServer();s.listen(0,\"127.0.0.1\",()=>{console.log(s.address().port);s.close()})'",
  "elif command -v perl >/dev/null 2>&1; then",
  "  perl -MSocket -e 'socket(S,PF_INET,SOCK_STREAM,0); bind(S,pack_sockaddr_in(0,inet_aton(\"127.0.0.1\"))); print((unpack_sockaddr_in(getsockname(S)))[0],\"\\n\")'",
  "else",
  "  exit 127",
  "fi",
].join("\n");

export interface SshTunnelSpawnProcess {
  (command: string, args: readonly string[]): ChildProcess;
}

export async function allocateRemoteSshLoopbackPort(
  spec: SshConnectionConfig,
  options: { timeoutMs?: number } = {},
): Promise<number> {
  if (!hasSshTunnelSpec(spec as SshRemoteExecutionSpec)) {
    throw new Error("runner_transport_ineligible: invalid SSH target for port allocation");
  }
  const result = await runSshCommand(spec, REMOTE_ALLOCATE_PORT_SCRIPT, {
    timeoutMs: options.timeoutMs ?? DEFAULT_PORT_ALLOCATION_TIMEOUT_MS,
    maxBuffer: 16_384,
  });
  const line = result.stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
  const port = Number(line);
  if (!/^\d+$/.test(line) || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("runner_ingress_unavailable: could not allocate a remote loopback port over SSH");
  }
  return port;
}

async function reserveLocalLoopbackPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("runner_ingress_unavailable: failed to reserve local loopback port")));
        return;
      }
      const { port } = address;
      server.close((closeError) => {
        if (closeError) reject(closeError);
        else resolve(port);
      });
    });
  });
}

function appendTail(current: string, chunk: string): string {
  const combined = current + chunk;
  if (combined.length <= MAX_STDERR_TAIL_BYTES) return combined;
  return combined.slice(combined.length - MAX_STDERR_TAIL_BYTES);
}

function isLocalBindConflict(stderr: string): boolean {
  return /Address already in use|Could not request local forwarding|Cannot assign requested address/i.test(stderr);
}

async function stopTunnelChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };
    child.once("exit", finish);
    child.once("error", finish);
    const killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        finish();
      }
    }, CLOSE_KILL_GRACE_MS);
    killTimer.unref?.();
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
    }
  });
}

async function startSingleSshTunnel(input: {
  spec: SshConnectionConfig;
  remotePort: number;
  readyTimeoutMs: number;
  reserveLocalPort: () => Promise<number>;
  spawnProcess: SshTunnelSpawnProcess;
}): Promise<{ localPort: number; isAlive: () => boolean; close: () => Promise<void> }> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < MAX_LOCAL_BIND_ATTEMPTS; attempt += 1) {
    const localPort = await input.reserveLocalPort();
    const auth = await createSshAuthArgs(input.spec);
    let authCleaned = false;
    const cleanupAuth = async () => {
      if (authCleaned) return;
      authCleaned = true;
      await auth.cleanup();
    };
    const args = [
      ...auth.args,
      "-o",
      "ControlMaster=no",
      "-o",
      "LogLevel=DEBUG1",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "-N",
      "-T",
      "-L",
      `127.0.0.1:${localPort}:127.0.0.1:${input.remotePort}`,
      "-p",
      String(input.spec.port),
      "--",
      `${input.spec.username}@${input.spec.host}`,
    ];
    let child: ChildProcess;
    try {
      child = input.spawnProcess("ssh", args);
    } catch (error) {
      await cleanupAuth();
      throw error;
    }
    let exited = false;
    child.once("exit", () => {
      exited = true;
      void cleanupAuth();
    });
    child.once("error", () => {
      exited = true;
      void cleanupAuth();
    });
    let stderrTail = "";
    const readyResult = await new Promise<{ ok: true } | { ok: false; retryable: boolean; error: Error }>((resolve) => {
      let settled = false;
      const finish = (outcome: { ok: true } | { ok: false; retryable: boolean; error: Error }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off("error", onError);
        child.off("exit", onExit);
        resolve(outcome);
      };
      const onError = (error: Error) => {
        finish({
          ok: false,
          retryable: false,
          error: new Error(`runner_ingress_unavailable: SSH tunnel failed to start (${error.message})`),
        });
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        const retryable = isLocalBindConflict(stderrTail);
        const detail = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
        finish({
          ok: false,
          retryable,
          error: new Error(`runner_ingress_unavailable: SSH tunnel exited before ready (${detail})`),
        });
      };
      const timer = setTimeout(() => {
        finish({
          ok: false,
          retryable: false,
          error: new Error("runner_ingress_unavailable: timed out waiting for SSH runner tunnel"),
        });
      }, input.readyTimeoutMs);
      timer.unref?.();
      child.once("error", onError);
      child.once("exit", onExit);
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderrTail = appendTail(stderrTail, typeof chunk === "string" ? chunk : chunk.toString("utf8"));
        if (!settled && stderrTail.includes("Entering interactive session.")) {
          finish({ ok: true });
        }
      });
    });

    if (readyResult.ok) {
      await cleanupAuth();
      let closed = false;
      return {
        localPort,
        isAlive: () => !closed && !exited && child.exitCode === null && child.signalCode === null,
        close: async () => {
          if (closed) return;
          closed = true;
          await stopTunnelChild(child);
          await cleanupAuth();
        },
      };
    }

    await stopTunnelChild(child);
    await cleanupAuth();
    lastError = readyResult.error;
    if (!readyResult.retryable) {
      throw lastError;
    }
  }
  throw lastError ?? new Error("runner_ingress_unavailable: could not bind local SSH tunnel port");
}

export async function openSshLocalForwardTunnel(input: {
  spec: SshConnectionConfig;
  remotePort: number;
  path: string;
  readyTimeoutMs?: number;
  reserveLocalPort?: () => Promise<number>;
  spawnProcess?: SshTunnelSpawnProcess;
}): Promise<RunnerIngressEndpoint> {
  if (!hasSshTunnelSpec(input.spec as SshRemoteExecutionSpec)) {
    throw new Error("runner_transport_ineligible: invalid SSH target for runner tunnel");
  }
  if (!Number.isInteger(input.remotePort) || input.remotePort < 1 || input.remotePort > 65535) {
    throw new Error("runner_ingress_unavailable: invalid remote runner port");
  }
  if (!RUNNER_CONNECT_PATH_PATTERN.test(input.path)) {
    throw new Error("runner_ingress_unavailable: invalid runner connect path");
  }
  const readyTimeoutMs = input.readyTimeoutMs ?? DEFAULT_TUNNEL_READY_TIMEOUT_MS;
  const reserveLocalPort = input.reserveLocalPort ?? reserveLocalLoopbackPort;
  const spawnProcess: SshTunnelSpawnProcess =
    input.spawnProcess ?? ((command, args) => spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] }));

  let generation = 0;
  const openNext = async (): Promise<RunnerIngressEndpoint> => {
    const tunnel = await startSingleSshTunnel({
      spec: input.spec,
      remotePort: input.remotePort,
      readyTimeoutMs,
      reserveLocalPort,
      spawnProcess,
    });
    generation += 1;
    let closed = false;
    let refreshedEndpoint: RunnerIngressEndpoint | null = null;
    const endpoint: RunnerIngressEndpoint = {
      kind: "ssh_loopback_websocket",
      websocketUrl: `ws://127.0.0.1:${tunnel.localPort}${input.path}`,
      secretHeaders: [],
      generation: `ssh-tunnel-${generation}`,
      needsRefresh: () => closed || !tunnel.isAlive(),
      refresh: async () => {
        if (closed) throw new Error("runner_ingress_unavailable: SSH runner tunnel is closed");
        await tunnel.close();
        const next = await openNext();
        if (closed) {
          await next.close();
          throw new Error("runner_ingress_unavailable: SSH runner tunnel was closed during refresh");
        }
        refreshedEndpoint = next;
        return next;
      },
      close: async () => {
        closed = true;
        await tunnel.close();
        if (refreshedEndpoint) await refreshedEndpoint.close();
      },
    };
    return endpoint;
  };
  return await openNext();
}

export async function acquireSshRunnerIngress(input: {
  spec: SshRemoteExecutionSpec;
  path: string;
  remotePort?: number;
  readyTimeoutMs?: number;
  allocateRemotePort?: (spec: SshConnectionConfig) => Promise<number>;
  openTunnel?: typeof openSshLocalForwardTunnel;
}): Promise<{ remotePort: number; ingress: RunnerIngressEndpoint }> {
  const allocatePort = input.allocateRemotePort ?? allocateRemoteSshLoopbackPort;
  const openTunnel = input.openTunnel ?? openSshLocalForwardTunnel;
  const remotePort =
    input.remotePort !== undefined ? input.remotePort : await allocatePort(input.spec);
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
    throw new Error("runner_ingress_unavailable: invalid remote runner port");
  }
  const ingress = await openTunnel({
    spec: input.spec,
    remotePort,
    path: input.path,
    readyTimeoutMs: input.readyTimeoutMs,
  });
  return { remotePort, ingress };
}
