import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { startRecoveryPostgres } from "../../__tests__/helpers/recovery-postgres.js";
import { createAssignedMcpTools } from "./assigned-mcp-tools.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { ToolGatewayHttpError, type ToolGatewayDescriptor, type ToolGatewayService } from "../tool-gateway.js";
import * as connectorRuntime from "../connector-runtime.js";
import { forbidden } from "../../errors.js";

describe("PaperclipRunnerToolAuthority assigned-tool gateway error boundary", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>> | null = null;
  let db: ReturnType<typeof createDb>;
  const companyId = "00000000-0000-4000-8000-000000000201";
  const agentId = "00000000-0000-4000-8000-000000000202";
  const issueId = "00000000-0000-4000-8000-000000000203";
  const runId = "00000000-0000-4000-8000-000000000204";

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("paperclip-assigned-tool-error-");
    db = createDb(temporary.connectionString);
    await db.insert(companies).values({
      id: companyId,
      name: "Assigned Tool Error Test Co",
      issuePrefix: "ATE",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Reviewer",
      role: "engineer",
      adapterType: "paperclip_runner",
      adapterConfig: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: issueId,
      invocationSource: "assignment",
      contextSnapshot: { issueId, taskId: issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Review PR",
      status: "in_progress",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
    });
  }, 60_000);

  afterAll(async () => {
    await temporary?.cleanup();
  });

  async function buildAuthority(executeTool: ReturnType<typeof vi.fn>) {
    const descriptor: ToolGatewayDescriptor = {
      name: "github-bot.5e7ee923-e557-4ca4-8c89-ecfe51406679:read_pull_request",
      displayName: "Read pull request",
      description: "Read PR metadata",
      risk: "read",
      providerType: "mcp_remote_http",
      pluginId: "github-bot",
      parametersSchema: { type: "object", properties: { section: { type: "string" } } },
    };
    const gateway = {
      listToolsForNamedGateway: vi.fn().mockResolvedValue([descriptor]),
      executeTool,
    } as unknown as ToolGatewayService;
    const assignedMcpTools = await createAssignedMcpTools({
      gateway,
      gatewayPublicId: "gw-test",
      bearerToken: "tok-test",
    });
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
      assignedMcpTools,
    });
    const toolName = String(assignedMcpTools.definitions()[0]!.name);
    return { authority, toolName, cleanup: () => assignedMcpTools.close() };
  }

  it("prefixes 4xx ToolGatewayHttpError reasonCode so ACPX preserves actionable refusals like github_review_superseded", async () => {
    const executeTool = vi.fn().mockRejectedValueOnce(
      new ToolGatewayHttpError(
        409,
        "This automatic review was requested for d8d7f83, and the pull request is already merged or closed, so no review is needed.",
        "github_review_superseded",
        { reasonCode: "github_review_superseded", retryable: false, pullRequestClosed: true },
      ),
    );
    const { authority, toolName, cleanup } = await buildAuthority(executeTool);
    try {
      await expect(
        authority.execute({ tool: toolName, callId: "call-1", arguments: { section: "metadata" } }),
      ).rejects.toMatchObject({
        status: 409,
        reasonCode: "github_review_superseded",
        message:
          "github_review_superseded: This automatic review was requested for d8d7f83, and the pull request is already merged or closed, so no review is needed.",
      });
    } finally {
      cleanup();
    }
  });

  it("prefixes 4xx approval_required and connection_revoked without double-prefixing already-coded messages", async () => {
    const executeTool = vi
      .fn()
      .mockRejectedValueOnce(new ToolGatewayHttpError(403, "Approval required", "approval_required"))
      .mockRejectedValueOnce(new ToolGatewayHttpError(409, "github_review_superseded: already merged", "github_review_superseded"));
    const { authority, toolName, cleanup } = await buildAuthority(executeTool);
    try {
      await expect(
        authority.execute({ tool: toolName, callId: "call-2", arguments: {} }),
      ).rejects.toMatchObject({
        status: 403,
        reasonCode: "approval_required",
        message: "approval_required: Approval required",
      });
      await expect(
        authority.execute({ tool: toolName, callId: "call-3", arguments: {} }),
      ).rejects.toMatchObject({
        status: 409,
        reasonCode: "github_review_superseded",
        message: "github_review_superseded: already merged",
      });
    } finally {
      cleanup();
    }
  });

  it("surfaces approval_required details.instructions in error.message so runner bridges and Code Mode preserve batch queueing guidance", async () => {
    const instructions =
      "A human approval card was posted on task ATE-1. Do not retry this call now. If you have additional independent actions ready to propose that also require approval, call them now in this same turn so all approval cards are queued together for the user to review in one batch (with zero agent turns in between).";
    const executeTool = vi.fn().mockRejectedValueOnce(
      new ToolGatewayHttpError(409, "Tool action requires approval", "approval_required", {
        invocationId: "inv-1",
        actionRequestId: "req-1",
        interactionId: "int-1",
        issueId,
        tool: toolNameForMock(),
        argumentsHash: "hash-1",
        instructions,
      }),
    );
    function toolNameForMock() {
      return "github-bot.5e7ee923-e557-4ca4-8c89-ecfe51406679:read_pull_request";
    }
    const { authority, toolName, cleanup } = await buildAuthority(executeTool);
    try {
      await expect(
        authority.execute({ tool: toolName, callId: "call-approval-guidance", arguments: {} }),
      ).rejects.toMatchObject({
        status: 409,
        reasonCode: "approval_required",
        message: `approval_required: Tool action requires approval. ${instructions}`,
      });
    } finally {
      cleanup();
    }
  });

  it("normalizes single-token 4xx reasonCode for ACPX and preserves the original error stack", async () => {
    const singleToken = new ToolGatewayHttpError(403, "Forbidden by policy", "forbidden");
    const originalStack = singleToken.stack;
    const executeTool = vi.fn().mockRejectedValueOnce(singleToken);
    const { authority, toolName, cleanup } = await buildAuthority(executeTool);
    try {
      const caught = await authority
        .execute({ tool: toolName, callId: "call-single", arguments: {} })
        .catch((err) => err);
      expect(caught).toBeInstanceOf(ToolGatewayHttpError);
      expect(caught).toMatchObject({
        status: 403,
        reasonCode: "forbidden",
        message: "gateway_forbidden: Forbidden by policy",
      });
      expect((caught as Error).stack).toBe(originalStack);
    } finally {
      cleanup();
    }
  });

  it("does not prefix 5xx ToolGatewayHttpError responses and preserves tool_error formatting", async () => {
    const serverError = new ToolGatewayHttpError(502, "Internal upstream failure", "upstream_failure");
    const toolError = new ToolGatewayHttpError(502, "Bad arg", "tool_error", {
      toolCode: "unknown_argument",
      paperclipRefusal: "Unknown argument bogus",
    });
    const executeTool = vi
      .fn()
      .mockRejectedValueOnce(serverError)
      .mockRejectedValueOnce(toolError);
    const { authority, toolName, cleanup } = await buildAuthority(executeTool);
    try {
      await expect(
        authority.execute({ tool: toolName, callId: "call-4", arguments: {} }),
      ).rejects.toBe(serverError);
      await expect(
        authority.execute({ tool: toolName, callId: "call-5", arguments: {} }),
      ).rejects.toMatchObject({
        status: 422,
        reasonCode: "tool_error",
        message: "unknown_argument: Unknown argument bogus",
      });
    } finally {
      cleanup();
    }
  });

  it("prefixes 4xx connector tool refusals with their stable code for ACPX", async () => {
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId,
      runId,
      connectorAssignments: [
        {
          key: "slack",
          label: "Slack",
          skillKey: "paperclipai/paperclip/slack",
          resources: [],
          tools: [
            {
              name: "slack_post_message",
              description: "Post a Slack message",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      ],
    });
    const spy = vi
      .spyOn(connectorRuntime, "executeConnectorTool")
      .mockRejectedValueOnce(
        new ToolGatewayHttpError(
          403,
          "Slack writes require standard work mode",
          "slack_write_requires_standard_mode",
          { code: "slack_write_requires_standard_mode" },
        ),
      )
      .mockRejectedValueOnce(
        forbidden("Responses are disabled in this channel. Enable it in connection Settings first.", {
          code: "slack_channel_responses_disabled",
        }),
      );
    try {
      await expect(
        authority.execute({
          tool: "slack_post_message",
          callId: "call-slack-mode",
          arguments: { channel: "C1", text: "hi", idempotencyKey: "k1" },
        }),
      ).rejects.toMatchObject({
        status: 403,
        reasonCode: "slack_write_requires_standard_mode",
        message: "slack_write_requires_standard_mode: Slack writes require standard work mode",
      });
      await expect(
        authority.execute({
          tool: "slack_post_message",
          callId: "call-slack-disabled",
          arguments: { channel: "C1", text: "hi", idempotencyKey: "k2" },
        }),
      ).rejects.toMatchObject({
        status: 403,
        reasonCode: "slack_channel_responses_disabled",
        message:
          "slack_channel_responses_disabled: Responses are disabled in this channel. Enable it in connection Settings first.",
      });
    } finally {
      spy.mockRestore();
    }
  });
});
