import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import type { RunnerIngressEndpoint } from "@paperclipai/adapter-utils/runner-connectivity";
import pino from "pino";
import { environmentRunnerIngressErrorData, JsonRpcCallError, PluginEnvironmentRunnerIngressError } from "@paperclipai/plugin-sdk";
import { NativeRunnerIngressAcquisitionError, prepareNativeRemoteRunner, createNativeRunnerExecutionDriver } from "./native-runner-execution-driver.js";

const transport = vi.hoisted(() => ({
  register: vi.fn(),
  connect: vi.fn(),
  checkpoint: vi.fn(),
  checkpointRegistration: vi.fn(),
}));
vi.mock("../../realtime/runner-prp-ws.js", () => ({ registerRunnerPrpAuthority: transport.register }));
vi.mock("../../realtime/runner-prp-outbound.js", () => ({ connectRunnerPrpIngress: transport.connect }));
vi.mock("./native-runner-checkpoint.js", () => ({ nativeRunnerCheckpointRegistration: transport.checkpointRegistration }));

const binding = { companyId: "company", issueId: "issue", agentId: "agent", runId: "run-a" };
const authority = {} as Parameters<NonNullable<ReturnType<typeof createNativeRunnerExecutionDriver>["controlPlaneRegistration"]>>[0];
const ssh = { kind: "remote", transport: "ssh", remoteCwd: "/workspace", spec: {} } as AdapterExecutionTarget;
const sandbox = (ingress = true): AdapterExecutionTarget => ({
  kind: "remote", transport: "sandbox", remoteCwd: "/workspace", leaseId: "lease",
  effectiveCapabilities: { runnerWebSocketIngress: ingress },
} as AdapterExecutionTarget);

function endpoint(): RunnerIngressEndpoint {
  return {
    kind: "authenticated_websocket", websocketUrl: "wss://sandbox.example/runner",
    secretHeaders: [{ name: "Authorization", value: "test-ingress-secret" }], generation: "1",
    refresh: vi.fn(), close: vi.fn(async () => {}),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  transport.register.mockResolvedValue({ connectUrl: "ws://127.0.0.1/core", release: vi.fn() });
  transport.connect.mockReturnValue({ ready: Promise.resolve(), close: vi.fn(async () => {}) });
  transport.checkpointRegistration.mockReturnValue(transport.checkpoint);
  transport.checkpoint.mockResolvedValue(undefined);
});

