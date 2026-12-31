import { describe, expect, it, vi } from "vitest";
import type { AdapterExecutionTarget } from "./execution-target.js";
import {
  buildDirectRunnerConnectUrl,
  resolveConfiguredRunnerPublicUrl,
  resolvePaperclipRunnerTransport,
  type RunnerIngressEndpoint,
} from "./runner-connectivity.js";

const capabilities = {
  reusableLeases: false,
  nativeSyncIn: false,
  nativeSyncOut: false,
  persistentProcessSessions: true,
  independentControlCommands: true,
  incrementalSessionOutput: true,
  concurrentSyncOperations: false,
  duplexCommandStream: false,
  runnerWebSocketIngress: true,
} as const;

function ingress(): RunnerIngressEndpoint {
  const endpoint: RunnerIngressEndpoint = {
    kind: "authenticated_websocket",
    websocketUrl:
      "wss://43127-sandbox.proxy.daytona.test/api/runner/v1/connect/00000000-0000-4000-8000-000000000001",
    secretHeaders: [{ name: "X-Daytona-Preview-Token", value: "secret" }],
    generation: "generation-1",
    refresh: async () => endpoint,
    close: async () => undefined,
  };
  return endpoint;
}

describe("paperclip runner transport routing", () => {
  it("keeps same-host runnerd on plaintext loopback", async () => {
    const result = await resolvePaperclipRunnerTransport({
      target: { kind: "local" },
      runId: "00000000-0000-4000-8000-000000000001",
      localConnectUrl:
        "ws://127.0.0.1:3100/api/runner/v1/connect/00000000-0000-4000-8000-000000000001",
      runnerIngressAuthorized: false,
    });
    expect(result.mode).toBe("local_loopback");
  });

  it("selects provider ingress for Daytona-style capability even when a public URL exists", async () => {
    const getRunnerIngressEndpoint = vi.fn(async () => ingress());
    const target: AdapterExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "daytona",
      remoteCwd: "/workspace",
      leaseId: "lease-1",
      effectiveCapabilities: capabilities,
      getRunnerIngressEndpoint,
    };
    const result = await resolvePaperclipRunnerTransport({
      target,
      runId: "00000000-0000-4000-8000-000000000001",
      localConnectUrl: "ws://127.0.0.1/unused",
      runnerPublicUrl: "wss://paperclip.example.test",
      runnerIngressAuthorized: true,
    });
    expect(result.mode).toBe("provider_ingress");
    expect(getRunnerIngressEndpoint).toHaveBeenCalledOnce();
  });

  it("accepts the deprecated ingress input alias for existing consumers", async () => {
    const target: AdapterExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "daytona",
      remoteCwd: "/workspace",
      leaseId: "lease-legacy",
      effectiveCapabilities: capabilities,
      getRunnerIngressEndpoint: vi.fn(async () => ingress()),
    };

    const result = await resolvePaperclipRunnerTransport({
      target,
      runId: "00000000-0000-4000-8000-000000000001",
      localConnectUrl: "ws://127.0.0.1/unused",
      enableRunnerPreviewIngress: true,
    });

    expect(result.mode).toBe("provider_ingress");
  });

  it("lets resolved authorization override the deprecated ingress alias", async () => {
    const getRunnerIngressEndpoint = vi.fn(async () => ingress());
    const target: AdapterExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "daytona",
      remoteCwd: "/workspace",
      leaseId: "lease-1",
      effectiveCapabilities: capabilities,
      getRunnerIngressEndpoint,
    };
    await expect(
      resolvePaperclipRunnerTransport({
        target,
        runId: "00000000-0000-4000-8000-000000000001",
        localConnectUrl: "ws://127.0.0.1/unused",
        runnerPublicUrl: "wss://paperclip.example.test",
        runnerIngressAuthorized: false,
        enableRunnerPreviewIngress: true,
      }),
    ).rejects.toMatchObject({ code: "runner_ingress_unavailable" });
    const missingAuthorization = {
      target,
      runId: "00000000-0000-4000-8000-000000000002",
      localConnectUrl: "ws://127.0.0.1/unused",
    } as Parameters<typeof resolvePaperclipRunnerTransport>[0];
    await expect(
      resolvePaperclipRunnerTransport(missingAuthorization),
    ).rejects.toMatchObject({ code: "runner_ingress_unavailable" });
    expect(getRunnerIngressEndpoint).not.toHaveBeenCalled();
  });

  it("selects direct WSS only for a remote target with an explicit URL", async () => {
    const target: AdapterExecutionTarget = {
      kind: "remote",
      transport: "ssh",
      remoteCwd: "/workspace",
      spec: {
        host: "runner.internal",
        port: 22,
        username: "runner",
        remoteWorkspacePath: "/workspace",
        remoteCwd: "/workspace",
        privateKey: null,
        knownHosts: null,
        strictHostKeyChecking: true,
      },
    };
    const result = await resolvePaperclipRunnerTransport({
      target,
      runId: "00000000-0000-4000-8000-000000000001",
      localConnectUrl: "ws://127.0.0.1/unused",
      runnerPublicUrl: "wss://paperclip.example.test/runner-base/",
      runnerCaBundlePath: "/etc/paperclip/runner-ca.pem",
      runnerIngressAuthorized: false,
    });
    expect(result).toEqual({
      mode: "direct_outbound",
      connectUrl:
        "wss://paperclip.example.test/runner-base/api/runner/v1/connect/00000000-0000-4000-8000-000000000001",
      caBundlePath: "/etc/paperclip/runner-ca.pem",
    });
  });

  it("selects an SSH loopback tunnel for SSH targets when no public URL is set", async () => {
    const tunnelEndpoint: RunnerIngressEndpoint = {
      kind: "ssh_loopback_websocket",
      websocketUrl:
        "ws://127.0.0.1:54321/api/runner/v1/connect/00000000-0000-4000-8000-000000000001",
      secretHeaders: [],
      generation: "ssh-tunnel-1",
      refresh: async () => tunnelEndpoint,
      close: async () => undefined,
    };
    const acquireSshRunnerIngress = vi.fn(async () => ({
      remotePort: 43128,
      ingress: tunnelEndpoint,
    }));
    const target: AdapterExecutionTarget = {
      kind: "remote",
      transport: "ssh",
      remoteCwd: "/workspace",
      spec: {
        host: "runner.internal",
        port: 22,
        username: "runner",
        remoteWorkspacePath: "/workspace",
        remoteCwd: "/workspace",
        privateKey: null,
        knownHosts: null,
        strictHostKeyChecking: true,
      },
    };
    const result = await resolvePaperclipRunnerTransport({
      target,
      runId: "00000000-0000-4000-8000-000000000001",
      localConnectUrl: "ws://127.0.0.1/unused",
      runnerIngressAuthorized: false,
      acquireSshRunnerIngress,
    });
    expect(acquireSshRunnerIngress).toHaveBeenCalledWith({
      spec: target.spec,
      path: "/api/runner/v1/connect/00000000-0000-4000-8000-000000000001",
    });
    expect(result).toEqual({
      mode: "ssh_tunnel",
      listenAddress: "127.0.0.1",
      listenPort: 43128,
      listenPath: "/api/runner/v1/connect/00000000-0000-4000-8000-000000000001",
      ingress: tunnelEndpoint,
    });

    acquireSshRunnerIngress.mockClear();
    await resolvePaperclipRunnerTransport({
      target,
      runId: "00000000-0000-4000-8000-000000000001",
      localConnectUrl: "ws://127.0.0.1/unused",
      runnerIngressAuthorized: false,
      acquireSshRunnerIngress,
      sshRunnerRemotePort: 43128,
    });
    expect(acquireSshRunnerIngress).toHaveBeenCalledWith({
      spec: target.spec,
      path: "/api/runner/v1/connect/00000000-0000-4000-8000-000000000001",
      remotePort: 43128,
    });

    await expect(
      resolvePaperclipRunnerTransport({
        target,
        runId: "00000000-0000-4000-8000-000000000001",
        localConnectUrl: "ws://127.0.0.1/unused",
        runnerIngressAuthorized: false,
      }),
    ).rejects.toMatchObject({ code: "runner_ingress_unavailable" });
  });

  it("fails the selected ingress mode without falling through to direct WSS", async () => {
    const target: AdapterExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "daytona",
      remoteCwd: "/workspace",
      leaseId: "lease-1",
      effectiveCapabilities: capabilities,
      getRunnerIngressEndpoint: async () => {
        throw new Error("preview unavailable");
      },
    };
    await expect(
      resolvePaperclipRunnerTransport({
        target,
        runId: "00000000-0000-4000-8000-000000000001",
        localConnectUrl: "ws://127.0.0.1/unused",
        runnerPublicUrl: "wss://paperclip.example.test",
        runnerIngressAuthorized: true,
      }),
    ).rejects.toThrow("preview unavailable");
  });

  it("never routes an ingress-required sandbox provider through direct outbound when ingress capability is unavailable", async () => {
    const target: AdapterExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "custom-sandbox",
      remoteCwd: "/workspace",
      leaseId: "lease-1",
      requireRunnerWebSocketIngress: true,
      effectiveCapabilities: {
        ...capabilities,
        runnerWebSocketIngress: false,
      },
    };
    await expect(
      resolvePaperclipRunnerTransport({
        target,
        runId: "00000000-0000-4000-8000-000000000001",
        localConnectUrl: "ws://127.0.0.1/unused",
        runnerPublicUrl: "wss://paperclip.example.test",
        runnerIngressAuthorized: true,
      }),
    ).rejects.toMatchObject({ code: "runner_ingress_unavailable" });
  });

  it.each([
    "ws://paperclip.example.test",
    "wss://user@paperclip.example.test",
    "wss://paperclip.example.test?token=secret",
    "wss://paperclip.example.test#fragment",
  ])("rejects unsafe direct runner URL %s", (runnerPublicUrl) => {
    expect(() =>
      buildDirectRunnerConnectUrl({
        runnerPublicUrl,
        runId: "00000000-0000-4000-8000-000000000001",
      }),
    ).toThrow();
  });

  describe("resolveConfiguredRunnerPublicUrl", () => {
    const nonIngressSandboxTarget: AdapterExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "azure-foundry",
      remoteCwd: "/workspace",
      effectiveCapabilities: {
        ...capabilities,
        runnerWebSocketIngress: false,
      },
    };

    const sshTarget: AdapterExecutionTarget = {
      kind: "remote",
      transport: "ssh",
      remoteCwd: "/workspace",
      spec: {
        host: "runner.internal",
        port: 22,
        username: "runner",
        remoteWorkspacePath: "/workspace",
        remoteCwd: "/workspace",
        privateKey: null,
        knownHosts: null,
        strictHostKeyChecking: true,
      },
    };

    it("derives wss:// URL from HTTPS PAPERCLIP_PUBLIC_URL for non-ingress remote sandbox targets", () => {
      expect(
        resolveConfiguredRunnerPublicUrl({
          env: { PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test" },
          target: nonIngressSandboxTarget,
        }),
      ).toBe("wss://paperclip.example.test");

      expect(
        resolveConfiguredRunnerPublicUrl({
          env: { PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test:8443/base/" },
          target: {
            kind: "remote",
            transport: "sandbox",
            providerKey: "azure-foundry",
            remoteCwd: "/workspace",
          },
        }),
      ).toBe("wss://paperclip.example.test:8443/base");
    });

    it("returns explicit PAPERCLIP_RUNNER_PUBLIC_URL verbatim over PAPERCLIP_PUBLIC_URL", () => {
      expect(
        resolveConfiguredRunnerPublicUrl({
          env: {
            PAPERCLIP_RUNNER_PUBLIC_URL: "  wss://runner.example.test  ",
            PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
          },
          target: nonIngressSandboxTarget,
        }),
      ).toBe("wss://runner.example.test");

      expect(
        resolveConfiguredRunnerPublicUrl({
          env: {
            PAPERCLIP_RUNNER_PUBLIC_URL: "ws://insecure.example.test",
            PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
          },
          target: nonIngressSandboxTarget,
        }),
      ).toBe("ws://insecure.example.test");
    });

    it.each([
      "",
      "   ",
      "not-a-valid-url",
      "http://127.0.0.1:3100",
      "http://paperclip.example.test",
      "wss://paperclip.example.test",
      "https://user@paperclip.example.test",
      "https://user:secret@paperclip.example.test",
      "https://paperclip.example.test?token=secret",
      "https://paperclip.example.test#fragment",
    ])("returns null for non-HTTPS or unsafe PAPERCLIP_PUBLIC_URL %j", (publicUrl) => {
      expect(
        resolveConfiguredRunnerPublicUrl({
          env: {
            PAPERCLIP_RUNNER_PUBLIC_URL: "",
            PAPERCLIP_PUBLIC_URL: publicUrl,
          },
          target: nonIngressSandboxTarget,
        }),
      ).toBeNull();
    });

    it("does not derive from PAPERCLIP_PUBLIC_URL for ssh, local, null, or ingress-capable sandbox targets", () => {
      const env = {
        PAPERCLIP_RUNNER_PUBLIC_URL: "",
        PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
      };

      expect(resolveConfiguredRunnerPublicUrl({ env, target: sshTarget })).toBeNull();
      expect(resolveConfiguredRunnerPublicUrl({ env, target: { kind: "local" } })).toBeNull();
      expect(resolveConfiguredRunnerPublicUrl({ env, target: null })).toBeNull();
      expect(resolveConfiguredRunnerPublicUrl({ env })).toBeNull();
      expect(
        resolveConfiguredRunnerPublicUrl({
          env,
          target: {
            kind: "remote",
            transport: "sandbox",
            providerKey: "daytona",
            remoteCwd: "/workspace",
            effectiveCapabilities: capabilities,
          },
        }),
      ).toBeNull();
      expect(
        resolveConfiguredRunnerPublicUrl({
          env,
          target: {
            kind: "remote",
            transport: "sandbox",
            providerKey: "custom-sandbox",
            remoteCwd: "/workspace",
            requireRunnerWebSocketIngress: true,
            effectiveCapabilities: {
              ...capabilities,
              runnerWebSocketIngress: false,
            },
          },
        }),
      ).toBeNull();
    });
  });
});
