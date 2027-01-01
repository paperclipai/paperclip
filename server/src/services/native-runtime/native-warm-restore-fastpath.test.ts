import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import {
  resolveResumedIncompleteHarnessRecovery,
  shouldFastPathBrandNewWarmControllerRestore,
  shouldFastPathWarmControllerRestore,
} from "./native-session-executor.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function makeExecution(overrides?: Partial<{ runId: string; sessionId: string; mode: "warm" | "per_turn" }>) {
  return {
    binding: {
      companyId: "company-1",
      agentId: "agent-1",
      issueId: "issue-1",
      runId: overrides?.runId ?? "run-2",
    },
    session: {
      normalizedSessionId: overrides?.sessionId ?? "session-1",
      driverKind: "codex_app_server",
      lifecyclePolicy: { mode: overrides?.mode ?? "warm", idleTtlMs: 60_000 },
    },
    workspace: { cwd: "/workspace" },
    provider: { kind: "codex", model: "gpt-5.4" },
  } as unknown as Parameters<typeof shouldFastPathWarmControllerRestore>[0]["execution"];
}

function makeSandboxTarget(outcome: "resumed" | "created" | "replacement" | undefined): AdapterExecutionTarget {
  return {
    kind: "remote",
    transport: "sandbox",
    providerKey: "daytona",
    environmentId: "env-1",
    remoteCwd: "/workspace",
    streamRunLogs: false,
    sandboxLeaseAcquisition: outcome ? { outcome, providerLeaseId: "lease-1" } : undefined,
  } as unknown as AdapterExecutionTarget;
}

function makeSshTarget(): AdapterExecutionTarget {
  return {
    kind: "remote",
    transport: "ssh",
    environmentId: "env-ssh-1",
    remoteCwd: "/workspace",
    streamRunLogs: false,
    spec: { host: "example.test", user: "runner" },
  } as unknown as AdapterExecutionTarget;
}

function makeIdentity(overrides?: Partial<{ normalizedSessionId: string; runId: string; runnerInstanceId: string; environmentLeaseId: string }>) {
  return {
    normalizedSessionId: overrides?.normalizedSessionId ?? "session-1",
    runId: overrides?.runId ?? "run-1",
    runnerInstanceId: overrides?.runnerInstanceId ?? "runner-1",
    environmentLeaseId: overrides?.environmentLeaseId ?? "lease-1",
  };
}

describe("shouldFastPathWarmControllerRestore", () => {
  it("returns true for an active retained warm owner reusing an explicitly resumed sandbox with matching on-disk identity", () => {
    expect(shouldFastPathWarmControllerRestore({
      execution: makeExecution({ runId: "run-2" }),
      runnerExecutionTarget: makeSandboxTarget("resumed"),
      retiredContinuityBreak: false,
      retainedRunId: "run-1",
      existingIdentity: makeIdentity({ runId: "run-1" }),
    })).toBe(true);
  });

  it("returns true for an active retained warm owner on a non-sandbox remote target with matching on-disk identity", () => {
    expect(shouldFastPathWarmControllerRestore({
      execution: makeExecution({ runId: "run-2" }),
      runnerExecutionTarget: makeSshTarget(),
      retiredContinuityBreak: false,
      retainedRunId: "run-1",
      existingIdentity: makeIdentity({ runId: "run-1" }),
    })).toBe(true);
  });

  it.each(["created", "replacement", undefined] as const)(
    "returns false for sandbox targets without explicit resumed provenance (outcome=%s)",
    (outcome) => {
      expect(shouldFastPathWarmControllerRestore({
        execution: makeExecution({ runId: "run-2" }),
        runnerExecutionTarget: makeSandboxTarget(outcome),
        retiredContinuityBreak: false,
        retainedRunId: "run-1",
        existingIdentity: makeIdentity({ runId: "run-1" }),
      })).toBe(false);
    },
  );

  it("returns false when no retained warm owner exists or retiredContinuityBreak is set", () => {
    expect(shouldFastPathWarmControllerRestore({
      execution: makeExecution({ runId: "run-2" }),
      runnerExecutionTarget: makeSandboxTarget("resumed"),
      retiredContinuityBreak: false,
      retainedRunId: undefined,
      existingIdentity: makeIdentity({ runId: "run-1" }),
    })).toBe(false);

    expect(shouldFastPathWarmControllerRestore({
      execution: makeExecution({ runId: "run-2" }),
      runnerExecutionTarget: makeSandboxTarget("resumed"),
      retiredContinuityBreak: true,
      retainedRunId: "run-1",
      existingIdentity: makeIdentity({ runId: "run-1" }),
    })).toBe(false);
  });

  it("returns false when on-disk identity is missing, stale, or belongs to a different session", () => {
    expect(shouldFastPathWarmControllerRestore({
      execution: makeExecution({ runId: "run-3" }),
      runnerExecutionTarget: makeSandboxTarget("resumed"),
      retiredContinuityBreak: false,
      retainedRunId: "run-2",
      existingIdentity: null,
    })).toBe(false);

    expect(shouldFastPathWarmControllerRestore({
      execution: makeExecution({ runId: "run-3" }),
      runnerExecutionTarget: makeSandboxTarget("resumed"),
      retiredContinuityBreak: false,
      retainedRunId: "run-2",
      existingIdentity: makeIdentity({ runId: "run-1" }),
    })).toBe(false);

    expect(shouldFastPathWarmControllerRestore({
      execution: makeExecution({ runId: "run-3", sessionId: "session-1" }),
      runnerExecutionTarget: makeSandboxTarget("resumed"),
      retiredContinuityBreak: false,
      retainedRunId: "run-2",
      existingIdentity: makeIdentity({ runId: "run-2", normalizedSessionId: "session-other" }),
    })).toBe(false);
  });
});