describe("shared Runner execution driver", () => {
  it.each(["ingress", "preparation", "unknown"])("limits ingress evidence and public error serialization at %s", async phase => {
    const failure = { phase: "private_preview", httpStatus: 502 } as const;
    const raw = new JsonRpcCallError({ code: -32000, message: "fixture-private-provider-response",
      data: phase === "unknown" ? undefined : environmentRunnerIngressErrorData(new PluginEnvironmentRunnerIngressError(failure)) });
    const acquire = vi.fn(async () => { throw raw; });
    const driver = createNativeRunnerExecutionDriver({ binding, runnerIngressAuthorized: true,
      target: { ...sandbox(), getRunnerIngressEndpoint: acquire } as AdapterExecutionTarget,
      prepareRemote: async () => { if (phase === "preparation") throw raw; },
    });
    const error = await driver.controlPlaneRegistration!(authority).catch(error => error);
    if (phase === "ingress") {
      expect(error).toBeInstanceOf(NativeRunnerIngressAcquisitionError);
      expect(error.failure).toEqual(failure);
      expect(JSON.stringify(pino.stdSerializers.err(error))).not.toContain("fixture-private");
    } else expect(error).toBe(raw);
    expect(transport.connect).not.toHaveBeenCalled();
    expect(transport.register).not.toHaveBeenCalled();
  });
  it("installs both staged checkpoint writers under the business lease without acquiring endpoints", async () => {
    const prepare = vi.fn();
    const persistence = { db: {} as never, bootId: "boot-c", authorityRunId: "run-c" };
    const driver = createNativeRunnerExecutionDriver({ target: sandbox(), binding: { ...binding, runId: "run-c" },
      controllerPersistence: persistence, prepareRemote: prepare });
    const sourceIdentity = { runnerInstanceId: "runner", environmentLeaseId: "lease", normalizedSessionId: "session",
      runId: "run-a", turnId: "turn-a", itemId: "item-a" };
    const targetIdentity = { ...sourceIdentity, runId: "run-c", turnId: "turn-c", itemId: "item-c" };
    await driver.onStagedRunAttachment!(authority, { sourceIdentity, targetIdentity, templateDigest: `sha256:${"a".repeat(64)}` });
    expect(transport.checkpointRegistration).toHaveBeenCalledExactlyOnceWith({ ...persistence,
      binding: { companyId: binding.companyId, issueId: binding.issueId, runId: "run-c" } });
    expect(transport.checkpoint.mock.calls).toEqual([[authority, sourceIdentity], [authority, targetIdentity]]);
    expect(prepare).not.toHaveBeenCalled();
    expect(transport.register).not.toHaveBeenCalled();
    expect(transport.connect).not.toHaveBeenCalled();
  });

  it("installs the target writer first when restoring an already persisted stage", async () => {
    const sourceIdentity = { runnerInstanceId: "runner", environmentLeaseId: "lease", normalizedSessionId: "session",
      runId: "run-a", turnId: "turn-a", itemId: "item-a" };
    const targetIdentity = { ...sourceIdentity, runId: "run-c", turnId: "turn-c", itemId: "item-c" };
    const restored = { store: { state: { stagedRunAttachment: { sourceIdentity, targetIdentity } } } } as unknown as typeof authority;
    const driver = createNativeRunnerExecutionDriver({ target: sandbox(), binding: { ...binding, runId: "run-c" },
      controllerPersistence: { db: {} as never, bootId: "boot-c", authorityRunId: "run-c" } });
    await driver.onStagedRunAttachment!(restored, { sourceIdentity, targetIdentity, templateDigest: `sha256:${"a".repeat(64)}` });
    expect(transport.checkpoint.mock.calls).toEqual([[restored, targetIdentity], [restored, sourceIdentity]]);
    expect(transport.register).not.toHaveBeenCalled();
    expect(transport.connect).not.toHaveBeenCalled();
  });

  it("keeps local execution on the registered loopback route", async () => {
    const driver = createNativeRunnerExecutionDriver({ target: { kind: "local" }, binding });
    const connection = await driver.controlPlaneRegistration!(authority);
    expect(connection.connectUrl).toBe("ws://127.0.0.1/core");
    expect(connection.startupFailureCode).toBe("runner_local_connect_failed");
    expect(transport.register).toHaveBeenCalledWith({ ...binding, authority });
    expect(transport.connect).not.toHaveBeenCalled();
  });

  it.each([ssh, sandbox(false)])("prepares $transport before launching an outbound Runner", async target => {
    const prepare = vi.fn(async () => {});
    const launch = vi.fn();
    const read = vi.fn();
    const checkpoint = vi.fn();
    const mapCaBundle = vi.fn(async () => "/remote/ca.pem");
    const driver = createNativeRunnerExecutionDriver({
      target, binding, runnerPublicUrl: "wss://core.example", prepareRemote: prepare,
      process: { runnerProcessLauncher: launch, readRunnerState: read }, checkpoint, mapCaBundle,
    });
    const connection = await driver.controlPlaneRegistration!(authority);
    expect(prepare).toHaveBeenCalledWith("dial_wss");
    expect(connection.connection).toEqual({ mode: "connect", connectUrl: "wss://core.example/api/runner/v1/connect/run-a" });
    expect(connection.checkpoint).toBe(checkpoint);
    expect(driver.runnerProcessLauncher).toBe(launch);
    expect(driver.readRunnerState).toBe(read);
    expect(launch).not.toHaveBeenCalled();
    expect(mapCaBundle).not.toHaveBeenCalled();
    expect(transport.connect).not.toHaveBeenCalled();
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(transport.register.mock.invocationCallOrder[0]);
  });

  it("rejects invalid outbound connectivity before staging resources", async () => {
    const prepare = vi.fn();
    const driver = createNativeRunnerExecutionDriver({ target: ssh, binding, prepareRemote: prepare });
    await expect(driver.controlPlaneRegistration!(authority)).rejects.toThrow("runner_transport_ineligible");
    expect(prepare).not.toHaveBeenCalled();
  });

  it("rejects a missing CA file before preparing the remote environment", async () => {
    const prepare = vi.fn();
    const driver = createNativeRunnerExecutionDriver({
      target: ssh, binding, prepareRemote: prepare, runnerPublicUrl: "wss://core.example",
      runnerCaBundlePath: "/nonexistent/paperclip-runner-test-ca.pem",
    });
    await expect(driver.controlPlaneRegistration!(authority)).rejects.toThrow("runner_direct_wss_failed");
    expect(prepare).not.toHaveBeenCalled();
    expect(transport.register).not.toHaveBeenCalled();
  });

  it("binds an outbound CA to the process owner's filesystem", async () => {
    const mapCaBundle = vi.fn(async () => "/remote/ca.pem");
    const driver = createNativeRunnerExecutionDriver({
      target: ssh, binding, prepareRemote: async () => {}, runnerPublicUrl: "wss://core.example",
      runnerCaBundlePath: process.execPath, mapCaBundle,
    });
    const connection = await driver.controlPlaneRegistration!(authority);
    expect(mapCaBundle).toHaveBeenCalledWith(process.execPath);
    expect(connection.connection).toEqual(expect.objectContaining({ caBundlePath: "/remote/ca.pem" }));
    expect(mapCaBundle.mock.invocationCallOrder[0]).toBeLessThan(transport.register.mock.invocationCallOrder[0]);
  });

  it("does not register an authority route when CA staging fails", async () => {
    const driver = createNativeRunnerExecutionDriver({
      target: ssh, binding, prepareRemote: async () => {}, runnerPublicUrl: "wss://core.example",
      runnerCaBundlePath: process.execPath,
      mapCaBundle: async () => { throw new Error("ca_copy_failed"); },
    });
    await expect(driver.controlPlaneRegistration!(authority)).rejects.toThrow("ca_copy_failed");
    expect(transport.register).not.toHaveBeenCalled();
  });

  it("stages before acquiring ingress and waits for process dispatch before connecting", async () => {
    const ingress = endpoint();
    const acquire = vi.fn(async () => ingress);
    const prepare = vi.fn(async () => {});
    let started!: () => void;
    const processStarted = new Promise<void>(resolve => { started = resolve; });
    const driver = createNativeRunnerExecutionDriver({
      target: { ...sandbox(), getRunnerIngressEndpoint: acquire } as AdapterExecutionTarget,
      binding, runnerIngressAuthorized: true, prepareRemote: prepare, processStarted,
    });
    const connection = await driver.controlPlaneRegistration!(authority);
    expect(prepare).toHaveBeenCalledWith("listen_ws");
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(acquire.mock.invocationCallOrder[0]);
    expect(connection.connection?.mode).toBe("listen");
    await connection.activate!();
    expect(transport.connect).not.toHaveBeenCalled();
    started();
    await connection.ready!();
    expect(transport.connect).toHaveBeenCalledWith(expect.objectContaining({ authority, endpoint: ingress }));
    expect(transport.register).not.toHaveBeenCalled();
    await connection.release();
    expect(transport.connect.mock.results[0].value.close).toHaveBeenCalledOnce();
  });

  it("quiesces its ingress when the Runner's exit is committed, before release closes it", async () => {
    const quiesce = vi.fn();
    const close = vi.fn(async () => {});
    transport.connect.mockReturnValue({ ready: Promise.resolve(), quiesce, close });
    const driver = createNativeRunnerExecutionDriver({
      target: { ...sandbox(), getRunnerIngressEndpoint: async () => endpoint() } as AdapterExecutionTarget,
      binding, runnerIngressAuthorized: true, prepareRemote: async () => {}, processStarted: Promise.resolve(),
    });
    const connection = await driver.controlPlaneRegistration!(authority);
    connection.quiesce!();
    expect(quiesce).not.toHaveBeenCalled();
    await connection.activate!();
    await connection.ready!();
    connection.quiesce!();
    expect(quiesce).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    await connection.release();
    expect(close).toHaveBeenCalledOnce();
  });

  it("does not fall back to outbound WSS when sandbox ingress is unauthorized", async () => {
    const prepare = vi.fn();
    const acquire = vi.fn();
    const driver = createNativeRunnerExecutionDriver({
      target: { ...sandbox(), getRunnerIngressEndpoint: acquire } as AdapterExecutionTarget,
      binding, runnerPublicUrl: "wss://core.example", prepareRemote: prepare,
    });
    await expect(driver.controlPlaneRegistration!(authority)).rejects.toThrow("runner_ingress_unavailable");
    expect(prepare).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    expect(transport.register).not.toHaveBeenCalled();
  });

  it("closes acquired ingress when setup ends before activation", async () => {
    const ingress = endpoint();
    const driver = createNativeRunnerExecutionDriver({
      target: { ...sandbox(), getRunnerIngressEndpoint: async () => ingress } as AdapterExecutionTarget,
      binding, runnerIngressAuthorized: true, prepareRemote: async () => {}, processStarted: Promise.resolve(),
    });
    const connection = await driver.controlPlaneRegistration!(authority);
    await connection.release();
    expect(ingress.close).toHaveBeenCalledOnce();
    expect(transport.connect).not.toHaveBeenCalled();
  });

  it("uses the newly authorized run binding during warm registration", async () => {
    const beforeConnect = vi.fn(async () => {});
    const identity = { runId: "run-b" } as Parameters<NonNullable<ReturnType<typeof createNativeRunnerExecutionDriver>["controlPlaneRegistration"]>>[1];
    const driver = createNativeRunnerExecutionDriver({ target: { kind: "local" }, binding, beforeConnect });
    await driver.controlPlaneRegistration!(authority, identity);
    expect(beforeConnect).toHaveBeenCalledWith(identity, authority);
    expect(transport.register).toHaveBeenCalledWith({ ...binding, runId: "run-b", authority });
    expect(beforeConnect.mock.invocationCallOrder[0]).toBeLessThan(transport.register.mock.invocationCallOrder[0]);
  });

  it("blocks registration if warm recovery authority is no longer valid", async () => {
    const driver = createNativeRunnerExecutionDriver({
      target: { kind: "local" }, binding,
      beforeConnect: async () => { throw new Error("recovery_denied"); },
    });
    await expect(driver.controlPlaneRegistration!(authority)).rejects.toThrow("recovery_denied");
    expect(transport.register).not.toHaveBeenCalled();
  });

  it("requires exact process identity before admitting an external provider", async () => {
    const driver = createNativeRunnerExecutionDriver({
      target: ssh, binding, runnerPublicUrl: "wss://core.example", prepareRemote: async () => {},
      processIdentityReady: Promise.reject(new Error("process_identity_invalid")),
    });
    const connection = await driver.controlPlaneRegistration!(authority);
    await expect(connection.ready!()).rejects.toThrow("process_identity_invalid");
  });

  it("waits for remote process dispatch before marking direct outbound registration ready", async () => {
    let started!: () => void;
    const processStarted = new Promise<void>(resolve => { started = resolve; });
    const driver = createNativeRunnerExecutionDriver({
      target: sandbox(false), binding, runnerPublicUrl: "wss://core.example",
      prepareRemote: async () => {}, processStarted,
    });
    const connection = await driver.controlPlaneRegistration!(authority);
    expect(connection.connection?.mode).toBe("connect");
    expect(connection.ready).toBeTypeOf("function");
    let readyResolved = false;
    const readyPromise = connection.ready!().then(() => { readyResolved = true; });
    await Promise.resolve();
    expect(readyResolved).toBe(false);
    started();
    await readyPromise;
    expect(readyResolved).toBe(true);
  });
});

