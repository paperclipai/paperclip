import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  acquireSshRunnerIngress,
  hasSshTunnelSpec,
  openSshLocalForwardTunnel,
  parseLoopbackListenerPort,
} from "./ssh-runner-tunnel.js";
import type { SshRemoteExecutionSpec } from "./ssh.js";

const validSpec: SshRemoteExecutionSpec = {
  host: "100.64.0.10",
  port: 22,
  username: "runner",
  remoteWorkspacePath: "/workspace",
  remoteCwd: "/workspace",
  privateKey: null,
  knownHosts: null,
  strictHostKeyChecking: true,
};

function fakeChild() {
  const emitter = new EventEmitter();
  const stderr = new PassThrough();
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  const kill = vi.fn((signal?: NodeJS.Signals) => {
    if (exitCode !== null || signalCode !== null) return true;
    signalCode = signal ?? "SIGTERM";
    queueMicrotask(() => emitter.emit("exit", null, signalCode));
    return true;
  });
  const child = Object.assign(emitter, {
    stderr,
    kill,
    finishWithCode(code: number) {
      exitCode = code;
      emitter.emit("exit", code, null);
    },
  });
  Object.defineProperties(child, {
    exitCode: { get: () => exitCode },
    signalCode: { get: () => signalCode },
  });
  return child as unknown as ChildProcess & {
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
    finishWithCode: (code: number) => void;
  };
}

