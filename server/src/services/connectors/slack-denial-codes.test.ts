import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { forbidden, HttpError, unprocessable } from "../../errors.js";
import { ToolGatewayHttpError } from "../tool-gateway.js";
import { formatAssignedToolGatewayError } from "../native-runtime/assigned-mcp-tools.js";
import {
  authorizeSlackChannel,
  authorizeSlackWrite,
  recordSlackReadBoundary,
} from "./slack-access.js";
import {
  registerSlackTaskAuthority,
  type SlackTaskAuthority,
  type SlackTaskBinding,
} from "./slack-authority.js";
import { slackClient } from "./slack-client.js";
import { slackDelivery } from "./slack-delivery.js";
import { authorizeSlackDocument } from "./slack-document.js";
import { executeSlackWrite } from "./slack-writes.js";
import { executeSlackTool } from "./slack.js";

const baseAuthority = {
  endpoint: {
    id: "endpoint-1",
    companyId: "company-1",
    connectionId: "connection-1",
    providerAccountId: "T1",
    botExternalId: "UBOT",
    allowDirectMessages: true,
  },
  conversation: {
    id: "conversation-1",
    issueId: "issue-1",
    externalConversationId: "slack:C1",
    isDirectMessage: false,
  },
  issueId: "issue-1",
  slackUserId: "U1",
  principalId: "principal-1",
  userId: "user-1",
  deliveryId: null,
  identityContextId: null,
  revision: "rev-1",
  workMode: "standard",
  botToken: "xoxb-test",
} as unknown as SlackTaskAuthority;

const baseBinding: SlackTaskBinding = {
  companyId: "company-1",
  agentId: "agent-1",
  runId: "run-1",
  issueId: "issue-1",
  endpointId: "endpoint-1",
};

function makeFakeDb(rows: unknown[] = []): Db {
  return {
    select: () => ({
      from: () => ({
        where: async () => rows,
      }),
    }),
  } as unknown as Db;
}

function apiFor(
  channel: Record<string, unknown>,
  extraUser: Record<string, unknown> = {},
  members: string[] = ["U1"],
) {
  return vi.fn(
    async (
      method: string,
      _args?: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      if (method === "users.info") {
        return { user: { id: "U1", team_id: "T1", ...extraUser } };
      }
      if (method === "conversations.info") {
        return { channel: { id: "C1", is_member: true, ...channel } };
      }
      if (method === "conversations.members") {
        return { members, response_metadata: {} };
      }
      return {};
    },
  );
}

function asGatewayError(error: unknown): ToolGatewayHttpError {
  expect(error).toBeInstanceOf(HttpError);
  const httpError = error as HttpError;
  const details =
    httpError.details && typeof httpError.details === "object"
      ? (httpError.details as Record<string, unknown>)
      : {};
  const code =
    typeof details.code === "string" && details.code.trim().length > 0
      ? details.code.trim()
      : "slack_operation_rejected";
  return formatAssignedToolGatewayError(
    new ToolGatewayHttpError(httpError.status, httpError.message, code, details),
  ) as ToolGatewayHttpError;
}