it("validates connectivity before resolving provider artifacts without acquiring an ingress endpoint", async () => {
  const prepare = vi.fn(async () => {});
  await expect(prepareNativeRemoteRunner({ target: ssh, runId: "run", prepareRemote: prepare })).rejects.toThrow("runner_transport_ineligible");
  expect(prepare).not.toHaveBeenCalled();
  await prepareNativeRemoteRunner({ target: sandbox(), runnerIngressAuthorized: true, runId: "run", prepareRemote: prepare });
  expect(prepare).toHaveBeenCalledExactlyOnceWith("listen_ws");
  expect(transport.connect).not.toHaveBeenCalled();
});

it("selects listen_ws_loopback and SSH tunnel for complete SSH targets when no public URL is configured", async () => {
  const fullSsh = {
    kind: "remote",
    transport: "ssh",
    remoteCwd: "/workspace",
    spec: {
      host: "100.64.0.10",
      port: 22,
      username: "runner",
      remoteWorkspacePath: "/workspace",
      remoteCwd: "/workspace",
      privateKey: null,
      knownHosts: null,
      strictHostKeyChecking: true,
    },
  } as AdapterExecutionTarget;
  const tunnelEndpoint: RunnerIngressEndpoint = {
    kind: "ssh_loopback_websocket",
    websocketUrl: "ws://127.0.0.1:54321/api/runner/v1/connect/run-a",
    secretHeaders: [],
    generation: "ssh-tunnel-1",
    refresh: vi.fn(),
    close: vi.fn(async () => {}),
  };
  const acquireSshRunnerIngress = vi.fn(async () => ({
    remotePort: 43128,
    ingress: tunnelEndpoint,
  }));
  const prepare = vi.fn(async () => {});
  let started!: () => void;
  const processStarted = new Promise<void>(resolve => { started = resolve; });

  await prepareNativeRemoteRunner({ target: fullSsh, runId: "run-a", prepareRemote: prepare });
  expect(prepare).toHaveBeenCalledExactlyOnceWith("listen_ws_loopback");
  expect(acquireSshRunnerIngress).not.toHaveBeenCalled();

  prepare.mockClear();
  const driver = createNativeRunnerExecutionDriver({
    target: fullSsh,
    binding,
    prepareRemote: prepare,
    processStarted,
    acquireSshRunnerIngress,
  });
  const connection = await driver.controlPlaneRegistration!(authority);
  expect(prepare).toHaveBeenCalledExactlyOnceWith("listen_ws_loopback");
  expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(acquireSshRunnerIngress.mock.invocationCallOrder[0]);
  expect(connection.connection).toEqual({
    mode: "listen",
    listenAddress: "127.0.0.1",
    listenPort: 43128,
    listenPath: "/api/runner/v1/connect/run-a",
  });
  await connection.activate!();
  expect(transport.connect).not.toHaveBeenCalled();
  started();
  await connection.ready!();
  expect(transport.connect).toHaveBeenCalledWith(expect.objectContaining({ authority, endpoint: tunnelEndpoint }));
  expect(transport.register).not.toHaveBeenCalled();
  await connection.release();
  expect(transport.connect.mock.results[0].value.close).toHaveBeenCalledOnce();
});

