import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  DurablePrpControlPlane,
  canonicalNativeRuntimeContextDigest,
  parseNativeExecutionInput,
  type DurablePrpCheckpoint,
  type DurableRecoveryIdentity,
  type NativeExecutionInput,
  type NativeRuntimeContextSnapshot,
} from "../../vendor/paperclip-runner/index.js";
import * as runnerCheckpoint from "./native-runner-checkpoint.js";
import { resolveNativeStagedAttachmentRecovery } from "./native-staged-attachment-recovery.js";
import {
  LEGACY_V21_LOCAL_CODEX_TOOL_CONTRACT_FINGERPRINT,
  LEGACY_V21_REMOTE_CODEX_TOOL_CONTRACT_FINGERPRINT,
  nativeToolContractFingerprintForTarget,
} from "./native-session-resume.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";

function runtimeContextFixture(mcpDigest = "a".repeat(64), instructionsDigest?: string): NativeRuntimeContextSnapshot {
  const base = nativeRuntimeContextFixture();
  base.mcp = {
    bindingId: `native-mcp:${randomUUID()}`,
    assignmentSetId: `sha256:${mcpDigest}`,
    digest: mcpDigest,
  };
  if (instructionsDigest) {
    base.instructions.bundle.digest = instructionsDigest;
  }
  base.aggregateDigest = canonicalNativeRuntimeContextDigest(base);
  return base;
}

function executionFixture(input: {
  companyId: string;
  agentId: string;
  issueId: string;
  runId: string;
  executionWorkspaceId: string;
  normalizedSessionId: string;
  cwd: string;
  runtimeContext: NativeRuntimeContextSnapshot;
}): NativeExecutionInput {
  return {
    schema: "paperclip.native-execution-input.v5",
    binding: {
      companyId: input.companyId,
      agentId: input.agentId,
      issueId: input.issueId,
      runId: input.runId,
      executionWorkspaceId: input.executionWorkspaceId,
    },
    provider: {
      kind: "codex",
      model: "gpt-6.2-sol",
      approvalPolicy: "never",
    },
    session: {
      driverKind: "codex_app_server",
      protocolVersion: 1,
      normalizedSessionId: input.normalizedSessionId,
      lifecyclePolicy: { mode: "warm", idleTimeoutMs: 300_000 },
    },
    task: {
      identifier: "TASK-1",
      title: "Continue task",
      description: "Continue task",
      prompt: "Continue task",
      workMode: "standard",
    },
    workspace: {
      cwd: input.cwd,
      repoUrl: "https://github.com/paperclipai/paperclip",
      repoRef: null,
      branchName: "paperclip-work",
    },
    executionMode: "default",
    planningContext: null,
    continuationPrompt: null,
    runtimeContext: input.runtimeContext,
    completionContract: {
      id: randomUUID(),
      sha256: "c".repeat(64),
      schemaVersion: "paperclip.completion-contract.v1",
      contract: {
        revision: "1",
        objective: "Complete the task",
        criteria: [{ id: "objective", requirement: "Complete the task." }],
      },
    },
    interactionResponses: [],
    credentialBindings: [],
  };
}

function mockSourceDb(sourceRow: Record<string, unknown>) {
  const limit = vi.fn().mockResolvedValue([sourceRow]);
  const where = vi.fn().mockReturnValue({ limit });
  const innerJoin2 = vi.fn().mockReturnValue({ where });
  const innerJoin1 = vi.fn().mockReturnValue({ innerJoin: innerJoin2 });
  const from = vi.fn().mockReturnValue({ innerJoin: innerJoin1 });
  return { select: vi.fn().mockReturnValue({ from }) };
}

