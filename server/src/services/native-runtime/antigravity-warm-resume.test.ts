import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PAPERCLIP_EXECUTION_PROMPT,
  PAPERCLIP_EXECUTION_PROMPT_REVISION,
  canonicalNativeRuntimeContextDigest,
  describeRunnerdNativeSessionBackend,
  nativeRuntimePromptDigest,
} from "../../vendor/paperclip-runner/index.js";
import { LIVE_APP_CONTRACT } from "./app-tool-contract.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import {
  buildNativeExecutionWithCheckpoint,
  nativeToolContractFingerprintForTarget,
} from "./native-session-resume.js";

function liveAppRuntimeContext(rootPath: string) {
  const base = {
    prompt: {
      revision: PAPERCLIP_EXECUTION_PROMPT_REVISION,
      text: PAPERCLIP_EXECUTION_PROMPT,
      digest: nativeRuntimePromptDigest(),
    },
    instructions: {
      entryPath: "AGENTS.md",
      bundle: {
        schema: "paperclip.runtime-asset.v1" as const,
        digest: "a".repeat(64),
        manifestDigest: "a".repeat(64),
        rootPath,
        fileCount: 1,
        totalBytes: 12,
      },
    },
    skills: [],
    mcp: {
      assignmentSetId: LIVE_APP_CONTRACT,
      bindingId: null,
      digest: "63e4e10098ba6d063eb78eeeeab162aa83fde5a343238292b0d0c14d71daf446",
    },
  };
  return {
    ...base,
    aggregateDigest: canonicalNativeRuntimeContextDigest(base),
  };
}

describe("Antigravity live-app warm session resume", () => {
  it("advertises toolRefreshOnResume and rebinds a live-app Antigravity checkpoint without rotating normalizedSessionId", async () => {
    const instructionsRoot = mkdtempSync(join(tmpdir(), "antigravity-warm-resume-"));
    writeFileSync(join(instructionsRoot, "AGENTS.md"), "Follow rules");
    try {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const agentId = randomUUID();
    const workspaceId = randomUUID();
    const priorRunId = randomUUID();
    const nextRunId = randomUUID();
    const normalizedSessionId = randomUUID();
    const runtimeContext = liveAppRuntimeContext(instructionsRoot);

    const buildForRun = (runId: string, sessionId: string, resumedSession: boolean) =>
      buildNativeExecutionInput({
        companyId,
        runId,
        agentId,
        normalizedSessionId: sessionId,
        resumedSession,
        taskPrompt: "Reply PONG",
        provider: "acpx",
        acpxAgent: "antigravity",
        model: "gemini-4-neon-high",
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 600_000 },
        workspace: {
          id: workspaceId,
          cwd: `/workspaces/${issueId}`,
          repoUrl: null,
          repoRef: null,
          branchName: null,
        },
        issue: {
          id: issueId,
          identifier: "TEST-1",
          title: "Antigravity warm turn",
          description: "Reply PONG",
          workMode: "standard",
        },
        completionContract: {
          id: randomUUID(),
          sha256: "d".repeat(64),
          schemaVersion: "1",
          contract: {
            revision: "1",
            objective: "Reply PONG",
            criteria: [{ id: "objective", requirement: "Reply PONG" }],
          },
        },
        runtimeContext,
      });

    const priorExecution = buildForRun(priorRunId, normalizedSessionId, false);
    const descriptor = await describeRunnerdNativeSessionBackend(priorExecution);
    expect(descriptor.capabilities.resume).toBe(true);
    expect(descriptor.capabilities.toolRefreshOnResume).toBe(true);

    const previousRun = {
      id: priorRunId,
      companyId,
      agentId,
      nativeSessionId: normalizedSessionId,
      errorCode: null,
      runnerProfileJson: {
        mode: "native",
        backend: "acpx_runtime",
        nativeToolContractFingerprint: nativeToolContractFingerprintForTarget("remote", "acpx", {
          codeModeEnabled: false,
          liveApps: true,
        }),
        nativeExecutionInput: priorExecution,
        sessionCheckpoint: {
          schema: "paperclip.native-session-checkpoint.v1",
          backendKind: "runner",
          driverKind: "acpx_runtime",
          sessionId: "antigravity-cli:paperclip-prior-thread",
          providerSessionId: randomUUID(),
          identity: {
            runId: priorRunId,
            sessionId: normalizedSessionId,
            companyId,
            issueId,
            agentId,
          },
          cursor: "23",
          goal: null,
          lineage: [],
          activeTurnId: null,
          terminalTurns: [],
          pendingRuntimeRequests: [],
          semanticResult: {
            schema: "paperclip.run_result.v1",
            summary: "Replied PONG",
            evidence: [],
            artifacts: [],
            verification: [],
            attentionRequests: [],
            reportedWorkDisposition: "done",
          },
          terminal: {
            schema: "paperclip.prp.terminal.v1",
            runTerminalState: "succeeded",
            turnTerminalState: "completed",
            reportedWorkDisposition: "done",
          },
        },
      },
    };

    const rebound = buildNativeExecutionWithCheckpoint({
      previousRun,
      normalizedSessionId,
      executionTargetKind: "remote",
      toolRefreshOnResume: descriptor.capabilities.toolRefreshOnResume === true,
      refreshTools: false,
      codeModeEnabled: false,
      buildExecution: ({ normalizedSessionId: sid, resumedSession }) =>
        buildForRun(nextRunId, sid, resumedSession),
    });

    expect(rebound.checkpoint).not.toBeNull();
    expect(rebound.normalizedSessionId).toBe(normalizedSessionId);
    expect(rebound.execution.session.normalizedSessionId).toBe(normalizedSessionId);

    const refusedWithoutRefresh = buildNativeExecutionWithCheckpoint({
      previousRun,
      normalizedSessionId,
      executionTargetKind: "remote",
      toolRefreshOnResume: false,
      refreshTools: false,
      codeModeEnabled: false,
      buildExecution: ({ normalizedSessionId: sid, resumedSession }) =>
        buildForRun(nextRunId, sid, resumedSession),
    });

    expect(refusedWithoutRefresh.checkpoint).toBeNull();
    expect(refusedWithoutRefresh.normalizedSessionId).not.toBe(normalizedSessionId);
    } finally {
      rmSync(instructionsRoot, { recursive: true, force: true });
    }
  });
});