it("reuses the saved SSH listener port when reattaching a surviving runner and across warm rotations", async () => {
  const fullSsh = {
    kind: "remote",
    transport: "ssh",
    remoteCwd: "/workspace",
    spec: {
      host: "100.64.0.10",
      port: 22,
      username: "runner",
      remoteWorkspacePath: "/workspace",
      remoteCwd: "/workspace",
      privateKey: null,
      knownHosts: null,
      strictHostKeyChecking: true,
    },
  } as AdapterExecutionTarget;
  const makeEndpoint = (path: string): RunnerIngressEndpoint => ({
    kind: "ssh_loopback_websocket",
    websocketUrl: `ws://127.0.0.1:54321${path}`,
    secretHeaders: [],
    generation: "ssh-tunnel-1",
    refresh: vi.fn(),
    close: vi.fn(async () => {}),
  });
  const acquireSshRunnerIngress = vi.fn(async (input: { path: string; remotePort?: number }) => ({
    remotePort: input.remotePort ?? 43210,
    ingress: makeEndpoint(input.path),
  }));
  const readRunnerState = vi.fn(async () => ({ listenerAddress: "127.0.0.1:43210" }));
  const adoptedDriver = createNativeRunnerExecutionDriver({
    target: fullSsh,
    binding,
    prepareRemote: vi.fn(async () => {}),
    processStarted: Promise.resolve(),
    acquireSshRunnerIngress,
    process: {
      readRunnerState,
      adoptExistingRunner: {
        pid: 1234,
        processGroupId: 1234,
        startedAt: "2026-01-01T00:00:00.000Z",
        isAlive: () => true,
      },
    },
  });

  const adopted = await adoptedDriver.controlPlaneRegistration!(authority);
  expect(readRunnerState).toHaveBeenCalledOnce();
  expect(acquireSshRunnerIngress).toHaveBeenCalledWith(
    expect.objectContaining({
      path: "/api/runner/v1/connect/run-a",
      remotePort: 43210,
    }),
  );
  expect(adopted.connection).toEqual({
    mode: "listen",
    listenAddress: "127.0.0.1",
    listenPort: 43210,
    listenPath: "/api/runner/v1/connect/run-a",
  });

  const rotated = await adoptedDriver.controlPlaneRegistration!(authority, {
    runId: "run-b",
  } as Parameters<NonNullable<ReturnType<typeof createNativeRunnerExecutionDriver>["controlPlaneRegistration"]>>[1]);
  expect(acquireSshRunnerIngress).toHaveBeenLastCalledWith(
    expect.objectContaining({
      path: "/api/runner/v1/connect/run-b",
      remotePort: 43210,
    }),
  );
  expect(rotated.connection).toEqual({
    mode: "listen",
    listenAddress: "127.0.0.1",
    listenPort: 43210,
    listenPath: "/api/runner/v1/connect/run-b",
  });
  await adopted.release();
  await rotated.release();

  const missingPortDriver = createNativeRunnerExecutionDriver({
    target: fullSsh,
    binding,
    prepareRemote: vi.fn(async () => {}),
    processStarted: Promise.resolve(),
    acquireSshRunnerIngress,
    process: {
      readRunnerState: vi.fn(async () => ({})),
      adoptExistingRunner: {
        pid: 1234,
        processGroupId: 1234,
        startedAt: "2026-01-01T00:00:00.000Z",
        isAlive: () => true,
      },
    },
  });
  await expect(missingPortDriver.controlPlaneRegistration!(authority)).rejects.toThrow(
    "adopted SSH runner listener port is unavailable",
  );
});

