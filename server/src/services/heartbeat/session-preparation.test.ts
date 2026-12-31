import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import * as handoffModule from "../native-runtime/native-session-handoff.js";
import * as agentInstructionsModule from "../agent-instructions.js";
import * as runSessionResetModule from "../tool-access/connections/run-session-reset.js";
import * as workspacesModule from "./workspaces.js";
import {
  prepareHeartbeatSession,
  type HeartbeatSessionPreparationInput,
} from "./session-preparation.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createInput(
  overrides: {
    context?: Record<string, unknown>;
    lastRunId?: string | null;
    storedFingerprint?: string;
    adapterType?: string;
    getLatestAgentConfigRevision?: HeartbeatSessionPreparationInput["getLatestAgentConfigRevision"];
  } = {},
): HeartbeatSessionPreparationInput {
  const lastRunId = overrides.lastRunId === undefined ? "run-prev-1" : overrides.lastRunId;
  const sessionParamsJson: Record<string, unknown> = {
    sessionId: "native-session-1",
    ...(overrides.storedFingerprint
      ? { paperclipConfigFingerprint: overrides.storedFingerprint }
      : {}),
  };
  return {
    run: { id: "run-current-1", createdAt: new Date("2026-12-15T12:00:00.000Z") },
    agent: {
      id: "agent-1",
      companyId: "company-1",
      adapterType: overrides.adapterType ?? "paperclip_runner",
      adapterConfig: { model: "gemini-4-neon-medium" },
      runtimeConfig: {},
    } as unknown as HeartbeatSessionPreparationInput["agent"],
    task: {
      context: overrides.context ?? {},
      issueRef: null,
      issueContext: null,
      taskProjectContext: null,
      workspaceProjectContext: null,
      wakeCommentId: null,
      acceptedPlanContinuationWake: false,
      acceptedPlanWakeRoutingDecision: null,
    },
    session: {
      taskSession: lastRunId
        ? ({
            id: "task-session-1",
            companyId: "company-1",
            agentId: "agent-1",
            adapterType: overrides.adapterType ?? "paperclip_runner",
            taskKey: "issue:1",
            sessionParamsJson,
            sessionDisplayId: "native-session-1",
            lastRunId,
            lastError: null,
            createdAt: new Date("2026-12-15T11:00:00.000Z"),
            updatedAt: new Date("2026-12-15T11:00:00.000Z"),
          } as unknown as HeartbeatSessionPreparationInput["session"]["taskSession"])
        : null,
      taskSessionDecodedParams: lastRunId ? sessionParamsJson : null,
      explicitResumeSessionParams: null,
      explicitResumeSessionDisplayId: null,
      sessionCodec: {
        deserialize: (raw: Record<string, unknown> | null) => raw,
        serialize: (params: Record<string, unknown> | null) => params,
      } as unknown as HeartbeatSessionPreparationInput["session"]["sessionCodec"],
    },
    config: {
      runtimeConfig: { model: "gemini-4-neon-medium" },
      agentIdentity: undefined,
      issueAssigneeOverrides: undefined,
      originalAiIssueOverrides: undefined,
      managedAiRuntime: undefined,
      aiBinding: undefined,
      requestedAiBinding: undefined,
      secretManifest: [],
      runtimeSkillEntries: [],
      routineEnvContext: { env: null },
    },
    workspace: {
      requestedExecutionWorkspaceMode: "shared_workspace",
      effectiveExecutionWorkspaceMode: "shared_workspace",
      projectExecutionWorkspacePolicy: null,
      issueExecutionWorkspaceSettings: null,
      executionPolicy: null,
      requestedReusableExecutionWorkspaceConfig: null,
      reusableExistingExecutionWorkspace: null,
    },
    environment: {
      environmentResolution: { source: "default" } as HeartbeatSessionPreparationInput["environment"]["environmentResolution"],
      selectedEnvironmentId: null,
      selectedEnvironmentForConfig: null,
    },
    getLatestAgentConfigRevision:
      overrides.getLatestAgentConfigRevision ??
      vi.fn(async () => ({
        id: "rev-1",
        changedKeys: ["model"],
        createdAt: new Date("2026-12-15T11:00:00.000Z"),
      })),
  };
}

