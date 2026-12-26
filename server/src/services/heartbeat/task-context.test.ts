import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import * as runPreparationModule from "./run-preparation.js";
import * as conversationConfirmationsModule from "../conversation-confirmation-context.js";
import * as runSecretRedactionModule from "../run-secret-redaction.js";
import * as workspacePreferencesModule from "../workspace-preferences.js";
import * as executionContinuationModule from "../execution-continuation.js";
import * as continuationSummaryModule from "../issue-continuation-summary.js";
import * as taskPlanContextModule from "../task-plan-context.js";
import * as loopGuardModule from "./loop-guard.js";
import { prepareHeartbeatTaskContext } from "./task-context.js";
import { ConfigurationIncompleteFailure } from "./run-preparation.js";
import { REDACTED_EVENT_VALUE } from "../../redaction.js";

function makeIssueContext(overrides: Record<string, unknown> = {}) {
  const id = (overrides.id as string | undefined) ?? randomUUID();
  return {
    id,
    identifier: "PAP-101",
    title: "Chat with agent",
    titleNeedsGeneration: false,
    description: "Check secret sk-live-secret-token-1234",
    status: "in_progress",
    priority: "medium",
    workMode: "standard",
    reviewPolicy: null,
    projectId: null,
    projectWorkspaceId: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    assigneeAgentId: null,
    assigneeAdapterOverrides: null,
    executionPolicy: null,
    executionState: null,
    executionWorkspaceSettings: null,
    parentId: null,
    createdByUserId: null,
    responsibleUserId: null,
    originKind: null,
    originId: null,
    originRunId: null,
    originIdentityContextId: null,
    continuationIdentityContextId: null,
    updatedAt: new Date(),
    chatCommunicationGuidance: null,
    chatAssignedAgentId: null,
    chatProvider: null,
    chatSlackCommand: null,
    externalConversationState: null,
    conversationAgentId: randomUUID(),
    conversationUserId: randomUUID(),
    conversationState: "active",
    conversationSessionGeneration: 1,
    conversationBoundaryCommentId: null,
    ...overrides,
  };
}

