import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";
import { buildNativeModelEnvelope, DurablePrpControlPlane } from "../../vendor/paperclip-runner/index.js";
import { buildNativeExecutionInput } from "./native-execution-input.js";
import { nativeRuntimeContextFixture } from "./runtime-context.test-fixture.js";

it.each([false, true])("journals a long task's encoded continuation without losing current direction (resumed: %s)", async resumed => {
  const now = "2026-01-01T00:00:00.000Z";
  const request = "Investigate the remaining failures. Wait for approval before deployment.";
  const message = (index: number, body: string) => ({
    id: `comment-${index}`, authorType: "user", authorId: "board", body,
    createdAt: now, updatedAt: now, deleted: false, sourceTrust: null,
  });
  const messages = Array.from({ length: 120 }, (_, index) => message(index,
    'Progress <report> "quoted" \\path\n'.repeat(100)));
  messages.push(message(120, request));
  const continuation: ExecutionContinuationEnvelope = {
    version: 1, companyId: "company", issueId: "issue",
    trigger: { reason: "issue_commented", interactionId: null, sourceRunId: null },
    originCommentIds: [messages[0]!.id], objective: request,
    objectiveSource: { kind: "comment", id: messages.at(-1)!.id, revision: now },
    messages, resumeDelta: { baseRunId: "previous-run", messages },
    interactionOutcomes: [], completedWork: "Earlier changes are already merged.",
    completedActions: Array.from({ length: 100 }, (_, index) => ({
      runId: "previous-run", receiptId: `receipt-${index}`, operationId: "record_work_product",
      result: { status: "completed", summary: 'Saved "result" <data>\n'.repeat(50) },
    })),
    unresolvedInteractionIds: ["deployment-approval"],
    coverage: { kind: "full_task_history", throughCommentId: messages.at(-1)!.id, summaryThroughCommentId: null },
  };
  const original = JSON.stringify(continuation);
  const input = buildNativeExecutionInput({
    companyId: "company", runId: "run", agentId: "agent",
    issue: { id: "issue", identifier: "TASK-1", title: "Investigate failures", description: request, workMode: "standard" },
    taskPrompt: request,
    wakePayload: { reason: "issue_commented", issue: { id: "issue", workMode: "standard", status: "in_progress" },
      executionContinuation: continuation },
    workspace: { id: "workspace", cwd: "/workspace", repoUrl: null, repoRef: null, branchName: null },
    normalizedSessionId: resumed ? "session" : null,
    resumedSession: resumed,
    ...(resumed ? { previousTurn: { runId: "previous-run", task: { title: "Investigate failures", description: request } } } : {}),
    provider: "acpx", acpxAgent: "claude", model: "claude-opus-5-5", acpxPermissionMode: "approve-all",
    completionContract: { id: "contract", sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
      contract: { revision: "1", objective: request, criteria: [{ id: "result", requirement: request }] } },
    runtimeContext: nativeRuntimeContextFixture(),
  });
  const text = JSON.stringify(buildNativeModelEnvelope(input));
  const directory = mkdtempSync(join(tmpdir(), "paperclip-continuation-command-"));
  const core = new DurablePrpControlPlane({
    stateDirectory: directory,
    identity: { runnerInstanceId: "runner", environmentLeaseId: "lease", runId: "run",
      normalizedSessionId: "session", turnId: "turn", itemId: "item" },
    expectedRunnerVersion: "0.3.0", expectedRunnerDigest: `sha256:${"b".repeat(64)}`,
  });
  try {
    expect(() => core.queueCommand("turn.start", { text })).not.toThrow();
    expect(core.store.state.commands.at(-1)?.payload.text).toBe(text);
    expect(text).toContain(request);
    expect(text).toContain("deployment-approval");
    expect(text).toContain("get_task_context");
    expect(JSON.stringify(continuation)).toBe(original);
  } finally {
    await core.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("keeps azure_foundry model envelopes with foundryTurnInput within the PRP command frame budget", async () => {
  const now = "2026-01-01T00:00:00.000Z";
  const request = "Summarize rollout status and list remaining risks.";
  const message = (index: number, body: string) => ({
    id: `comment-${index}`, authorType: "user", authorId: "board", body,
    createdAt: now, updatedAt: now, deleted: false, sourceTrust: null,
  });
  const messages = Array.from({ length: 120 }, (_, index) => message(index,
    'Progress <report> "quoted" \\path\n'.repeat(100)));
  messages.push(message(120, request));
  const continuation: ExecutionContinuationEnvelope = {
    version: 1, companyId: "company", issueId: "issue",
    trigger: { reason: "issue_commented", interactionId: null, sourceRunId: null },
    originCommentIds: [messages.at(-1)!.id], objective: request,
    objectiveSource: { kind: "comment", id: messages.at(-1)!.id, revision: now },
    messages, resumeDelta: { baseRunId: "previous-run", messages: [messages.at(-1)!] },
    interactionOutcomes: [], completedWork: "Earlier changes are already merged.",
    completedActions: [],
    unresolvedInteractionIds: [],
    coverage: { kind: "full_task_history", throughCommentId: messages.at(-1)!.id, summaryThroughCommentId: null },
  };
  const input = buildNativeExecutionInput({
    companyId: "company", runId: "run", agentId: "agent",
    issue: { id: "issue", identifier: "TASK-2", title: "Investigate Foundry budget", description: request, workMode: "standard" },
    taskPrompt: request,
    wakePayload: { reason: "issue_commented", issue: { id: "issue", workMode: "standard", status: "in_progress" },
      executionContinuation: continuation },
    workspace: { id: "workspace", cwd: "/workspace", repoUrl: null, repoRef: null, branchName: null },
    normalizedSessionId: "session",
    provider: "azure_foundry",
    model: null,
    azureFoundryProfile: {
      profileId: "foundry-prof-1",
      connectionId: "conn-1",
      projectEndpoint: "https://example.services.ai.azure.com/api/projects/demo",
      agentName: "foundry-analyst",
      protocol: "responses",
      enablePaperclipMcp: false,
    },
    maxEstimatedSessionCostUsd: 5,
    completionContract: { id: "contract", sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
      contract: { revision: "1", objective: request, criteria: [{ id: "result", requirement: request }] } },
    runtimeContext: nativeRuntimeContextFixture(),
  });
  const envelope = buildNativeModelEnvelope(input);
  const text = JSON.stringify(envelope);
  const directory = mkdtempSync(join(tmpdir(), "paperclip-foundry-command-"));
  const core = new DurablePrpControlPlane({
    stateDirectory: directory,
    identity: { runnerInstanceId: "runner", environmentLeaseId: "lease", runId: "run",
      normalizedSessionId: "session", turnId: "turn", itemId: "item" },
    expectedRunnerVersion: "0.3.0", expectedRunnerDigest: `sha256:${"b".repeat(64)}`,
  });
  try {
    expect(() => core.queueCommand("turn.start", { text })).not.toThrow();
    if (envelope.schema !== "paperclip.native-model-envelope.v3") throw new Error("unexpected schema");
    expect(envelope.foundryTurnInput?.fresh).toContain(request);
    expect(envelope.foundryTurnInput?.resumed).toContain(request);
  } finally {
    await core.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([200_000, 450_000])("starts azure_foundry tasks with a %i-byte description, source-referenced completion contract, and wake comment without command_payload_too_large", async descBytes => {
  const hugeDescription = "Specification line with \"quotes\" and <tags>.\n".repeat(Math.ceil(descBytes / 45)).slice(0, descBytes).trim();
  const descDigest = createHash("sha256").update(hugeDescription).digest("hex");
  const latestInstruction = "Latest instruction: validate canary health checks before proceeding.";
  const input = buildNativeExecutionInput({
    companyId: "company", runId: "run", agentId: "agent",
    issue: { id: "issue", identifier: "TASK-3", title: "Large specification rollout", description: hugeDescription, workMode: "standard" },
    taskPrompt: `# TASK-3: Large specification rollout\n\n${hugeDescription}`,
    turnContext: {
      version: 1,
      assignment: { owner: "task_markdown", description: { id: "issue", revision: descDigest } },
      events: { owner: "wake_prompt", comments: [] },
    },
    wakePayload: {
      reason: "issue_commented",
      issue: { id: "issue", identifier: "TASK-3", title: "Large specification rollout", description: hugeDescription, workMode: "standard", status: "in_progress" },
      commentIds: ["c-latest"],
      latestCommentId: "c-latest",
      comments: [{ id: "c-latest", authorType: "user", authorId: "board", body: latestInstruction }],
    },
    workspace: { id: "workspace", cwd: "/workspace", repoUrl: null, repoRef: null, branchName: null },
    normalizedSessionId: "session",
    provider: "azure_foundry",
    model: null,
    azureFoundryProfile: {
      profileId: "foundry-prof-1",
      connectionId: "conn-1",
      projectEndpoint: "https://example.services.ai.azure.com/api/projects/demo",
      agentName: "foundry-analyst",
      protocol: "responses",
      enablePaperclipMcp: false,
    },
    maxEstimatedSessionCostUsd: 5,
    completionContract: {
      id: "contract",
      sha256: `sha256:${"a".repeat(64)}`,
      schemaVersion: "paperclip.run-result.v1",
      contract: { revision: "1", objective: hugeDescription, criteria: [{ id: "result", requirement: hugeDescription }] },
      sources: [{ id: "result", source: { kind: "description", id: "issue", revision: descDigest } }],
    },
    runtimeContext: nativeRuntimeContextFixture(),
  });
  const envelope = buildNativeModelEnvelope(input);
  const text = JSON.stringify(envelope);
  const directory = mkdtempSync(join(tmpdir(), "paperclip-foundry-large-desc-"));
  const core = new DurablePrpControlPlane({
    stateDirectory: directory,
    identity: { runnerInstanceId: "runner", environmentLeaseId: "lease", runId: "run",
      normalizedSessionId: "session", turnId: "turn", itemId: "item" },
    expectedRunnerVersion: "0.3.0", expectedRunnerDigest: `sha256:${"b".repeat(64)}`,
  });
  try {
    expect(() => core.queueCommand("turn.start", { text })).not.toThrow();
    if (envelope.schema !== "paperclip.native-model-envelope.v3") throw new Error("unexpected schema");
    expect(envelope.task).not.toHaveProperty("description");
    expect(envelope.foundryTurnInput?.fresh).toContain(latestInstruction);
    expect(envelope.foundryTurnInput?.resumed).toContain(latestInstruction);
  } finally {
    await core.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