const fakeDb = {} as unknown as Db;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("prepareHeartbeatSession", () => {
  it("omits only a complete prompt-owned Grok question from fresh handoff history", async () => {
    const spy = vi.spyOn(handoffModule, "createNativeSessionHandoffLoader").mockReturnValue(async () => null);
    const comment = { id: "wake", body: "Current question", authorType: "user", bodyTruncated: false, deletedAt: null };
    const wake = { comments: [comment], latestCommentId: comment.id, truncated: false, fallbackFetchNeeded: false };
    const events = { owner: "wake_prompt", comments: [{ id: comment.id }] };
    async function prepare(changes: Record<string, unknown>) {
      const input = createInput({ lastRunId: null, context: {
        paperclipGrokChatOfferMarkdown: "Compact", paperclipWake: wake, paperclipTurnContext: { version: 1, events }, ...changes,
      } });
      input.task.issueRef = { id: "issue" };
      input.task.wakeCommentId = comment.id;
      input.preloaded = { managedInstructionsPromise: Promise.resolve(null) };
      await prepareHeartbeatSession(fakeDb, input);
      return spy.mock.calls.at(-1)![0];
    }
    expect(await prepare({})).toMatchObject({
      before: { runId: "run-current-1" }, throughCommentId: comment.id, currentWake: { id: comment.id, body: comment.body },
    });
    expect(await prepare({ conversationReplayThroughCommentId: "replay" }))
      .toMatchObject({ throughCommentId: "replay", currentWake: undefined });
    for (const changes of [
      { paperclipTurnContext: null }, { paperclipGrokChatOfferMarkdown: null }, { interactionKind: "questions" },
      { paperclipWake: { ...wake, truncated: true } }, { paperclipWake: { ...wake, fallbackFetchNeeded: true } },
      { paperclipWake: { ...wake, comments: [{ ...comment, bodyTruncated: true }] } },
      { paperclipWake: { ...wake, comments: [{ ...comment, id: "earlier" }, comment] } },
    ]) expect((await prepare(changes)).currentWake).toBeUndefined();
  });

  it("runs getLatestAgentConfigRevision, getManagedEntryFingerprint, and runContentDeleted concurrently", async () => {
    const revGate = deferred<{ id: string; changedKeys: string[]; createdAt: Date }>();
    const instructionsGate = deferred<{ entryPath: string; contentHash: string } | null>();
    const deletedGate = deferred<boolean>();

    let inFlight = 0;
    let maxInFlight = 0;
    const track = async <T>(promise: Promise<T>): Promise<T> => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        return await promise;
      } finally {
        inFlight -= 1;
      }
    };

    const getLatestAgentConfigRevision = vi.fn(() => track(revGate.promise));
    vi.spyOn(agentInstructionsModule, "agentInstructionsService").mockReturnValue({
      getManagedEntryFingerprint: vi.fn(() => track(instructionsGate.promise)),
    } as unknown as ReturnType<typeof agentInstructionsModule.agentInstructionsService>);
    vi.spyOn(runSessionResetModule, "runContentDeleted").mockImplementation(() => track(deletedGate.promise));
    vi.spyOn(workspacesModule, "buildEffectiveRunSessionConfigMetadata").mockResolvedValue({
      fingerprint: "fp-match",
      sources: {},
    } as unknown as Awaited<ReturnType<typeof workspacesModule.buildEffectiveRunSessionConfigMetadata>>);
    vi.spyOn(workspacesModule, "resolveTaskSessionConfigFreshness").mockReturnValue({
      reset: false,
      reasons: [],
      storedFingerprint: "fp-match",
      currentFingerprint: "fp-match",
    } as unknown as ReturnType<typeof workspacesModule.resolveTaskSessionConfigFreshness>);

    const resultPromise = prepareHeartbeatSession(
      fakeDb,
      createInput({ storedFingerprint: "fp-match", getLatestAgentConfigRevision }),
    );

    await vi.waitFor(() => {
      expect(maxInFlight).toBe(3);
    });

    revGate.resolve({ id: "rev-1", changedKeys: [], createdAt: new Date("2026-12-15T11:00:00.000Z") });
    instructionsGate.resolve(null);
    deletedGate.resolve(false);

    const result = await resultPromise;
    expect(result.resetTaskSession).toBe(false);
    expect(result.taskSessionForRun?.id).toBe("task-session-1");
  });

  it("resets the task session when concurrent runContentDeleted returns true", async () => {
    vi.spyOn(agentInstructionsModule, "agentInstructionsService").mockReturnValue({
      getManagedEntryFingerprint: vi.fn(async () => null),
    } as unknown as ReturnType<typeof agentInstructionsModule.agentInstructionsService>);
    vi.spyOn(runSessionResetModule, "runContentDeleted").mockResolvedValue(true);
    vi.spyOn(workspacesModule, "buildEffectiveRunSessionConfigMetadata").mockResolvedValue({
      fingerprint: "fp-match",
      sources: {},
    } as unknown as Awaited<ReturnType<typeof workspacesModule.buildEffectiveRunSessionConfigMetadata>>);
    vi.spyOn(workspacesModule, "resolveTaskSessionConfigFreshness").mockReturnValue({
      reset: false,
      reasons: [],
      storedFingerprint: "fp-match",
      currentFingerprint: "fp-match",
    } as unknown as ReturnType<typeof workspacesModule.resolveTaskSessionConfigFreshness>);

    const result = await prepareHeartbeatSession(fakeDb, createInput({ storedFingerprint: "fp-match" }));
    expect(result.resetTaskSession).toBe(true);
    expect(result.taskSessionForRun).toBeNull();
  });

  it("skips runContentDeleted when an early wake/workspace reset already applies", async () => {
    vi.spyOn(agentInstructionsModule, "agentInstructionsService").mockReturnValue({
      getManagedEntryFingerprint: vi.fn(async () => null),
    } as unknown as ReturnType<typeof agentInstructionsModule.agentInstructionsService>);
    const deletedSpy = vi.spyOn(runSessionResetModule, "runContentDeleted").mockResolvedValue(false);
    vi.spyOn(workspacesModule, "buildEffectiveRunSessionConfigMetadata").mockResolvedValue({
      fingerprint: "fp-match",
      sources: {},
    } as unknown as Awaited<ReturnType<typeof workspacesModule.buildEffectiveRunSessionConfigMetadata>>);
    vi.spyOn(workspacesModule, "resolveTaskSessionConfigFreshness").mockReturnValue({
      reset: false,
      reasons: [],
      storedFingerprint: "fp-match",
      currentFingerprint: "fp-match",
    } as unknown as ReturnType<typeof workspacesModule.resolveTaskSessionConfigFreshness>);

    const result = await prepareHeartbeatSession(
      fakeDb,
      createInput({ context: { workspaceSelectionChanged: true }, storedFingerprint: "fp-match" }),
    );
    expect(result.resetTaskSession).toBe(true);
    expect(deletedSpy).not.toHaveBeenCalled();
  });

  it("short-circuits cleanly without unhandledRejection when config freshness already forces a reset", async () => {
    vi.spyOn(agentInstructionsModule, "agentInstructionsService").mockReturnValue({
      getManagedEntryFingerprint: vi.fn(async () => null),
    } as unknown as ReturnType<typeof agentInstructionsModule.agentInstructionsService>);
    vi.spyOn(runSessionResetModule, "runContentDeleted").mockRejectedValue(new Error("transient db read error"));
    vi.spyOn(workspacesModule, "buildEffectiveRunSessionConfigMetadata").mockResolvedValue({
      fingerprint: "fp-new",
      sources: {},
    } as unknown as Awaited<ReturnType<typeof workspacesModule.buildEffectiveRunSessionConfigMetadata>>);
    vi.spyOn(workspacesModule, "resolveTaskSessionConfigFreshness").mockReturnValue({
      reset: true,
      reasons: ["config changed"],
      storedFingerprint: "fp-old",
      currentFingerprint: "fp-new",
    } as unknown as ReturnType<typeof workspacesModule.resolveTaskSessionConfigFreshness>);

    const result = await prepareHeartbeatSession(fakeDb, createInput({ storedFingerprint: "fp-old" }));
    expect(result.resetTaskSession).toBe(true);
    expect(result.sessionResetReason).toBe("config changed");
  });

  it("propagates runContentDeleted errors when config freshness does not short-circuit", async () => {
    vi.spyOn(agentInstructionsModule, "agentInstructionsService").mockReturnValue({
      getManagedEntryFingerprint: vi.fn(async () => null),
    } as unknown as ReturnType<typeof agentInstructionsModule.agentInstructionsService>);
    vi.spyOn(runSessionResetModule, "runContentDeleted").mockRejectedValue(new Error("db connection lost"));
    vi.spyOn(workspacesModule, "buildEffectiveRunSessionConfigMetadata").mockResolvedValue({
      fingerprint: "fp-match",
      sources: {},
    } as unknown as Awaited<ReturnType<typeof workspacesModule.buildEffectiveRunSessionConfigMetadata>>);
    vi.spyOn(workspacesModule, "resolveTaskSessionConfigFreshness").mockReturnValue({
      reset: false,
      reasons: [],
      storedFingerprint: "fp-match",
      currentFingerprint: "fp-match",
    } as unknown as ReturnType<typeof workspacesModule.resolveTaskSessionConfigFreshness>);

    await expect(
      prepareHeartbeatSession(fakeDb, createInput({ storedFingerprint: "fp-match" })),
    ).rejects.toThrow("db connection lost");
  });
});
