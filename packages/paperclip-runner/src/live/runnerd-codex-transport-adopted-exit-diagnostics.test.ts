import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createCapabilityRunnerdCodexTransport, runnerdRecoveryInternals } from "./runnerd-codex-transport.js";
import { defaultCapabilityRunnerdBinary, fakeCodex, fakeCodexArgs } from "../../test/support/runnerd-transport.js";

type AdoptedRecoveryError = Error & {
  code?: string;
  remoteRunnerRecovery?: unknown;
};

describe("adopted runner exit diagnostics", () => {
  it("preserves RemoteRunnerRecoveryError diagnostics from readExitError and defaults on exit in awaitAdoptedRunnerAuthentication", async () => {
    vi.useFakeTimers();
    try {
      const richExitError = Object.assign(new Error("runner_remote_process_identity_unavailable"), {
        code: "runner_remote_process_identity_unavailable",
        remoteRunnerRecovery: {
          stage: "process_verification",
          reason: "process_not_running",
          runnerLifecycle: "recoverable_failure",
          runnerSettled: true,
          runnerRecoverableFailure: "transport_reconnect_grace_exceeded",
          runnerDiagnostics: ["Authorization: Bearer sk-secret-token-value-1234", "closed after grace"],
        },
      });
      const richPromise = runnerdRecoveryInternals
        .awaitAdoptedRunnerAuthentication({
          activeConnectionCount: () => 0,
          isAlive: async () => false,
          readExitError: async () => richExitError,
          isExitObserved: () => false,
          probeIntervalMs: 250,
          throwIfFailed: () => undefined,
          failure: new Promise<never>(() => undefined),
          timeoutMs: 5_000,
        })
        .then(
          () => {
            throw new Error("expected awaitAdoptedRunnerAuthentication to reject");
          },
          (error: unknown) => error as AdoptedRecoveryError,
        );
      await vi.advanceTimersByTimeAsync(275);
      const richCaught = await richPromise;
      expect(richCaught.message).toContain("native_adopted_runner_exited");
      expect(richCaught.message).toContain("recoverableFailure=transport_reconnect_grace_exceeded");
      expect(richCaught.message).toContain("lifecycle=recoverable_failure");
      expect(richCaught.message).not.toContain("sk-secret-token-value-1234");
      expect(richCaught.code).toBe("runner_remote_process_identity_unavailable");
      expect(richCaught.remoteRunnerRecovery).toEqual(richExitError.remoteRunnerRecovery);

      const fallbackCaught = await runnerdRecoveryInternals
        .awaitAdoptedRunnerAuthentication({
          activeConnectionCount: () => 0,
          isAlive: async () => false,
          isExitObserved: () => true,
          probeIntervalMs: 250,
          throwIfFailed: () => undefined,
          failure: new Promise<never>(() => undefined),
          timeoutMs: 5_000,
        })
        .then(
          () => {
            throw new Error("expected awaitAdoptedRunnerAuthentication to reject");
          },
          (error: unknown) => error as AdoptedRecoveryError,
        );
      expect(fallbackCaught.message).toContain("native_adopted_runner_exited");
      expect(fallbackCaught.code).toBe("runner_remote_process_identity_unavailable");
      expect(fallbackCaught.remoteRunnerRecovery).toEqual({
        stage: "process_verification",
        reason: "process_not_running",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("watchAdoptedRunner preserves readExitError RemoteRunnerRecoveryError diagnostics during runner.resume.adopted_connection", async () => {
    const root = await mkdtemp(join(tmpdir(), "runnerd-adopted-watch-diag-"));
    const binary = defaultCapabilityRunnerdBinary();
    const identity = {
      runnerInstanceId: "adopted-watch-runner",
      environmentLeaseId: "adopted-watch-lease",
      runId: "run-1",
      normalizedSessionId: "adopted-watch-session",
      turnId: "turn-1",
      itemId: "item-1",
    };
    const first = createCapabilityRunnerdCodexTransport({
      provider: "codex",
      runnerBinary: binary,
      codexCommand: fakeCodex,
      codexArgs: fakeCodexArgs(root),
      stateDirectory: root,
      prpIdentity: identity,
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
    });
    let adopted: ReturnType<typeof createCapabilityRunnerdCodexTransport> | undefined;
    try {
      const opened = (await first.transport.request("thread/start", {
        cwd: root,
        dynamicTools: [],
      })) as { thread: { id: string; sessionId: string } };
      await first.detachControllerForRestart!();
      const runnerPid = first.evidence().runnerPid;
      if (runnerPid !== null) {
        try {
          process.kill(runnerPid, "SIGKILL");
        } catch {
          // already exited
        }
      }
      const richExitError = Object.assign(new Error("runner_remote_process_identity_unavailable"), {
        code: "runner_remote_process_identity_unavailable",
        remoteRunnerRecovery: {
          stage: "process_verification",
          reason: "process_not_running",
          runnerLifecycle: "recoverable_failure",
          runnerSettled: true,
          runnerRecoverableFailure: "transport_reconnect_grace_exceeded",
          runnerExitEvidence: "== plugin task status\nphase=completed",
        },
      });
      adopted = createCapabilityRunnerdCodexTransport({
        provider: "codex",
        runnerBinary: binary,
        codexCommand: fakeCodex,
        codexArgs: fakeCodexArgs(root),
        stateDirectory: root,
        prpIdentity: identity,
        resumeProviderSession: {
          driverSessionId: opened.thread.id,
          providerSessionId: opened.thread.sessionId,
        },
        runnerReconnectGraceMs: 5_000,
        controlPlaneRegistration: async () => ({
          connection: { mode: "external" as const },
          activate: () => undefined,
          ready: () => new Promise<void>(() => undefined),
          release: async () => undefined,
        }),
        adoptExistingRunner: {
          pid: null,
          processGroupId: null,
          startedAt: null,
          isAlive: async () => false,
          readExitError: async () => richExitError,
          signal: async () => true,
        },
      });
      const caught = await adopted.transport.request("thread/read", {}).then(
        () => {
          throw new Error("expected thread/read to reject");
        },
        (error: unknown) => error as AdoptedRecoveryError,
      );
      expect(caught.message).toContain("native_adopted_runner_exited");
      expect(caught.message).toContain("recoverableFailure=transport_reconnect_grace_exceeded");
      expect(caught.message).toContain("phase=completed");
      expect(caught.code).toBe("runner_remote_process_identity_unavailable");
      expect(caught.remoteRunnerRecovery).toEqual(richExitError.remoteRunnerRecovery);
    } finally {
      await adopted?.transport.close().catch(() => undefined);
      await first.transport.close().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });
});