it("survives a mid-run controller restart over SSH by reconnecting to the saved listener port and refuses previous-release state without one", async () => {
  const fullSsh = {
    kind: "remote",
    transport: "ssh",
    remoteCwd: "/workspace",
    spec: {
      host: "100.64.0.10",
      port: 22,
      username: "runner",
      remoteWorkspacePath: "/workspace",
      remoteCwd: "/workspace",
      privateKey: null,
      knownHosts: null,
      strictHostKeyChecking: true,
    },
  } as AdapterExecutionTarget;
  const allocatedPorts = [43299, 43999];
  const makeEndpoint = (path: string, generation: string): RunnerIngressEndpoint => ({
    kind: "ssh_loopback_websocket",
    websocketUrl: `ws://127.0.0.1:54399${path}`,
    secretHeaders: [],
    generation,
    refresh: vi.fn(),
    close: vi.fn(async () => {}),
  });
  const acquireSshRunnerIngress = vi.fn(async (input: { path: string; remotePort?: number }) => {
    const remotePort = input.remotePort ?? allocatedPorts.shift()!;
    return {
      remotePort,
      ingress: makeEndpoint(input.path, `ssh-tunnel-${remotePort}`),
    };
  });

  const initialDriver = createNativeRunnerExecutionDriver({
    target: fullSsh,
    binding,
    prepareRemote: vi.fn(async () => {}),
    processStarted: Promise.resolve(),
    acquireSshRunnerIngress,
  });
  const initialRegistration = await initialDriver.controlPlaneRegistration!(authority);
  expect(initialRegistration.connection).toEqual({
    mode: "listen",
    listenAddress: "127.0.0.1",
    listenPort: 43299,
    listenPath: "/api/runner/v1/connect/run-a",
  });
  await initialRegistration.activate!();
  await initialRegistration.ready!();

  const persistedRunnerState: Record<string, unknown> = {
    schema: "paperclip.runner.durable.state.v1",
    runId: "run-a",
    lifecycle: "ready",
    listenerAddress: `127.0.0.1:${initialRegistration.connection!.mode === "listen" ? initialRegistration.connection!.listenPort : 0}`,
  };
  await initialRegistration.release("detach");

  acquireSshRunnerIngress.mockClear();
  const restartedDriver = createNativeRunnerExecutionDriver({
    target: fullSsh,
    binding,
    prepareRemote: vi.fn(async () => {}),
    processStarted: Promise.resolve(),
    acquireSshRunnerIngress,
    process: {
      readRunnerState: vi.fn(async () => persistedRunnerState),
      adoptExistingRunner: {
        pid: 4321,
        processGroupId: 4321,
        startedAt: "2026-01-01T00:00:00.000Z",
        isAlive: () => true,
      },
    },
  });
  const reattached = await restartedDriver.controlPlaneRegistration!(authority);
  expect(acquireSshRunnerIngress).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      path: "/api/runner/v1/connect/run-a",
      remotePort: 43299,
    }),
  );
  expect(allocatedPorts).toEqual([43999]);
  expect(reattached.connection).toEqual({
    mode: "listen",
    listenAddress: "127.0.0.1",
    listenPort: 43299,
    listenPath: "/api/runner/v1/connect/run-a",
  });
  await reattached.activate!();
  await reattached.ready!();
  await reattached.release();

  const previousReleaseState: Record<string, unknown> = {
    schema: "paperclip.runner.durable.state.v1",
    runId: "run-a",
    lifecycle: "ready",
  };
  const previousReleaseSnapshot = structuredClone(previousReleaseState);
  acquireSshRunnerIngress.mockClear();
  const legacyAdoptedDriver = createNativeRunnerExecutionDriver({
    target: fullSsh,
    binding,
    prepareRemote: vi.fn(async () => {}),
    processStarted: Promise.resolve(),
    acquireSshRunnerIngress,
    process: {
      readRunnerState: vi.fn(async () => previousReleaseState),
      adoptExistingRunner: {
        pid: 4321,
        processGroupId: 4321,
        startedAt: "2026-01-01T00:00:00.000Z",
        isAlive: () => true,
      },
    },
  });
  await expect(legacyAdoptedDriver.controlPlaneRegistration!(authority)).rejects.toThrow(
    "runner_ingress_unavailable: adopted SSH runner listener port is unavailable",
  );
  expect(acquireSshRunnerIngress).not.toHaveBeenCalled();
  expect(previousReleaseState).toEqual(previousReleaseSnapshot);
});

