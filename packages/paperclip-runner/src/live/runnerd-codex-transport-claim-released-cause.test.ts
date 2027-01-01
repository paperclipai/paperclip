import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DurablePrpControlPlane } from "../control-plane/durable-prp-control-plane.js";
import { createCapabilityRunnerdCodexTransport } from "./runnerd-codex-transport.js";

const sourceIdentity = {
  runnerInstanceId: "retained-runner",
  environmentLeaseId: "retained-lease",
  runId: "source-run",
  normalizedSessionId: "retained-session",
  turnId: "source-turn",
  itemId: "source-item",
};

const runnerArtifact = {
  version: "0.0.0-test",
  digest: `sha256:${"a".repeat(64)}`,
};

async function seedReleasedControlPlaneState(root: string): Promise<void> {
  const core = new DurablePrpControlPlane({
    stateDirectory: join(root, "control-plane"),
    identity: sourceIdentity,
    expectedRunnerVersion: runnerArtifact.version,
    expectedRunnerDigest: runnerArtifact.digest,
  });
  await core.flushCheckpoint();
}

function createAdoptedClaimTransport(
  root: string,
  resume: (source: typeof sourceIdentity, ticket: string) => Promise<"resumed" | "unavailable">,
) {
  return createCapabilityRunnerdCodexTransport({
    runnerArtifact,
    stateDirectory: root,
    prpIdentity: sourceIdentity,
    authorityRunId: "claimant-run",
    externallySandboxed: true,
    readRunnerState: async () => ({
      schema: "paperclip.runner.durable.state.v1",
      lifecycle: "ready",
      ...sourceIdentity,
    }),
    lifecyclePolicy: { mode: "warm", idleTimeoutMs: 60_000 },
    resumeProviderSession: {
      driverSessionId: "thread-retained",
      providerSessionId: "provider-retained",
    },
    adoptExistingRunner: {
      pid: null,
      processGroupId: null,
      startedAt: null,
      isAlive: async () => true,
      signal: async () => true,
    },
    controlPlaneRegistration: async () => ({
      connection: { mode: "external" as const },
      activate: async () => {},
      ready: async () => {},
      checkpoint: async () => {},
      release: async () => {},
    }),
    releaseResume: {
      releasedSource: sourceIdentity,
      release: async () => {},
      resume,
    },
    runnerProcessLauncher: () => {
      throw new Error("unexpected relaunch during released runner claim");
    },
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("RunnerdCodexTransport #claimReleasedRunner expiration cause", () => {
  it("preserves the last resume error as cause and diagnostic when repeated resume failures expire", async () => {
    const root = await mkdtemp(join(tmpdir(), "claim-released-cause-loop-"));
    try {
      await seedReleasedControlPlaneState(root);
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const tickets: string[] = [];
      let attempts = 0;
      const resume = vi.fn(async (_source: typeof sourceIdentity, ticket: string): Promise<"resumed" | "unavailable"> => {
        tickets.push(ticket);
        attempts += 1;
        throw new Error(`Plugin-provided Runner execution operation unavailable: Retained task outcome unavailable (attempt ${attempts})`);
      });
      const bundle = createAdoptedClaimTransport(root, resume);
      try {
        let failure: unknown;
        const pending = bundle.transport
          .request("thread/read", { threadId: "thread-retained", includeTurns: false })
          .catch((error) => {
            failure = error;
          });
        await vi.advanceTimersByTimeAsync(61_000);
        await pending;

        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toBe("native_runner_resume_reconciliation_expired");
        expect(attempts).toBeGreaterThan(2);
        expect(new Set(tickets).size).toBe(1);
        expect((failure as Error).cause).toBeInstanceOf(Error);
        expect(((failure as Error).cause as Error).message).toBe(
          `Plugin-provided Runner execution operation unavailable: Retained task outcome unavailable (attempt ${attempts})`,
        );
        expect(bundle.evidence().diagnostics.join("\n")).toContain(
          `released runner claim expired after ${attempts} attempt(s): Plugin-provided Runner execution operation unavailable: Retained task outcome unavailable (attempt ${attempts})`,
        );
      } finally {
        vi.useRealTimers();
        await bundle.transport.close().catch(() => undefined);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves the resume error as cause when the error arrives after the claim deadline", async () => {
    const root = await mkdtemp(join(tmpdir(), "claim-released-cause-after-deadline-"));
    try {
      await seedReleasedControlPlaneState(root);
      const resumeError = new Error("Retained task outcome unavailable (status 409)");
      let expireClock: ReturnType<typeof vi.spyOn> | undefined;
      const resume = vi.fn(async (): Promise<"resumed" | "unavailable"> => {
        expireClock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
        throw resumeError;
      });
      const bundle = createAdoptedClaimTransport(root, resume);
      try {
        let failure: unknown;
        try {
          await bundle.transport.request("thread/read", { threadId: "thread-retained", includeTurns: false });
        } catch (error) {
          failure = error;
        } finally {
          expireClock?.mockRestore();
        }
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toBe("native_runner_resume_reconciliation_expired");
        expect((failure as Error).cause).toBe(resumeError);
        expect(resume).toHaveBeenCalledOnce();
      } finally {
        await bundle.transport.close().catch(() => undefined);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves cause undefined when resume hangs past the deadline without throwing", async () => {
    const root = await mkdtemp(join(tmpdir(), "claim-released-cause-hung-"));
    try {
      await seedReleasedControlPlaneState(root);
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const resume = vi.fn(
        () => new Promise<"resumed" | "unavailable">(() => {}),
      );
      const bundle = createAdoptedClaimTransport(root, resume);
      try {
        let failure: unknown;
        const pending = bundle.transport
          .request("thread/read", { threadId: "thread-retained", includeTurns: false })
          .catch((error) => {
            failure = error;
          });
        await vi.advanceTimersByTimeAsync(61_000);
        await pending;

        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toBe("native_runner_resume_reconciliation_expired");
        expect((failure as Error).cause).toBeUndefined();
        expect(resume).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
        await bundle.transport.close().catch(() => undefined);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