describe("SSH runner tunnel", () => {
  it("validates SSH tunnel specs and rejects option-like host or username", () => {
    expect(hasSshTunnelSpec(validSpec)).toBe(true);
    expect(hasSshTunnelSpec({})).toBe(false);
    expect(hasSshTunnelSpec({ ...validSpec, host: "-oProxyCommand=bad" })).toBe(false);
    expect(hasSshTunnelSpec({ ...validSpec, username: "-bad" })).toBe(false);
    expect(hasSshTunnelSpec({ ...validSpec, port: 0 })).toBe(false);
    expect(parseLoopbackListenerPort("127.0.0.1:43128")).toBe(43128);
    expect(parseLoopbackListenerPort("0.0.0.0:43128")).toBeNull();
    expect(parseLoopbackListenerPort("127.0.0.1:0")).toBeNull();
    expect(parseLoopbackListenerPort("127.0.0.1:70000")).toBeNull();
    expect(parseLoopbackListenerPort(null)).toBeNull();
  });

  it("opens an SSH local forward, refreshes with a new child, and closes cleanly", async () => {
    const children: Array<ReturnType<typeof fakeChild>> = [];
    const spawnCalls: Array<{ command: string; args: readonly string[] }> = [];
    const ports = [54101, 54102];
    const spawnProcess = vi.fn((command: string, args: readonly string[]) => {
      spawnCalls.push({ command, args });
      const child = fakeChild();
      children.push(child);
      queueMicrotask(() => {
        child.stderr.write("debug1: Local forwarding listening on 127.0.0.1 port 54101.\r\n");
        child.stderr.write("debug1: Entering interactive session.\r\n");
      });
      return child;
    });

    const endpoint = await openSshLocalForwardTunnel({
      spec: validSpec,
      remotePort: 43128,
      path: "/api/runner/v1/connect/run-1",
      reserveLocalPort: async () => ports.shift()!,
      spawnProcess,
    });

    expect(endpoint.kind).toBe("ssh_loopback_websocket");
    expect(endpoint.websocketUrl).toBe("ws://127.0.0.1:54101/api/runner/v1/connect/run-1");
    expect(endpoint.secretHeaders).toEqual([]);
    expect(endpoint.generation).toBe("ssh-tunnel-1");
    expect(endpoint.needsRefresh?.()).toBe(false);
    expect(spawnCalls[0]?.command).toBe("ssh");
    expect(spawnCalls[0]?.args).toEqual(
      expect.arrayContaining([
        "ControlMaster=no",
        "LogLevel=DEBUG1",
        "ExitOnForwardFailure=yes",
        "-N",
        "-T",
        "-L",
        "127.0.0.1:54101:127.0.0.1:43128",
        "--",
        "runner@100.64.0.10",
      ]),
    );

    children[0]?.finishWithCode(255);
    expect(endpoint.needsRefresh?.()).toBe(true);

    const refreshed = await endpoint.refresh();
    expect(refreshed.websocketUrl).toBe("ws://127.0.0.1:54102/api/runner/v1/connect/run-1");
    expect(refreshed.generation).toBe("ssh-tunnel-2");
    expect(refreshed.needsRefresh?.()).toBe(false);

    await refreshed.close();
    expect(children[1]?.kill).toHaveBeenCalledWith("SIGTERM");
    expect(refreshed.needsRefresh?.()).toBe(true);
  });

  it("reuses an explicit remotePort without allocating a fresh one", async () => {
    const allocateRemotePort = vi.fn(async () => 49999);
    const openTunnel = vi.fn(async (input: Parameters<typeof openSshLocalForwardTunnel>[0]) => {
      const endpoint = {
        kind: "ssh_loopback_websocket" as const,
        websocketUrl: `ws://127.0.0.1:54500${input.path}`,
        secretHeaders: [],
        generation: "ssh-tunnel-1",
        needsRefresh: () => false,
        refresh: async () => endpoint,
        close: async () => undefined,
      };
      return endpoint;
    });
    const acquired = await acquireSshRunnerIngress({
      spec: validSpec,
      path: "/api/runner/v1/connect/run-reattach",
      remotePort: 43210,
      allocateRemotePort,
      openTunnel,
    });
    expect(allocateRemotePort).not.toHaveBeenCalled();
    expect(openTunnel).toHaveBeenCalledWith(
      expect.objectContaining({
        spec: validSpec,
        remotePort: 43210,
        path: "/api/runner/v1/connect/run-reattach",
      }),
    );
    expect(acquired.remotePort).toBe(43210);
  });

  it("retries local bind conflicts with a fresh loopback port", async () => {
    const ports = [54201, 54202];
    let call = 0;
    const spawnProcess = vi.fn(() => {
      const child = fakeChild();
      call += 1;
      if (call === 1) {
        queueMicrotask(() => {
          child.stderr.write("bind [127.0.0.1]:54201: Address already in use\r\n");
          child.finishWithCode(255);
        });
      } else {
        queueMicrotask(() => {
          child.stderr.write("debug1: Entering interactive session.\r\n");
        });
      }
      return child;
    });

    const endpoint = await openSshLocalForwardTunnel({
      spec: validSpec,
      remotePort: 43129,
      path: "/api/runner/v1/connect/run-2",
      reserveLocalPort: async () => ports.shift()!,
      spawnProcess,
    });
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    expect(endpoint.websocketUrl).toBe("ws://127.0.0.1:54202/api/runner/v1/connect/run-2");
    await endpoint.close();
  });

  it("fails immediately on non-retryable auth failure and rejects invalid inputs", async () => {
    const spawnProcess = vi.fn(() => {
      const child = fakeChild();
      queueMicrotask(() => {
        child.stderr.write("Permission denied (publickey).\r\n");
        child.finishWithCode(255);
      });
      return child;
    });
    await expect(
      openSshLocalForwardTunnel({
        spec: validSpec,
        remotePort: 43129,
        path: "/api/runner/v1/connect/run-3",
        reserveLocalPort: async () => 54301,
        spawnProcess,
      }),
    ).rejects.toThrow("runner_ingress_unavailable");
    expect(spawnProcess).toHaveBeenCalledOnce();

    await expect(
      openSshLocalForwardTunnel({
        spec: validSpec,
        remotePort: 43129,
        path: "/api/runner/v1/connect/run-3?token=leak",
        reserveLocalPort: async () => 54302,
        spawnProcess,
      }),
    ).rejects.toThrow("runner_ingress_unavailable");
  });
});