describe("prepareHeartbeatTaskContext overlap and redundant-read elimination", () => {
  it("overlaps Wave 1 wake comments, Wave 2 conversation confirmations, and trailing secret redaction in a single wave and skips getAncestors when parentId is null", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const commentId = randomUUID();
    const issueContext = makeIssueContext({
      conversationAgentId: agentId,
      parentId: null,
      originKind: "manual",
      title: "Chat redaction sk-live-secret-token-1234",
    });

    let enteredCount = 0;
    let releaseBarrier!: () => void;
    const allThreeEntered = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const markEntered = async () => {
      enteredCount += 1;
      if (enteredCount === 3) releaseBarrier();
      await allThreeEntered;
    };

    const wakeCommentsSpy = vi
      .spyOn(runPreparationModule, "readHeartbeatWakeComments")
      .mockImplementation(async () => {
        await markEntered();
        return [
          {
            id: commentId,
            issueId: issueContext.id,
            body: "Hello sk-live-secret-token-1234",
            authorType: "user",
            authorAgentId: null,
            authorUserId: issueContext.conversationUserId,
            presentation: null,
            metadata: null,
            deletedAt: null,
            deletedByType: null,
            deletedByAgentId: null,
            deletedByUserId: null,
            deletedByRunId: null,
            sourceTrust: "trusted",
          } as never,
        ];
      });
    const wakePayloadSpy = vi
      .spyOn(runPreparationModule, "buildPaperclipWakePayload")
      .mockResolvedValue({
        comments: [
          {
            id: commentId,
            body: "Hello sk-live-secret-token-1234",
            origin: null,
            attachments: [],
          },
        ],
      } as never);
    const confirmationsSpy = vi
      .spyOn(conversationConfirmationsModule, "getConversationConfirmationContext")
      .mockImplementation(async () => {
        await markEntered();
        return null;
      });
    const workspacePrefSpy = vi
      .spyOn(workspacePreferencesModule, "workspacePreferenceService")
      .mockReturnValue({
        get: vi.fn().mockResolvedValue(null),
      } as never);
    const redactionSpy = vi
      .spyOn(runSecretRedactionModule, "createRunSecretRedactionRegistry")
      .mockReturnValue({
        redactionValuesForIssue: vi.fn().mockImplementation(async () => {
          await markEntered();
          return ["sk-live-secret-token-1234"];
        }),
      } as never);
    const getAncestors = vi.fn().mockResolvedValue([]);

    try {
      const context: Record<string, unknown> = {
        issueId: issueContext.id,
        commentId,
        source: "issue.comment",
        conversationMode: true,
      };
      await prepareHeartbeatTaskContext({} as Db, {
        run: { id: runId },
        agent: { id: agentId, companyId, adapterType: "paperclip_runner", adapterConfig: { provider: "grok_bot" } },
        task: {
          issueRef: issueContext as never,
          issueContext: issueContext as never,
          context,
          taskSession: null,
        },
        policy: {
          trustPreset: { kind: "standard" } as never,
          experimentalInstanceSettings: {},
        },
        services: {
          issuesSvc: { getAncestors },
          getPinnedSkillTestContext: vi.fn().mockResolvedValue(null),
        },
      });

      expect(enteredCount).toBe(3);
      expect(getAncestors).not.toHaveBeenCalled();
      expect(String(context.paperclipTaskMarkdown ?? "")).not.toContain("sk-live-secret-token-1234");
      expect(context.paperclipGrokChatOfferMarkdown).toContain(`Chat redaction ${REDACTED_EVENT_VALUE}`);
      expect(context.paperclipGrokChatOfferMarkdown).not.toContain("sk-live-secret-token-1234");
      expect(String((context.paperclipWakeComment as { body?: string } | undefined)?.body ?? "")).not.toContain(
        "sk-live-secret-token-1234",
      );
    } finally {
      wakeCommentsSpy.mockRestore();
      wakePayloadSpy.mockRestore();
      confirmationsSpy.mockRestore();
      workspacePrefSpy.mockRestore();
      redactionSpy.mockRestore();
    }
  });

  it("passes known parentId to issuesSvc.getAncestors when parentId is non-null", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const parentId = randomUUID();
    const issueContext = makeIssueContext({
      conversationAgentId: agentId,
      parentId,
    });

    const wakeCommentsSpy = vi
      .spyOn(runPreparationModule, "readHeartbeatWakeComments")
      .mockResolvedValue([]);
    const wakePayloadSpy = vi
      .spyOn(runPreparationModule, "buildPaperclipWakePayload")
      .mockResolvedValue({ comments: [] } as never);
    const confirmationsSpy = vi
      .spyOn(conversationConfirmationsModule, "getConversationConfirmationContext")
      .mockResolvedValue(null);
    const workspacePrefSpy = vi
      .spyOn(workspacePreferencesModule, "workspacePreferenceService")
      .mockReturnValue({ get: vi.fn().mockResolvedValue(null) } as never);
    const redactionSpy = vi
      .spyOn(runSecretRedactionModule, "createRunSecretRedactionRegistry")
      .mockReturnValue({ redactionValuesForIssue: vi.fn().mockResolvedValue([]) } as never);
    const getAncestors = vi.fn().mockResolvedValue([]);

    try {
      await prepareHeartbeatTaskContext({} as Db, {
        run: { id: runId },
        agent: { id: agentId, companyId, adapterType: "paperclip_runner" },
        task: {
          issueRef: issueContext as never,
          issueContext: issueContext as never,
          context: { issueId: issueContext.id },
          taskSession: null,
        },
        policy: {
          trustPreset: { kind: "standard" } as never,
          experimentalInstanceSettings: {},
        },
        services: {
          issuesSvc: { getAncestors },
          getPinnedSkillTestContext: vi.fn().mockResolvedValue(null),
        },
      });

      expect(getAncestors).toHaveBeenCalledTimes(1);
      expect(getAncestors).toHaveBeenCalledWith(issueContext.id, { parentId });
    } finally {
      wakeCommentsSpy.mockRestore();
      wakePayloadSpy.mockRestore();
      confirmationsSpy.mockRestore();
      workspacePrefSpy.mockRestore();
      redactionSpy.mockRestore();
    }
  });

  it("throws ConfigurationIncompleteFailure without running continuation or wake payload when a skill_test has no pinned version", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueContext = makeIssueContext({
      conversationAgentId: null,
      conversationUserId: null,
      workMode: "skill_test",
      assigneeAgentId: agentId,
      parentId: null,
    });

    const summarySpy = vi
      .spyOn(continuationSummaryModule, "getIssueContinuationSummaryDocument")
      .mockResolvedValue(null);
    const taskPlanSpy = vi
      .spyOn(taskPlanContextModule, "getTaskPlanContext")
      .mockResolvedValue(null as never);
    const wakeCommentsSpy = vi
      .spyOn(runPreparationModule, "readHeartbeatWakeComments")
      .mockResolvedValue([]);
    const continuationSpy = vi
      .spyOn(executionContinuationModule, "buildExecutionContinuation")
      .mockResolvedValue(null as never);
    const wakePayloadSpy = vi
      .spyOn(runPreparationModule, "buildPaperclipWakePayload")
      .mockResolvedValue({ comments: [] } as never);
    const redactionSpy = vi
      .spyOn(runSecretRedactionModule, "createRunSecretRedactionRegistry")
      .mockReturnValue({ redactionValuesForIssue: vi.fn().mockResolvedValue([]) } as never);

    try {
      await expect(
        prepareHeartbeatTaskContext({} as Db, {
          run: { id: runId },
          agent: { id: agentId, companyId, adapterType: "paperclip_runner" },
          task: {
            issueRef: issueContext as never,
            issueContext: issueContext as never,
            context: { issueId: issueContext.id },
            taskSession: null,
          },
          policy: {
            trustPreset: { kind: "standard" } as never,
            experimentalInstanceSettings: {},
          },
          services: {
            issuesSvc: { getAncestors: vi.fn().mockResolvedValue([]) },
            getPinnedSkillTestContext: vi.fn().mockResolvedValue(null),
          },
        }),
      ).rejects.toBeInstanceOf(ConfigurationIncompleteFailure);

      expect(continuationSpy).not.toHaveBeenCalled();
      expect(wakePayloadSpy).not.toHaveBeenCalled();
    } finally {
      summarySpy.mockRestore();
      taskPlanSpy.mockRestore();
      wakeCommentsSpy.mockRestore();
      continuationSpy.mockRestore();
      wakePayloadSpy.mockRestore();
      redactionSpy.mockRestore();
    }
  });

  it("pins context.paperclipCodeModeEnabled from experimentalInstanceSettings.enableCodeMode", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueContext = makeIssueContext({
      conversationAgentId: null,
      conversationUserId: null,
      assigneeAgentId: agentId,
      parentId: null,
    });
    const summarySpy = vi
      .spyOn(continuationSummaryModule, "getIssueContinuationSummaryDocument")
      .mockResolvedValue(null);
    const taskPlanSpy = vi
      .spyOn(taskPlanContextModule, "getTaskPlanContext")
      .mockResolvedValue(null as never);
    const confirmationsSpy = vi
      .spyOn(conversationConfirmationsModule, "getConversationConfirmationContext")
      .mockResolvedValue(null);
    const workspacePrefSpy = vi
      .spyOn(workspacePreferencesModule, "workspacePreferenceService")
      .mockReturnValue({ get: vi.fn().mockResolvedValue(null) } as never);
    const wakeCommentsSpy = vi
      .spyOn(runPreparationModule, "readHeartbeatWakeComments")
      .mockResolvedValue([]);
    const wakePayloadSpy = vi
      .spyOn(runPreparationModule, "buildPaperclipWakePayload")
      .mockResolvedValue({ comments: [] } as never);
    const continuationSpy = vi
      .spyOn(executionContinuationModule, "buildExecutionContinuation")
      .mockResolvedValue(null as never);
    const redactionSpy = vi
      .spyOn(runSecretRedactionModule, "createRunSecretRedactionRegistry")
      .mockReturnValue({ redactionValuesForIssue: vi.fn().mockResolvedValue([]) } as never);
    try {
      const offContext: Record<string, unknown> = { issueId: issueContext.id };
      await prepareHeartbeatTaskContext({} as Db, {
        run: { id: runId },
        agent: { id: agentId, companyId, adapterType: "paperclip_runner" },
        task: { issueRef: issueContext as never, issueContext: issueContext as never, context: offContext, taskSession: null },
        policy: { trustPreset: { kind: "standard" } as never, experimentalInstanceSettings: {} },
        services: { issuesSvc: { getAncestors: vi.fn().mockResolvedValue([]) }, getPinnedSkillTestContext: vi.fn().mockResolvedValue(null) },
      });
      expect(offContext.paperclipCodeModeEnabled).toBe(false);
      expect(String(offContext.paperclipTaskMarkdown ?? "")).not.toContain("Code Mode directive:");

      const onContext: Record<string, unknown> = { issueId: issueContext.id };
      await prepareHeartbeatTaskContext({} as Db, {
        run: { id: runId },
        agent: { id: agentId, companyId, adapterType: "paperclip_runner" },
        task: { issueRef: issueContext as never, issueContext: issueContext as never, context: onContext, taskSession: null },
        policy: { trustPreset: { kind: "standard" } as never, experimentalInstanceSettings: { enableCodeMode: true } },
        services: { issuesSvc: { getAncestors: vi.fn().mockResolvedValue([]) }, getPinnedSkillTestContext: vi.fn().mockResolvedValue(null) },
      });
      expect(onContext.paperclipCodeModeEnabled).toBe(true);
      expect(String(onContext.paperclipTaskMarkdown ?? "")).toContain("Code Mode directive:");
      expect(String(onContext.paperclipTaskMarkdown ?? "")).toContain("Code Mode (`run_paperclip_script`) is enabled.");
      expect(String(onContext.paperclipTaskMarkdown ?? "")).toContain("batch-updating");

      for (const workMode of ["planning", "ask"] as const) {
        const readOnlyIssue = makeIssueContext({
          ...issueContext,
          workMode,
        });
        const readOnlyContext: Record<string, unknown> = { issueId: readOnlyIssue.id };
        await prepareHeartbeatTaskContext({} as Db, {
          run: { id: runId },
          agent: { id: agentId, companyId, adapterType: "paperclip_runner" },
          task: { issueRef: readOnlyIssue as never, issueContext: readOnlyIssue as never, context: readOnlyContext, taskSession: null },
          policy: { trustPreset: { kind: "standard" } as never, experimentalInstanceSettings: { enableCodeMode: true } },
          services: { issuesSvc: { getAncestors: vi.fn().mockResolvedValue([]) }, getPinnedSkillTestContext: vi.fn().mockResolvedValue(null) },
        });
        expect(String(readOnlyContext.paperclipTaskMarkdown ?? "")).toContain("enabled in read-only mode");
        expect(String(readOnlyContext.paperclipTaskMarkdown ?? "")).not.toContain("batch-updating");
      }

      const museContext: Record<string, unknown> = { issueId: issueContext.id };
      await prepareHeartbeatTaskContext({} as Db, {
        run: { id: runId },
        agent: { id: agentId, companyId, adapterType: "paperclip_runner", adapterConfig: { provider: "muse" } },
        task: { issueRef: issueContext as never, issueContext: issueContext as never, context: museContext, taskSession: null },
        policy: { trustPreset: { kind: "standard" } as never, experimentalInstanceSettings: { enableCodeMode: true } },
        services: { issuesSvc: { getAncestors: vi.fn().mockResolvedValue([]) }, getPinnedSkillTestContext: vi.fn().mockResolvedValue(null) },
      });
      expect(String(museContext.paperclipTaskMarkdown ?? "")).not.toContain("Code Mode directive:");

      const reviewContext: Record<string, unknown> = {
        issueId: issueContext.id,
        nativeReviewInteractionId: randomUUID(),
        nativeReviewDecisionId: randomUUID(),
      };
      await prepareHeartbeatTaskContext({} as Db, {
        run: { id: runId },
        agent: { id: agentId, companyId, adapterType: "paperclip_runner" },
        task: { issueRef: issueContext as never, issueContext: issueContext as never, context: reviewContext, taskSession: null },
        policy: { trustPreset: { kind: "standard" } as never, experimentalInstanceSettings: { enableCodeMode: true } },
        services: { issuesSvc: { getAncestors: vi.fn().mockResolvedValue([]) }, getPinnedSkillTestContext: vi.fn().mockResolvedValue(null) },
      });
      expect(String(reviewContext.paperclipTaskMarkdown ?? "")).not.toContain("Code Mode directive:");
    } finally {
      summarySpy.mockRestore();
      taskPlanSpy.mockRestore();
      confirmationsSpy.mockRestore();
      workspacePrefSpy.mockRestore();
      wakeCommentsSpy.mockRestore();
      wakePayloadSpy.mockRestore();
      continuationSpy.mockRestore();
      redactionSpy.mockRestore();
    }
  });

  it("passes the loop guard notice into the wake payload and stays fail-open when the lookup fails", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueContext = makeIssueContext({ conversationAgentId: agentId, parentId: null });

    const wakeCommentsSpy = vi
      .spyOn(runPreparationModule, "readHeartbeatWakeComments")
      .mockResolvedValue([]);
    const wakePayloadSpy = vi
      .spyOn(runPreparationModule, "buildPaperclipWakePayload")
      .mockResolvedValue({ comments: [] } as never);
    const confirmationsSpy = vi
      .spyOn(conversationConfirmationsModule, "getConversationConfirmationContext")
      .mockResolvedValue(null);
    const workspacePrefSpy = vi
      .spyOn(workspacePreferencesModule, "workspacePreferenceService")
      .mockReturnValue({ get: vi.fn().mockResolvedValue(null) } as never);
    const redactionSpy = vi
      .spyOn(runSecretRedactionModule, "createRunSecretRedactionRegistry")
      .mockReturnValue({ redactionValuesForIssue: vi.fn().mockResolvedValue([]) } as never);
    const loopGuardSpy = vi
      .spyOn(loopGuardModule, "loadLoopGuardNotice")
      .mockResolvedValue("Loop guard: test notice");

    const input = () => ({
      run: { id: runId },
      agent: { id: agentId, companyId, adapterType: "paperclip_runner" },
      task: {
        issueRef: issueContext as never,
        issueContext: issueContext as never,
        context: { issueId: issueContext.id },
        taskSession: null,
      },
      policy: {
        trustPreset: { kind: "standard" } as never,
        experimentalInstanceSettings: {},
      },
      services: {
        issuesSvc: { getAncestors: vi.fn().mockResolvedValue([]) },
        getPinnedSkillTestContext: vi.fn().mockResolvedValue(null),
      },
    });

    try {
      await prepareHeartbeatTaskContext({} as Db, input());

      expect(loopGuardSpy).toHaveBeenCalledWith(
        expect.objectContaining({ issueId: issueContext.id, agentId, excludeRunId: runId }),
      );
      expect(wakePayloadSpy).toHaveBeenCalledWith(
        expect.objectContaining({ loopGuardNotice: "Loop guard: test notice" }),
      );

      loopGuardSpy.mockRejectedValue(new Error("lookup failed"));
      wakePayloadSpy.mockClear();
      await prepareHeartbeatTaskContext({} as Db, input());

      expect(wakePayloadSpy).toHaveBeenCalledWith(
        expect.objectContaining({ loopGuardNotice: null }),
      );
    } finally {
      wakeCommentsSpy.mockRestore();
      wakePayloadSpy.mockRestore();
      confirmationsSpy.mockRestore();
      workspacePrefSpy.mockRestore();
      redactionSpy.mockRestore();
      loopGuardSpy.mockRestore();
    }
  });
});