describe("shouldFastPathBrandNewWarmControllerRestore", () => {
  it("returns true only for a freshly minted remote session with no prior local state or continuity break", () => {
    expect(shouldFastPathBrandNewWarmControllerRestore({
      brandNewNativeSession: true,
      runnerExecutionTarget: makeSandboxTarget("created"),
      retiredContinuityBreak: false,
      retainedRunId: undefined,
      unconnected: null,
      existingIdentity: null,
      existingBackupIdentity: null,
      hasLocalCheckpoint: false,
    })).toBe(true);
  });

  it("fails closed when brandNewNativeSession is false/unset or any prior state exists", () => {
    const base = {
      brandNewNativeSession: true,
      runnerExecutionTarget: makeSandboxTarget("created"),
      retiredContinuityBreak: false,
      retainedRunId: undefined,
      unconnected: null,
      existingIdentity: null,
      existingBackupIdentity: null,
      hasLocalCheckpoint: false,
    };
    expect(shouldFastPathBrandNewWarmControllerRestore({ ...base, brandNewNativeSession: false })).toBe(false);
    expect(shouldFastPathBrandNewWarmControllerRestore({ ...base, brandNewNativeSession: undefined })).toBe(false);
    expect(shouldFastPathBrandNewWarmControllerRestore({ ...base, retiredContinuityBreak: true })).toBe(false);
    expect(shouldFastPathBrandNewWarmControllerRestore({ ...base, retainedRunId: "run-0" })).toBe(false);
    expect(shouldFastPathBrandNewWarmControllerRestore({ ...base, unconnected: { replacementBootstrap: true } })).toBe(false);
    expect(shouldFastPathBrandNewWarmControllerRestore({ ...base, existingIdentity: makeIdentity() })).toBe(false);
    expect(shouldFastPathBrandNewWarmControllerRestore({ ...base, existingBackupIdentity: makeIdentity() })).toBe(false);
    expect(shouldFastPathBrandNewWarmControllerRestore({ ...base, hasLocalCheckpoint: true })).toBe(false);
  });
});