describe("listen_ws launch-preparation overlap", () => {
  it("runs beforeConnect fail-closed before overlapping checkpoint persistence with artifact preparation while preserving artifacts-before-ingress order", async () => {
    let arrived = 0;
    let releaseBoth!: () => void;
    const barrier = new Promise<void>(resolve => { releaseBoth = resolve; });
    const arrive = async () => {
      arrived += 1;
      if (arrived === 2) releaseBoth();
      await Promise.race([
        barrier,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error("expected checkpoint persistence and artifact preparation to overlap concurrently")), 1_000),
        ),
      ]);
    };

    const order: string[] = [];
    const ingressEndpoint = endpoint();
    const persistence = { db: {} as never, bootId: "boot-overlap", authorityRunId: "run-a" };
    transport.checkpoint.mockImplementationOnce(async () => {
      await arrive();
    });
    const driver = createNativeRunnerExecutionDriver({
      binding,
      runnerIngressAuthorized: true,
      processStarted: Promise.resolve(),
      controllerPersistence: persistence,
      target: {
        ...sandbox(),
        getRunnerIngressEndpoint: async () => {
          order.push("ingress");
          return ingressEndpoint;
        },
      } as AdapterExecutionTarget,
      beforeConnect: async () => {
        order.push("beforeConnect");
      },
      prepareRemote: async () => {
        await arrive();
        order.push("artifacts");
      },
    });

    const registration = await driver.controlPlaneRegistration!(authority);
    expect(arrived).toBe(2);
    expect(order).toEqual(["beforeConnect", "artifacts", "ingress"]);
    expect(registration.connection).toMatchObject({ mode: "listen" });
    await registration.release();
  });

  it("fails closed on beforeConnect refusal without staging artifacts or acquiring ingress", async () => {
    const beforeConnectError = new Error("recovery_revalidation_refused");
    const prepareRemote = vi.fn(async () => undefined);
    const getRunnerIngressEndpoint = vi.fn(async () => endpoint());
    const driver = createNativeRunnerExecutionDriver({
      binding,
      runnerIngressAuthorized: true,
      processStarted: Promise.resolve(),
      controllerPersistence: { db: {} as never, bootId: "boot-deny", authorityRunId: "run-a" },
      target: {
        ...sandbox(),
        getRunnerIngressEndpoint,
      } as AdapterExecutionTarget,
      beforeConnect: async () => {
        throw beforeConnectError;
      },
      prepareRemote,
    });

    await expect(driver.controlPlaneRegistration!(authority)).rejects.toBe(beforeConnectError);
    expect(prepareRemote).not.toHaveBeenCalled();
    expect(getRunnerIngressEndpoint).not.toHaveBeenCalled();
    expect(transport.checkpoint).not.toHaveBeenCalled();
  });

  it("closes an acquired ingress endpoint when checkpoint persistence fails and skips ingress when artifact preparation fails", async () => {
    const ingressClose = vi.fn(async () => {
      throw new Error("close_failed");
    });
    const ingressEndpoint = { ...endpoint(), close: ingressClose };
    const checkpointError = new Error("checkpoint_registration_denied");
    const artifactError = new Error("artifact_prepare_failed");

    transport.checkpoint.mockRejectedValueOnce(checkpointError);
    const driverCheckpointFail = createNativeRunnerExecutionDriver({
      binding,
      runnerIngressAuthorized: true,
      processStarted: Promise.resolve(),
      controllerPersistence: { db: {} as never, bootId: "boot-fail", authorityRunId: "run-a" },
      target: {
        ...sandbox(),
        getRunnerIngressEndpoint: async () => ingressEndpoint,
      } as AdapterExecutionTarget,
      prepareRemote: async () => undefined,
    });

    await expect(driverCheckpointFail.controlPlaneRegistration!(authority)).rejects.toBe(checkpointError);
    expect(ingressClose).toHaveBeenCalledTimes(1);

    const getRunnerIngressEndpoint = vi.fn(async () => ingressEndpoint);
    const driverArtifactFail = createNativeRunnerExecutionDriver({
      binding,
      runnerIngressAuthorized: true,
      processStarted: Promise.resolve(),
      controllerPersistence: { db: {} as never, bootId: "boot-art-fail", authorityRunId: "run-a" },
      target: {
        ...sandbox(),
        getRunnerIngressEndpoint,
      } as AdapterExecutionTarget,
      prepareRemote: async () => {
        throw artifactError;
      },
    });

    await expect(driverArtifactFail.controlPlaneRegistration!(authority)).rejects.toBe(artifactError);
    expect(getRunnerIngressEndpoint).not.toHaveBeenCalled();
  });
});