describe("Slack denial reason codes", () => {
  it("surfaces distinct stable codes for work mode, missing channel, disabled responses, and external-channel membership", async () => {
    const db = makeFakeDb();
    const unregister = registerSlackTaskAuthority(db, async () => ({
      ...baseAuthority,
      workMode: "planning",
    }));
    try {
      const workModeError = await executeSlackWrite(
        db,
        baseBinding,
        "slack_post_message",
        { channel: "C1", text: "hello", idempotencyKey: "k-work-mode" },
        "inv-1",
      ).catch((error) => error);
      expect(workModeError).toMatchObject({
        status: 403,
        details: { code: "slack_write_requires_standard_mode" },
      });
      const formattedWorkMode = asGatewayError(workModeError);
      expect(formattedWorkMode.reasonCode).toBe("slack_write_requires_standard_mode");
      expect(formattedWorkMode.message).toMatch(/^slack_write_requires_standard_mode: /);
    } finally {
      unregister();
    }

    const notFoundApi = apiFor({});
    notFoundApi.mockRejectedValueOnce(
      unprocessable("Slack could not perform this operation: channel_not_found", {
        code: "slack_channel_not_found",
      }),
    );
    const otherWorkspaceError = await authorizeSlackWrite(
      db,
      baseAuthority,
      notFoundApi,
      "CEXTERNAL",
    ).catch((error) => error);
    expect(otherWorkspaceError).toMatchObject({
      status: 403,
      details: { code: "slack_channel_not_found" },
    });
    expect(asGatewayError(otherWorkspaceError).message).toMatch(/^slack_channel_not_found: /);

    const extSharedMemberError = await authorizeSlackWrite(
      db,
      baseAuthority,
      apiFor({ is_ext_shared: true }, {}, ["UOTHER"]),
      "C1",
    ).catch((error) => error);
    expect(extSharedMemberError).toMatchObject({
      status: 403,
      details: { code: "slack_user_not_in_channel" },
    });
    expect(asGatewayError(extSharedMemberError).message).toMatch(/^slack_user_not_in_channel: /);

    const responsesDisabledError = await authorizeSlackWrite(
      makeFakeDb([]),
      baseAuthority,
      apiFor({}),
      "C1",
    ).catch((error) => error);
    expect(responsesDisabledError).toMatchObject({
      status: 403,
      details: { code: "slack_channel_responses_disabled" },
    });
    expect(asGatewayError(responsesDisabledError).message).toMatch(
      /^slack_channel_responses_disabled: /,
    );
  });

  it("assigns distinct stable codes across channel, write, document, delivery, and client denials", async () => {
    const db = makeFakeDb();

    await expect(
      authorizeSlackChannel(baseAuthority, apiFor({ is_member: false }), "C1"),
    ).rejects.toMatchObject({ status: 403, details: { code: "slack_bot_not_in_channel" } });

    await expect(
      authorizeSlackChannel(baseAuthority, apiFor({}, { deleted: true }), "C1"),
    ).rejects.toMatchObject({ status: 403, details: { code: "slack_user_not_active_member" } });

    await expect(
      authorizeSlackChannel(baseAuthority, apiFor({ is_im: true, user: "UOTHER" }), "C1"),
    ).rejects.toMatchObject({ status: 403, details: { code: "slack_dm_not_accessible" } });

    await expect(
      authorizeSlackWrite(db, baseAuthority, apiFor({ is_archived: true }), "C1"),
    ).rejects.toMatchObject({ status: 403, details: { code: "slack_channel_archived" } });

    await expect(
      authorizeSlackWrite(
        db,
        {
          ...baseAuthority,
          endpoint: { ...baseAuthority.endpoint, allowDirectMessages: false },
        },
        apiFor({ is_im: true, user: "U1" }),
        "C1",
      ),
    ).rejects.toMatchObject({ status: 403, details: { code: "slack_dm_disabled" } });

    const privateBoundaryDb = {
      select: () => ({
        from: () => ({
          where: async () => [
            {
              payload: { channelId: "GPRIVATE", requesterId: "U1", allowedDmChannel: null },
            },
          ],
        }),
      }),
    } as unknown as Db;
    await expect(
      authorizeSlackWrite(privateBoundaryDb, baseAuthority, apiFor({}), "C1"),
    ).rejects.toMatchObject({ status: 403, details: { code: "slack_private_research_boundary" } });

    await expect(
      recordSlackReadBoundary(db, baseAuthority, { id: "G2", is_private: true }),
    ).rejects.toMatchObject({
      status: 403,
      details: { code: "slack_cross_channel_private_read_denied" },
    });

    await expect(
      authorizeSlackDocument(db, baseAuthority, apiFor({}), { channel: "C1", file: "F1" }, false),
    ).rejects.toMatchObject({ status: 403, details: { code: "slack_document_message_required" } });

    await expect(
      slackDelivery(db, baseBinding, baseAuthority, apiFor({}), "action-missing"),
    ).rejects.toMatchObject({ status: 403, details: { code: "slack_delivery_not_found" } });

    await expect(
      slackClient("xoxb-test", vi.fn())("admin.users.remove"),
    ).rejects.toMatchObject({ status: 403, details: { code: "slack_unsupported_method" } });

    await expect(
      executeSlackTool(db, baseBinding, "slack_nonexistent_tool", {}),
    ).rejects.toMatchObject({ status: 403, details: { code: "slack_unknown_tool" } });

    const unregisterStandard = registerSlackTaskAuthority(db, async () => baseAuthority);
    try {
      await expect(
        executeSlackWrite(
          db,
          baseBinding,
          "slack_post_message",
          { channel: "C1", text: "hi", idempotencyKey: "k-no-inv" },
          undefined,
        ),
      ).rejects.toMatchObject({
        status: 403,
        details: { code: "slack_governed_invocation_required" },
      });

      const unapprovedDb = makeFakeDb([
        { id: "inv-1", status: "executing", approvalState: "pending" },
      ]);
      const unregisterUnapproved = registerSlackTaskAuthority(
        unapprovedDb,
        async () => baseAuthority,
      );
      try {
        await expect(
          executeSlackWrite(
            unapprovedDb,
            baseBinding,
            "slack_create_channel",
            { name: "new-chan", idempotencyKey: "k-unapproved" },
            "inv-1",
          ),
        ).rejects.toMatchObject({
          status: 403,
          details: { code: "slack_write_approval_required" },
        });
      } finally {
        unregisterUnapproved();
      }
    } finally {
      unregisterStandard();
    }

    const unregisteredDb = makeFakeDb();
    await expect(
      executeSlackWrite(
        unregisteredDb,
        baseBinding,
        "slack_post_message",
        { channel: "C1", text: "hi", idempotencyKey: "k-unreg" },
        "inv-1",
      ),
    ).rejects.toMatchObject({
      status: 403,
      details: { code: "slack_task_authority_unavailable" },
    });

    const plainForbidden = forbidden("Generic refusal");
    expect(asGatewayError(plainForbidden).reasonCode).toBe("slack_operation_rejected");
  });
});
