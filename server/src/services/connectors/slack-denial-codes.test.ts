import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  chatActions,
  chatEndpointResources,
  chatEndpoints,
  issueAttachments,
  toolInvocations,
  type Db,
} from "@paperclipai/db";
import { forbidden, HttpError, unprocessable } from "../../errors.js";
import * as storageModule from "../../storage/index.js";
import { ToolGatewayHttpError } from "../tool-gateway.js";
import { formatAssignedToolGatewayError } from "../native-runtime/assigned-mcp-tools.js";
import { executeConnectorTool } from "../connector-runtime.js";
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
import { executeSlackTool, slackAssignedResource } from "./slack.js";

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

  it("keeps uncertain write codes in uncertain status in both chatActions and thrown details.state", async () => {
    const attachmentBytes = Buffer.from("hello");
    const attachmentSha = createHash("sha256").update(attachmentBytes).digest("hex");

    function makeWriteDb(options: { approved?: boolean } = {}) {
      const updates: Array<Record<string, unknown>> = [];
      let actionRow: Record<string, unknown> | null = null;
      const makeSelect = () => ({
        from: (table: unknown) => {
          const rowsForTable = () => {
            if (table === toolInvocations) {
              return [
                {
                  id: "inv-1",
                  status: "executing",
                  approvalState: options.approved ? "approved" : "not_required",
                },
              ];
            }
            if (table === chatEndpointResources) {
              return [{ id: "res-1", providerResourceId: "C1", enabled: true, availability: "available" }];
            }
            if (table === chatEndpoints) {
              return [{ id: "endpoint-1" }];
            }
            if (table === chatActions) {
              return [];
            }
            if (table === issueAttachments) {
              return [
                {
                  asset: {
                    id: "asset-1",
                    byteSize: attachmentBytes.length,
                    objectKey: "obj-1",
                    sha256: attachmentSha,
                    originalFilename: "note.txt",
                  },
                },
              ];
            }
            return [];
          };
          const query = {
            innerJoin: () => query,
            where: () => {
              const rows = rowsForTable();
              const result = Promise.resolve(rows) as Promise<unknown[]> & {
                for: () => Promise<unknown[]>;
                limit: () => Promise<unknown[]>;
              };
              result.for = () => Promise.resolve(rows);
              result.limit = () => Promise.resolve(rows);
              return result;
            },
          };
          return query;
        },
      });
      const tx = {
        execute: async () => [],
        select: makeSelect,
        insert: () => ({
          values: (values: Record<string, unknown>) => {
            actionRow = { id: "action-1", ...values };
            return {
              onConflictDoNothing: () => ({
                returning: async () => [actionRow],
              }),
            };
          },
        }),
        update: () => ({
          set: (values: Record<string, unknown>) => {
            updates.push(values);
            if (actionRow) actionRow = { ...actionRow, ...values };
            return {
              where: () => {
                const returned = actionRow ? [actionRow] : [];
                const result = Promise.resolve(returned) as Promise<unknown[]> & {
                  returning: () => Promise<unknown[]>;
                };
                result.returning = () => Promise.resolve(returned);
                return result;
              },
            };
          },
        }),
      };
      const db = {
        select: makeSelect,
        transaction: async <T>(fn: (trx: typeof tx) => Promise<T>) => fn(tx),
      } as unknown as Db;
      return { db, updates };
    }

    function standardSlackResponse(method: string) {
      if (method === "conversations.info") {
        return Response.json({ ok: true, channel: { id: "C1", is_member: true } });
      }
      if (method === "users.info") {
        return Response.json({ ok: true, user: { id: "U1", team_id: "T1" } });
      }
      return null;
    }

    const postCases: Array<{
      code: string;
      postResponse: () => Response;
    }> = [
      {
        code: "slack_empty_response",
        postResponse: () => new Response(null, { status: 200 }),
      },
      {
        code: "slack_response_too_large",
        postResponse: () => new Response("x".repeat(4 * 1024 * 1024 + 16), { status: 200 }),
      },
      {
        code: "slack_invalid_response",
        postResponse: () => new Response("not-json", { status: 200 }),
      },
    ];

    for (const testCase of postCases) {
      const { db, updates } = makeWriteDb();
      const unregister = registerSlackTaskAuthority(db, async () => baseAuthority);
      try {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
          const method = String(input).split("/").at(-1) ?? "";
          if (method === "chat.postMessage") return testCase.postResponse();
          return standardSlackResponse(method) ?? Response.json({ ok: true });
        }) as unknown as typeof fetch;
        const caught = await executeSlackWrite(
          db,
          baseBinding,
          "slack_post_message",
          { channel: "C1", text: "hi", idempotencyKey: `key-${testCase.code}` },
          "inv-1",
          fetchMock,
        ).catch((error) => error);
        expect(caught).toMatchObject({
          status: 422,
          details: { code: testCase.code, state: "uncertain", actionId: "action-1" },
        });
        expect(updates.at(-1)).toMatchObject({ status: "uncertain" });
      } finally {
        unregister();
      }
    }

    const storageSpy = vi.spyOn(storageModule, "getStorageService").mockReturnValue({
      getObject: async () => ({
        stream: Readable.from([attachmentBytes]),
      }),
    } as unknown as ReturnType<typeof storageModule.getStorageService>);
    try {
      const { db, updates } = makeWriteDb();
      const unregister = registerSlackTaskAuthority(db, async () => baseAuthority);
      try {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.startsWith("https://files.slack.com/")) {
            return new Response("upstream error", { status: 503 });
          }
          const method = url.split("/").at(-1) ?? "";
          if (method === "files.getUploadURLExternal") {
            return Response.json({
              ok: true,
              file_id: "F1",
              upload_url: "https://files.slack.com/upload/v1/test",
            });
          }
          return standardSlackResponse(method) ?? Response.json({ ok: true });
        }) as unknown as typeof fetch;
        const caught = await executeSlackWrite(
          db,
          baseBinding,
          "slack_upload_file",
          { channel: "C1", attachmentId: "att-1", idempotencyKey: "key-upload-incomplete" },
          "inv-1",
          fetchMock,
        ).catch((error) => error);
        expect(caught).toMatchObject({
          status: 422,
          details: { code: "slack_upload_incomplete", state: "uncertain", actionId: "action-1" },
        });
        expect(updates.at(-1)).toMatchObject({ status: "uncertain" });
      } finally {
        unregister();
      }
    } finally {
      storageSpy.mockRestore();
    }

    {
      const { db, updates } = makeWriteDb({ approved: true });
      const unregister = registerSlackTaskAuthority(db, async () => baseAuthority);
      try {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
          const method = String(input).split("/").at(-1) ?? "";
          if (method === "conversations.create") {
            return Response.json({ ok: true, channel: {} });
          }
          return standardSlackResponse(method) ?? Response.json({ ok: true });
        }) as unknown as typeof fetch;
        const caught = await executeSlackWrite(
          db,
          baseBinding,
          "slack_create_channel",
          { name: "new-chan", idempotencyKey: "key-channel-create" },
          "inv-1",
          fetchMock,
        ).catch((error) => error);
        expect(caught).toMatchObject({
          status: 409,
          details: { code: "slack_channel_create_uncertain", state: "uncertain", actionId: "action-1" },
        });
        expect(updates.at(-1)).toMatchObject({ status: "uncertain" });
      } finally {
        unregister();
      }
    }

    {
      const { db, updates } = makeWriteDb();
      const unregister = registerSlackTaskAuthority(db, async () => ({
        ...baseAuthority,
        endpoint: { ...baseAuthority.endpoint, allowDirectMessages: false },
      }));
      try {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
          const method = String(input).split("/").at(-1) ?? "";
          return standardSlackResponse(method) ?? Response.json({ ok: true });
        }) as unknown as typeof fetch;
        const caught = await executeSlackWrite(
          db,
          baseBinding,
          "slack_open_dm",
          { idempotencyKey: "key-dm-disabled" },
          "inv-1",
          fetchMock,
        ).catch((error) => error);
        expect(caught).toMatchObject({
          status: 403,
          details: { code: "slack_dm_disabled", state: "failed", actionId: "action-1" },
        });
        expect(updates.at(-1)).toMatchObject({ status: "failed" });
      } finally {
        unregister();
      }
    }
  });

  it("keeps Slack discovery empty on authority denial while preserving the authority code during executeConnectorTool", async () => {
    const endpointId = "00000000-0000-4000-8000-000000000301";
    const connectionId = "00000000-0000-4000-8000-000000000302";
    const binding: SlackTaskBinding = { ...baseBinding, endpointId };

    function makeConnectorDb(enabledProfile: boolean) {
      let selectCall = 0;
      const makeQuery = (rows: unknown[]) => {
        const query = Promise.resolve(rows) as Promise<unknown[]> & {
          from: () => typeof query;
          innerJoin: () => typeof query;
          where: () => typeof query;
          limit: () => Promise<unknown[]>;
        };
        query.from = () => query;
        query.innerJoin = () => query;
        query.where = () => query;
        query.limit = () => Promise.resolve(rows);
        return query;
      };
      return {
        select: () => {
          selectCall += 1;
          if (selectCall === 1) {
            return makeQuery([{ id: endpointId, connectionId }]);
          }
          if (selectCall === 2) {
            return makeQuery([]);
          }
          return makeQuery(
            enabledProfile
              ? [{ endpointId, profileId: "profile-1", enabled: true }]
              : [],
          );
        },
      } as unknown as Db;
    }

    const unlinkedDb = makeConnectorDb(true);
    const unregisterUnlinked = registerSlackTaskAuthority(unlinkedDb, async () => {
      throw forbidden(
        "Link your Slack account to this connection before using it from tasks or routines",
        { code: "slack_account_not_linked" },
      );
    });
    try {
      await expect(slackAssignedResource(unlinkedDb, binding)).resolves.toEqual([]);
      const execDb = makeConnectorDb(true);
      const unregisterExec = registerSlackTaskAuthority(execDb, async () => {
        throw forbidden(
          "Link your Slack account to this connection before using it from tasks or routines",
          { code: "slack_account_not_linked" },
        );
      });
      try {
        await expect(
          executeConnectorTool(execDb, binding, "slack_post_message", {
            channel: "C1",
            text: "hi",
            idempotencyKey: "k-unlinked",
          }),
        ).rejects.toMatchObject({
          status: 403,
          details: { code: "slack_account_not_linked" },
        });
      } finally {
        unregisterExec();
      }
    } finally {
      unregisterUnlinked();
    }

    const disabledProfileDb = makeConnectorDb(false);
    const unregisterDisabled = registerSlackTaskAuthority(
      disabledProfileDb,
      async () => baseAuthority,
    );
    try {
      await expect(
        executeConnectorTool(disabledProfileDb, binding, "slack_post_message", {
          channel: "C1",
          text: "hi",
          idempotencyKey: "k-no-profile",
        }),
      ).rejects.toMatchObject({
        status: 403,
        details: { code: "connector_not_authorized" },
      });
    } finally {
      unregisterDisabled();
    }
  });
});