async function buildHeaders(sourceIdentity: DurableRecoveryIdentity, targetIdentity: DurableRecoveryIdentity) {
  const root = mkdtempSync(resolve(tmpdir(), "staged-attachment-recovery-test-"));
  const expectedRunnerVersion = "fixture-1";
  const expectedRunnerDigest = `sha256:${"d".repeat(64)}`;
  const sourceCore = new DurablePrpControlPlane({
    stateDirectory: resolve(root, "source"),
    identity: sourceIdentity,
    expectedRunnerVersion,
    expectedRunnerDigest,
  });
  let latestCheckpoint!: DurablePrpCheckpoint;
  sourceCore.setCheckpointPersistence(async value => { latestCheckpoint = value; });
  try {
    await sourceCore.flushCheckpoint();
    const sourceHeader = latestCheckpoint.records.get("header")!;
    sourceCore.stageRunAttachment(targetIdentity, {
      provider: { kind: "codex", instructions: "prepared attachment grant" },
    });
    await sourceCore.flushCheckpoint();
    const stagedHeader = latestCheckpoint.records.get("header")!;
    return { sourceHeader, stagedHeader };
  } finally {
    await sourceCore.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

describe("resolveNativeStagedAttachmentRecovery", () => {
  it("resolves a staged attachment across a new sandbox remoteCwd and MCP-only tool refresh when nativeToolRefreshOnResume is persisted", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const workspaceId = randomUUID();
    const normalizedSessionId = randomUUID();
    const runnerInstanceId = randomUUID();
    const sourceRunId = randomUUID();
    const targetRunId = randomUUID();
    const resultId = randomUUID();
    const sourceCwd = `/home/daytona/paperclip-workspace/.paperclip-workspaces/${workspaceId}-1-${randomUUID()}`;
    const targetCwd = `/home/daytona/paperclip-workspace/.paperclip-workspaces/${workspaceId}-1-${randomUUID()}`;
    const sourceExecution = executionFixture({
      companyId, agentId, issueId, runId: sourceRunId, executionWorkspaceId: workspaceId,
      normalizedSessionId, cwd: sourceCwd, runtimeContext: runtimeContextFixture("1".repeat(64)),
    });
    const currentExecution = parseNativeExecutionInput(executionFixture({
      companyId, agentId, issueId, runId: targetRunId, executionWorkspaceId: workspaceId,
      normalizedSessionId, cwd: targetCwd, runtimeContext: runtimeContextFixture("2".repeat(64)),
    }));
    const sourceIdentity: DurableRecoveryIdentity = {
      runnerInstanceId, environmentLeaseId: randomUUID(), runId: sourceRunId,
      normalizedSessionId, turnId: "source-turn", itemId: "source-item",
    };
    const targetIdentity: DurableRecoveryIdentity = {
      ...sourceIdentity, runId: targetRunId, turnId: "target-turn", itemId: "target-item",
    };
    const { sourceHeader, stagedHeader } = await buildHeaders(sourceIdentity, targetIdentity);
    const headerSpy = vi.spyOn(runnerCheckpoint, "loadNativeRunnerCheckpointHeader").mockResolvedValue(sourceHeader);
    try {
      const toolContract = nativeToolContractFingerprintForTarget("remote", "codex");
      const sourceRow = {
        run: {
          id: sourceRunId, companyId, agentId, nativeIssueId: issueId, nativeSessionId: normalizedSessionId,
          runnerInstanceId, runtimeMode: "native", status: "succeeded", finishedAt: new Date(),
          runnerProfileJson: {
            nativeExecutionInput: sourceExecution,
            nativeToolContractFingerprint: toolContract,
            sessionCheckpoint: {
              sessionId: "provider-session-1",
              providerSessionId: "provider-session-1",
              identity: { companyId, agentId, issueId, runId: sourceRunId, sessionId: normalizedSessionId },
            },
          },
        },
        coordinator: {
          companyId, issueId, runId: sourceRunId, phase: "committed", resultId,
          leaseOwner: null, leaseExpiresAt: null,
        },
        resultId,
        resultStatus: "accepted",
      };
      const baseCurrentRun = {
        id: targetRunId, companyId, agentId, nativeIssueId: issueId, nativeSessionId: normalizedSessionId,
        runnerInstanceId, runtimeMode: "native", status: "running", finishedAt: null,
        runnerProfileJson: {
          nativeExecutionInput: currentExecution,
          nativeToolRefreshOnResume: true,
        },
      };

      const resolved = await resolveNativeStagedAttachmentRecovery({
        db: mockSourceDb(sourceRow) as never,
        currentRun: baseCurrentRun,
        header: stagedHeader,
        expectedTarget: targetIdentity,
      });
      expect(resolved).not.toBeNull();
      expect(resolved?.sourceIdentity).toEqual(sourceIdentity);
      expect(resolved?.targetIdentity).toEqual(targetIdentity);
      expect(resolved?.checkpoint.providerSessionId).toBe("provider-session-1");

      // Without persisted nativeToolRefreshOnResume (e.g. an older release row), an MCP change still fails closed.
      const withoutFlag = await resolveNativeStagedAttachmentRecovery({
        db: mockSourceDb(sourceRow) as never,
        currentRun: { ...baseCurrentRun, runnerProfileJson: { nativeExecutionInput: currentExecution } },
        header: stagedHeader,
        expectedTarget: targetIdentity,
      });
      expect(withoutFlag).toBeNull();

      // Even with nativeToolRefreshOnResume: true, a non-MCP runtimeContext change (instructions) still fails closed.
      const changedInstructions = executionFixture({
        companyId, agentId, issueId, runId: targetRunId, executionWorkspaceId: workspaceId,
        normalizedSessionId, cwd: targetCwd, runtimeContext: runtimeContextFixture("2".repeat(64), "e".repeat(64)),
      });
      const withChangedInstructions = await resolveNativeStagedAttachmentRecovery({
        db: mockSourceDb(sourceRow) as never,
        currentRun: {
          ...baseCurrentRun,
          runnerProfileJson: { nativeExecutionInput: changedInstructions, nativeToolRefreshOnResume: true },
        },
        header: stagedHeader,
        expectedTarget: targetIdentity,
      });
      expect(withChangedInstructions).toBeNull();
    } finally {
      headerSpy.mockRestore();
    }
  });

  it.each([
    { label: "on->on", sourceCodeMode: true, currentCodeMode: true, passExplicit: true, expectResolved: true },
    { label: "on->on via contextSnapshot", sourceCodeMode: true, currentCodeMode: true, passExplicit: false, expectResolved: true },
    { label: "off->on", sourceCodeMode: false, currentCodeMode: true, passExplicit: true, expectResolved: false },
    { label: "off->on via contextSnapshot", sourceCodeMode: false, currentCodeMode: true, passExplicit: false, expectResolved: false },
    { label: "on->off", sourceCodeMode: true, currentCodeMode: false, passExplicit: true, expectResolved: false },
    { label: "on->off via contextSnapshot", sourceCodeMode: true, currentCodeMode: false, passExplicit: false, expectResolved: false },
    {
      label: "v21 remote source -> locked v21 remote current run",
      sourceCodeMode: false,
      currentCodeMode: false,
      passExplicit: true,
      sourceFingerprint: LEGACY_V21_REMOTE_CODEX_TOOL_CONTRACT_FINGERPRINT,
      currentFingerprint: LEGACY_V21_REMOTE_CODEX_TOOL_CONTRACT_FINGERPRINT,
      expectResolved: true,
    },
    {
      label: "v21 remote source -> unlocked current run rejects",
      sourceCodeMode: false,
      currentCodeMode: false,
      passExplicit: true,
      sourceFingerprint: LEGACY_V21_REMOTE_CODEX_TOOL_CONTRACT_FINGERPRINT,
      expectResolved: false,
    },
    {
      label: "v21 remote source -> v22 current run rejects",
      sourceCodeMode: false,
      currentCodeMode: false,
      passExplicit: true,
      sourceFingerprint: LEGACY_V21_REMOTE_CODEX_TOOL_CONTRACT_FINGERPRINT,
      currentFingerprint: nativeToolContractFingerprintForTarget("remote", "codex", { codeModeEnabled: false }),
      expectResolved: false,
    },
    {
      label: "v21 remote source -> locked v21 local current run rejects",
      sourceCodeMode: false,
      currentCodeMode: false,
      passExplicit: true,
      sourceFingerprint: LEGACY_V21_REMOTE_CODEX_TOOL_CONTRACT_FINGERPRINT,
      currentFingerprint: LEGACY_V21_LOCAL_CODEX_TOOL_CONTRACT_FINGERPRINT,
      expectResolved: false,
    },
    {
      label: "v22(true) source + locked v22(true) current run survives mid-run disable",
      sourceCodeMode: true,
      currentCodeMode: false,
      passExplicit: true,
      sourceFingerprint: nativeToolContractFingerprintForTarget("remote", "codex", { codeModeEnabled: true }),
      currentFingerprint: nativeToolContractFingerprintForTarget("remote", "codex", { codeModeEnabled: true }),
      expectResolved: true,
    },
    {
      label: "v22(false) source + locked v22(false) current run survives mid-run enable",
      sourceCodeMode: false,
      currentCodeMode: true,
      passExplicit: true,
      sourceFingerprint: nativeToolContractFingerprintForTarget("remote", "codex", { codeModeEnabled: false }),
      currentFingerprint: nativeToolContractFingerprintForTarget("remote", "codex", { codeModeEnabled: false }),
      expectResolved: true,
    },
    {
      label: "v22(true) source + locked v22(false) current run rejects",
      sourceCodeMode: true,
      currentCodeMode: false,
      passExplicit: true,
      sourceFingerprint: nativeToolContractFingerprintForTarget("remote", "codex", { codeModeEnabled: true }),
      currentFingerprint: nativeToolContractFingerprintForTarget("remote", "codex", { codeModeEnabled: false }),
      expectResolved: false,
    },
  ] as ReadonlyArray<{
    label: string;
    sourceCodeMode: boolean;
    currentCodeMode: boolean;
    passExplicit: boolean;
    sourceFingerprint?: string;
    currentFingerprint?: string;
    expectResolved: boolean;
  }>)("enforces Code Mode compatibility on staged attachment rescue: $label", async ({
    sourceCodeMode,
    currentCodeMode,
    passExplicit,
    sourceFingerprint,
    currentFingerprint,
    expectResolved,
  }) => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const workspaceId = randomUUID();
    const normalizedSessionId = randomUUID();
    const runnerInstanceId = randomUUID();
    const sourceRunId = randomUUID();
    const targetRunId = randomUUID();
    const resultId = randomUUID();
    const sharedRuntimeContext = runtimeContextFixture("3".repeat(64));
    const sourceExecution = executionFixture({
      companyId,
      agentId,
      issueId,
      runId: sourceRunId,
      executionWorkspaceId: workspaceId,
      normalizedSessionId,
      cwd: `/home/daytona/paperclip-workspace/.paperclip-workspaces/${workspaceId}-src`,
      runtimeContext: sharedRuntimeContext,
    });
    const currentExecution = parseNativeExecutionInput(
      executionFixture({
        companyId,
        agentId,
        issueId,
        runId: targetRunId,
        executionWorkspaceId: workspaceId,
        normalizedSessionId,
        cwd: `/home/daytona/paperclip-workspace/.paperclip-workspaces/${workspaceId}-dst`,
        runtimeContext: sharedRuntimeContext,
      }),
    );
    const sourceIdentity: DurableRecoveryIdentity = {
      runnerInstanceId,
      environmentLeaseId: randomUUID(),
      runId: sourceRunId,
      normalizedSessionId,
      turnId: "source-turn",
      itemId: "source-item",
    };
    const targetIdentity: DurableRecoveryIdentity = {
      ...sourceIdentity,
      runId: targetRunId,
      turnId: "target-turn",
      itemId: "target-item",
    };
    const { sourceHeader, stagedHeader } = await buildHeaders(sourceIdentity, targetIdentity);
    const headerSpy = vi.spyOn(runnerCheckpoint, "loadNativeRunnerCheckpointHeader").mockResolvedValue(sourceHeader);
    try {
      const sourceRow = {
        run: {
          id: sourceRunId,
          companyId,
          agentId,
          nativeIssueId: issueId,
          nativeSessionId: normalizedSessionId,
          runnerInstanceId,
          runtimeMode: "native",
          status: "succeeded",
          finishedAt: new Date(),
          runnerProfileJson: {
            nativeExecutionInput: sourceExecution,
            nativeToolContractFingerprint:
              sourceFingerprint ??
              nativeToolContractFingerprintForTarget("remote", "codex", {
                codeModeEnabled: sourceCodeMode,
              }),
            sessionCheckpoint: {
              sessionId: "provider-session-code-mode",
              providerSessionId: "provider-session-code-mode",
              identity: { companyId, agentId, issueId, runId: sourceRunId, sessionId: normalizedSessionId },
            },
          },
        },
        coordinator: {
          companyId,
          issueId,
          runId: sourceRunId,
          phase: "committed",
          resultId,
          leaseOwner: null,
          leaseExpiresAt: null,
        },
        resultId,
        resultStatus: "accepted",
      };
      const currentRun = {
        id: targetRunId,
        companyId,
        agentId,
        nativeIssueId: issueId,
        nativeSessionId: normalizedSessionId,
        runnerInstanceId,
        runtimeMode: "native",
        status: "running",
        finishedAt: null,
        contextSnapshot: passExplicit ? {} : { paperclipCodeModeEnabled: currentCodeMode },
        runnerProfileJson: {
          nativeExecutionInput: currentExecution,
          ...(currentFingerprint ? { nativeToolContractFingerprint: currentFingerprint } : {}),
        },
      };
      const resolved = await resolveNativeStagedAttachmentRecovery({
        db: mockSourceDb(sourceRow) as never,
        currentRun,
        header: stagedHeader,
        expectedTarget: targetIdentity,
        ...(passExplicit ? { codeModeEnabled: currentCodeMode } : {}),
      });
      if (expectResolved) {
        expect(resolved?.checkpoint.providerSessionId).toBe("provider-session-code-mode");
      } else {
        expect(resolved).toBeNull();
      }
    } finally {
      headerSpy.mockRestore();
    }
  });
});