describe("resolveResumedIncompleteHarnessRecovery", () => {
  it("lazily restores a missing local backup on incomplete resumed state and requires retired-source proof", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pc-warm-late-recovery-"));
    tempDirs.push(root);

    const materializeBackup = async () => {
      const current = path.join(root, "failover-backups", "current");
      await mkdir(current, { recursive: true });
      await writeFile(path.join(current, "manifest.json"), JSON.stringify({ schema: "test" }));
    };

    const restoreWithProof = vi.fn(materializeBackup);
    const retiredSourceAuthPass = vi.fn(async () => true);
    const claimUntouched = vi.fn(async () => true);

    const authorizedDecision = await resolveResumedIncompleteHarnessRecovery({
      root,
      backupAvailable: false,
      incompleteReason: "unavailable",
      reusableLeaseConfigured: true,
      restartableBootstrap: false,
      restoreDurableBackup: restoreWithProof,
      takeProvenBootstrapRestart: vi.fn(async () => false),
      retiredSourceBackupAuthorized: retiredSourceAuthPass,
      claimUntouchedRemoteSession: claimUntouched,
    });

    expect(restoreWithProof).toHaveBeenCalledTimes(1);
    expect(retiredSourceAuthPass).toHaveBeenCalledTimes(1);
    expect(claimUntouched).not.toHaveBeenCalled();
    expect(authorizedDecision).toBe("restore_retired_source");

    // Without retired-source proof, a lazily restored backup still fails closed
    // and never falls through to claiming an untouched session.
    const rootNoProof = await mkdtemp(path.join(os.tmpdir(), "pc-warm-late-noproof-"));
    tempDirs.push(rootNoProof);
    const restoreNoProof = vi.fn(async () => {
      const current = path.join(rootNoProof, "failover-backups", "current");
      await mkdir(current, { recursive: true });
      await writeFile(path.join(current, "manifest.json"), JSON.stringify({ schema: "test" }));
    });
    const retiredSourceAuthDeny = vi.fn(async () => false);
    const claimUntouchedDenied = vi.fn(async () => true);

    const deniedDecision = await resolveResumedIncompleteHarnessRecovery({
      root: rootNoProof,
      backupAvailable: false,
      incompleteReason: "unavailable",
      reusableLeaseConfigured: true,
      restartableBootstrap: false,
      restoreDurableBackup: restoreNoProof,
      takeProvenBootstrapRestart: vi.fn(async () => false),
      retiredSourceBackupAuthorized: retiredSourceAuthDeny,
      claimUntouchedRemoteSession: claimUntouchedDenied,
    });

    expect(restoreNoProof).toHaveBeenCalledTimes(1);
    expect(retiredSourceAuthDeny).toHaveBeenCalledTimes(1);
    expect(claimUntouchedDenied).not.toHaveBeenCalled();
    expect(deniedDecision).toBe("fail_closed");
  });

  it("skips redundant restoreDurableBackup when backupAvailable is already true", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pc-warm-late-existing-"));
    tempDirs.push(root);
    const restoreBackup = vi.fn(async () => undefined);

    const decision = await resolveResumedIncompleteHarnessRecovery({
      root,
      backupAvailable: true,
      incompleteReason: "unavailable",
      reusableLeaseConfigured: true,
      restartableBootstrap: false,
      restoreDurableBackup: restoreBackup,
      takeProvenBootstrapRestart: vi.fn(async () => false),
      retiredSourceBackupAuthorized: vi.fn(async () => true),
      claimUntouchedRemoteSession: vi.fn(async () => false),
    });

    expect(restoreBackup).not.toHaveBeenCalled();
    expect(decision).toBe("restore_retired_source");
  });

  it("still requires claimUntouchedRemoteSession to succeed for a proven bootstrap restart", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pc-warm-late-restart-"));
    tempDirs.push(root);

    const claimGranted = vi.fn(async () => true);
    const okDecision = await resolveResumedIncompleteHarnessRecovery({
      root,
      backupAvailable: false,
      incompleteReason: "provider_unopened",
      reusableLeaseConfigured: true,
      restartableBootstrap: true,
      restoreDurableBackup: vi.fn(async () => undefined),
      takeProvenBootstrapRestart: vi.fn(async () => true),
      retiredSourceBackupAuthorized: vi.fn(async () => false),
      claimUntouchedRemoteSession: claimGranted,
    });
    expect(claimGranted).toHaveBeenCalledTimes(1);
    expect(okDecision).toBe("proven_restart");

    const claimRejected = vi.fn(async () => false);
    const failedDecision = await resolveResumedIncompleteHarnessRecovery({
      root,
      backupAvailable: false,
      incompleteReason: "provider_unopened",
      reusableLeaseConfigured: true,
      restartableBootstrap: true,
      restoreDurableBackup: vi.fn(async () => undefined),
      takeProvenBootstrapRestart: vi.fn(async () => true),
      retiredSourceBackupAuthorized: vi.fn(async () => false),
      claimUntouchedRemoteSession: claimRejected,
    });
    expect(claimRejected).toHaveBeenCalledTimes(1);
    expect(failedDecision).toBe("fail_closed");
  });
  // Sentry PAPERCLIP-BACKEND-BM (staging run c1c5abd7): after a continuity break
  // retired the prior runner, a restart loaded that retired runner's stored
  // backup. No restore path accepts it, yet it held the untouched session.
  it.each([
    { label: "a retired runner's backup is ignored", runnerInstanceId: "runner-retired", manifest: "valid", expected: "untouched_session" },
    { label: "the current runner's backup still holds", runnerInstanceId: "runner-current", manifest: "valid", expected: "fail_closed" },
    { label: "an unreadable manifest still holds", runnerInstanceId: "runner-retired", manifest: "unreadable", expected: "fail_closed" },
  ] as const)("after a continuity break, $label", async ({ runnerInstanceId, manifest, expected }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pc-retired-lineage-"));
    tempDirs.push(root);
    const restore = vi.fn(async () => {
      const current = path.join(root, "failover-backups", "current");
      await mkdir(current, { recursive: true });
      await writeFile(path.join(current, "manifest.json"), manifest === "valid"
        ? JSON.stringify({ schema: "paperclip.native-harness-backup.v1", normalizedSessionId: "session-1", runnerInstanceId })
        : "{");
    });
    const claim = vi.fn(async () => true);
    const decision = await resolveResumedIncompleteHarnessRecovery({
      root,
      backupAvailable: false,
      incompleteReason: "unavailable",
      reusableLeaseConfigured: true,
      restartableBootstrap: false,
      restoreDurableBackup: restore,
      takeProvenBootstrapRestart: vi.fn(async () => false),
      retiredSourceBackupAuthorized: vi.fn(async () => false),
      claimUntouchedRemoteSession: claim,
      retiredLineage: { normalizedSessionId: "session-1", currentRunnerInstanceIds: ["runner-current"] },
    });
    expect(restore).toHaveBeenCalledTimes(1);
    expect(decision).toBe(expected);
    expect(claim).toHaveBeenCalledTimes(expected === "untouched_session" ? 1 : 0);
  });

  it("without a continuity break, any stored backup still holds the session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pc-no-break-"));
    tempDirs.push(root);
    const current = path.join(root, "failover-backups", "current");
    await mkdir(current, { recursive: true });
    await writeFile(path.join(current, "manifest.json"), JSON.stringify({
      schema: "paperclip.native-harness-backup.v1", normalizedSessionId: "session-1", runnerInstanceId: "runner-other",
    }));
    const claim = vi.fn(async () => true);
    const decision = await resolveResumedIncompleteHarnessRecovery({
      root,
      backupAvailable: true,
      incompleteReason: "unavailable",
      reusableLeaseConfigured: false,
      restartableBootstrap: false,
      restoreDurableBackup: vi.fn(async () => undefined),
      takeProvenBootstrapRestart: vi.fn(async () => false),
      retiredSourceBackupAuthorized: vi.fn(async () => false),
      claimUntouchedRemoteSession: claim,
    });
    expect(decision).toBe("fail_closed");
    expect(claim).not.toHaveBeenCalled();
  });

  it("skips backup restore and claims the untouched session when this backend already archived continuity state", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pc-in-backend-break-"));
    tempDirs.push(root);
    const restore = vi.fn(async () => {
      const current = path.join(root, "failover-backups", "current");
      await mkdir(current, { recursive: true });
      await writeFile(path.join(current, "manifest.json"), JSON.stringify({
        schema: "paperclip.native-harness-backup.v1", normalizedSessionId: "session-1", runnerInstanceId: "runner-same",
      }));
    });
    const retiredSource = vi.fn(async () => false);
    const claim = vi.fn(async () => true);

    const decision = await resolveResumedIncompleteHarnessRecovery({
      root,
      backupAvailable: false,
      incompleteReason: "unavailable",
      reusableLeaseConfigured: true,
      restartableBootstrap: false,
      restoreDurableBackup: restore,
      takeProvenBootstrapRestart: vi.fn(async () => false),
      retiredSourceBackupAuthorized: retiredSource,
      claimUntouchedRemoteSession: claim,
      continuityArchivedInBackend: true,
    });

    expect(restore).not.toHaveBeenCalled();
    expect(retiredSource).not.toHaveBeenCalled();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(decision).toBe("untouched_session");
  });

  it.each([
    { label: "remote state is not unavailable", incompleteReason: "provider_unopened", claimResult: true, expectedClaimCalls: 0 },
    { label: "claiming the untouched remote session fails", incompleteReason: "unavailable", claimResult: false, expectedClaimCalls: 1 },
  ] as const)("fails closed after in-backend continuity archive when $label", async ({ incompleteReason, claimResult, expectedClaimCalls }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pc-in-backend-break-fail-"));
    tempDirs.push(root);
    const restore = vi.fn(async () => undefined);
    const claim = vi.fn(async () => claimResult);

    const decision = await resolveResumedIncompleteHarnessRecovery({
      root,
      backupAvailable: false,
      incompleteReason,
      reusableLeaseConfigured: true,
      restartableBootstrap: false,
      restoreDurableBackup: restore,
      takeProvenBootstrapRestart: vi.fn(async () => false),
      retiredSourceBackupAuthorized: vi.fn(async () => false),
      claimUntouchedRemoteSession: claim,
      continuityArchivedInBackend: true,
    });

    expect(restore).not.toHaveBeenCalled();
    expect(claim).toHaveBeenCalledTimes(expectedClaimCalls);
    expect(decision).toBe("fail_closed");
  });
});
