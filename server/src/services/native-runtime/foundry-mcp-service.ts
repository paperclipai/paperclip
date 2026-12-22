import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { logActivity } from "../activity-log.js";
import { issueService } from "../issues.js";
import { recordsService } from "../records.js";
import type { RecordServiceActor } from "../records/common.js";

export interface FoundryRunMcpGrant {
  tokenHash: string;
  runId: string;
  companyId: string;
  agentId: string;
  issueId: string;
  expiresAtMs: number;
}

export interface MintedFoundryRunMcpToken {
  token: string;
  urlPath: string;
  expiresAtMs: number;
}

const DEFAULT_FOUNDRY_MCP_TOKEN_TTL_MS = 60 * 60 * 1000;
const ACTIVE_GRANTS = new Map<string, FoundryRunMcpGrant>();

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Opportunistic expiry sweep — zero background timers or idle polling. */
function sweepExpiredGrants(nowMs: number): void {
  for (const [hash, grant] of ACTIVE_GRANTS.entries()) {
    if (grant.expiresAtMs <= nowMs) {
      ACTIVE_GRANTS.delete(hash);
    }
  }
}

export function mintFoundryRunMcpToken(input: {
  runId: string;
  companyId: string;
  agentId: string;
  issueId: string;
  ttlMs?: number;
  nowMs?: number;
}): MintedFoundryRunMcpToken {
  const now = input.nowMs ?? Date.now();
  sweepExpiredGrants(now);
  const token = randomBytes(32).toString("base64url");
  const tokenHash = sha256Hex(token);
  const expiresAtMs = now + (input.ttlMs ?? DEFAULT_FOUNDRY_MCP_TOKEN_TTL_MS);
  ACTIVE_GRANTS.set(tokenHash, {
    tokenHash,
    runId: input.runId,
    companyId: input.companyId,
    agentId: input.agentId,
    issueId: input.issueId,
    expiresAtMs,
  });
  return {
    token,
    urlPath: `/api/mcp/foundry-runs/${token}`,
    expiresAtMs,
  };
}

export function revokeFoundryRunMcpTokensForRun(runId: string): number {
  let removed = 0;
  for (const [hash, grant] of ACTIVE_GRANTS.entries()) {
    if (grant.runId === runId) {
      ACTIVE_GRANTS.delete(hash);
      removed += 1;
    }
  }
  return removed;
}

export function clearAllFoundryRunMcpTokensForTest(): void {
  ACTIVE_GRANTS.clear();
}

export function authenticateFoundryRunMcpToken(
  pathToken: string | undefined,
  authorizationHeader: string | undefined,
  nowMs = Date.now(),
): FoundryRunMcpGrant | null {
  sweepExpiredGrants(nowMs);
  if (!pathToken || !authorizationHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match) return null;
  const bearerToken = match[1]!.trim();
  const pathBuf = Buffer.from(pathToken, "utf8");
  const bearerBuf = Buffer.from(bearerToken, "utf8");
  if (pathBuf.length === 0 || pathBuf.length !== bearerBuf.length) return null;
  if (!timingSafeEqual(pathBuf, bearerBuf)) return null;

  const grant = ACTIVE_GRANTS.get(sha256Hex(bearerToken));
  if (!grant || grant.expiresAtMs <= nowMs) {
    if (grant) ACTIVE_GRANTS.delete(grant.tokenHash);
    return null;
  }
  return grant;
}

export const FOUNDRY_MCP_TOOL_DEFINITIONS = [
  {
    name: "paperclip_get_task",
    description:
      "Read details and recent comments of the current Paperclip task or another task in the same company.",
    inputSchema: {
      type: "object",
      properties: {
        issueId: {
          type: "string",
          description: "Optional issue UUID or identifier. Defaults to the current task.",
        },
        includeComments: {
          type: "boolean",
          description: "Include up to 20 recent comments (default true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paperclip_comment_on_task",
    description: "Post a progress update or findings comment on a Paperclip task in this company.",
    inputSchema: {
      type: "object",
      required: ["body"],
      properties: {
        issueId: {
          type: "string",
          description: "Optional issue UUID or identifier. Defaults to the current task.",
        },
        body: {
          type: "string",
          description: "Markdown comment body.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paperclip_create_subtask",
    description: "Create a child task under the current Paperclip task.",
    inputSchema: {
      type: "object",
      required: ["title"],
      properties: {
        title: { type: "string", description: "Short imperative task title." },
        description: { type: "string", description: "Optional task details in Markdown." },
        priority: {
          type: "string",
          enum: ["low", "medium", "high", "urgent"],
          description: "Task priority (default medium).",
        },
        assigneeAgentId: {
          type: "string",
          description: "Optional agent UUID within this company to assign the subtask to.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paperclip_update_task_status",
    description: "Update the status of the current Paperclip task (done, in_review, blocked, or in_progress).",
    inputSchema: {
      type: "object",
      required: ["status"],
      properties: {
        issueId: {
          type: "string",
          description: "Optional issue UUID or identifier. Defaults to the current task.",
        },
        status: {
          type: "string",
          enum: ["done", "in_review", "blocked", "in_progress"],
          description: "New task status.",
        },
        comment: {
          type: "string",
          description: "Optional note explaining the status change.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paperclip_list_record_databases",
    description: "List Paperclip Record Databases accessible to this agent in the company.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "Optional folder path prefix filter." },
        search: { type: "string", description: "Optional search string." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paperclip_query_records",
    description: "Query rows in a company Paperclip Record Database.",
    inputSchema: {
      type: "object",
      required: ["database"],
      properties: {
        database: { type: "string", description: "Database path or UUID." },
        search: { type: "string", description: "Optional free-text search." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max rows to return." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paperclip_upsert_record",
    description: "Create or update a record in a company Paperclip Record Database.",
    inputSchema: {
      type: "object",
      required: ["database", "recordKey", "title"],
      properties: {
        database: { type: "string", description: "Database path or UUID." },
        recordKey: { type: "string", description: "Stable idempotent key for the record." },
        title: { type: "string", description: "Record title." },
        properties: {
          type: "object",
          description: "Structured column key-value properties.",
          additionalProperties: true,
        },
        documentBody: {
          type: "string",
          description: "Optional Markdown body for the record.",
        },
      },
      additionalProperties: false,
    },
  },
] as const;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function buildRecordActor(grant: FoundryRunMcpGrant): RecordServiceActor {
  return {
    actorType: "agent",
    actorId: grant.agentId,
    userId: null,
    agentId: grant.agentId,
    runId: grant.runId,
    sourceIssueId: grant.issueId,
  };
}

async function resolveCompanyIssueOrThrow(
  db: Db,
  grant: FoundryRunMcpGrant,
  requestedIssueRef: unknown,
) {
  const issuesSvc = issueService(db);
  const targetRef =
    typeof requestedIssueRef === "string" && requestedIssueRef.trim().length > 0
      ? requestedIssueRef.trim()
      : grant.issueId;
  const issue = await issuesSvc.getById(targetRef);
  if (!issue || issue.companyId !== grant.companyId) {
    throw new Error("Task not found within this company scope");
  }
  return issue;
}

export async function callFoundryMcpTool(
  db: Db,
  grant: FoundryRunMcpGrant,
  name: string,
  rawArgs: unknown,
): Promise<unknown> {
  const args = asRecord(rawArgs);
  const issuesSvc = issueService(db);
  const recordsSvc = recordsService(db);

  switch (name) {
    case "paperclip_get_task": {
      const issue = await resolveCompanyIssueOrThrow(db, grant, args.issueId);
      const includeComments = args.includeComments !== false;
      const comments = includeComments
        ? await issuesSvc.listComments(issue.id, {
            companyId: grant.companyId,
            order: "desc",
            limit: 20,
          })
        : [];
      return {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        description: issue.description,
        status: issue.status,
        priority: issue.priority,
        parentId: issue.parentId,
        assigneeAgentId: issue.assigneeAgentId,
        comments: comments.map((c) => ({
          id: c.id,
          body: c.body,
          authorAgentId: c.authorAgentId,
          authorUserId: c.authorUserId,
          createdAt: c.createdAt,
        })),
      };
    }

    case "paperclip_comment_on_task": {
      const body = typeof args.body === "string" ? args.body.trim() : "";
      if (!body) throw new Error("body is required");
      const issue = await resolveCompanyIssueOrThrow(db, grant, args.issueId);
      const comment = await issuesSvc.addComment(
        issue.id,
        body,
        { agentId: grant.agentId, runId: grant.runId },
      );
      await logActivity(db, {
        companyId: grant.companyId,
        actorType: "agent",
        actorId: grant.agentId,
        agentId: grant.agentId,
        runId: grant.runId,
        action: "issue.comment_added",
        entityType: "issue",
        entityId: issue.id,
        details: { commentId: comment.id, source: "azure_foundry_mcp" },
      });
      return { commentId: comment.id, issueId: issue.id };
    }

    case "paperclip_create_subtask": {
      const title = typeof args.title === "string" ? args.title.trim() : "";
      if (!title) throw new Error("title is required");
      const parent = await resolveCompanyIssueOrThrow(db, grant, grant.issueId);
      const priority =
        args.priority === "low" ||
        args.priority === "medium" ||
        args.priority === "high" ||
        args.priority === "urgent"
          ? args.priority
          : "medium";
      const created = await issuesSvc.create(grant.companyId, {
        title,
        description: typeof args.description === "string" ? args.description : null,
        priority,
        status: "todo",
        parentId: parent.id,
        projectId: parent.projectId ?? null,
        createdByAgentId: grant.agentId,
        actorRunId: grant.runId,
        ...(typeof args.assigneeAgentId === "string" && args.assigneeAgentId.trim()
          ? { assigneeAgentId: args.assigneeAgentId.trim() }
          : {}),
      });
      await logActivity(db, {
        companyId: grant.companyId,
        actorType: "agent",
        actorId: grant.agentId,
        agentId: grant.agentId,
        runId: grant.runId,
        action: "issue.created",
        entityType: "issue",
        entityId: created.id,
        details: { parentId: parent.id, title: created.title, source: "azure_foundry_mcp" },
      });
      return {
        id: created.id,
        identifier: created.identifier,
        title: created.title,
        status: created.status,
        parentId: created.parentId,
      };
    }

    case "paperclip_update_task_status": {
      const status = args.status;
      if (
        status !== "done" &&
        status !== "in_review" &&
        status !== "blocked" &&
        status !== "in_progress"
      ) {
        throw new Error("status must be done, in_review, blocked, or in_progress");
      }
      const issue = await resolveCompanyIssueOrThrow(db, grant, args.issueId);
      const updated = await issuesSvc.update(issue.id, {
        status,
        actorAgentId: grant.agentId,
        actorRunId: grant.runId,
        companyGuard: grant.companyId,
      });
      if (typeof args.comment === "string" && args.comment.trim()) {
        await issuesSvc.addComment(issue.id, args.comment.trim(), {
          agentId: grant.agentId,
          runId: grant.runId,
        });
      }
      await logActivity(db, {
        companyId: grant.companyId,
        actorType: "agent",
        actorId: grant.agentId,
        agentId: grant.agentId,
        runId: grant.runId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issue.id,
        details: { status, source: "azure_foundry_mcp" },
      });
      return {
        id: updated?.id ?? issue.id,
        identifier: updated?.identifier ?? issue.identifier,
        status: updated?.status ?? status,
      };
    }

    case "paperclip_list_record_databases": {
      const actor = buildRecordActor(grant);
      return recordsSvc.listDatabases(
        grant.companyId,
        {
          ...(typeof args.prefix === "string" && args.prefix.trim() ? { prefix: args.prefix.trim() } : {}),
          ...(typeof args.search === "string" && args.search.trim() ? { search: args.search.trim() } : {}),
          includeArchived: false,
        },
        actor,
      );
    }

    case "paperclip_query_records": {
      const database = typeof args.database === "string" ? args.database.trim() : "";
      if (!database) throw new Error("database is required");
      const actor = buildRecordActor(grant);
      const limit =
        typeof args.limit === "number" && Number.isInteger(args.limit)
          ? Math.max(1, Math.min(100, args.limit))
          : 50;
      return recordsSvc.queryRecords(
        grant.companyId,
        database,
        {
          ...(typeof args.search === "string" && args.search.trim() ? { search: args.search.trim() } : {}),
          limit,
          includeArchived: false,
          includeBody: false,
          filters: [],
          sorts: [],
        },
        actor,
      );
    }

    case "paperclip_upsert_record": {
      const database = typeof args.database === "string" ? args.database.trim() : "";
      const recordKey = typeof args.recordKey === "string" ? args.recordKey.trim() : "";
      const title = typeof args.title === "string" ? args.title.trim() : "";
      if (!database || !recordKey || !title) {
        throw new Error("database, recordKey, and title are required");
      }
      const actor = buildRecordActor(grant);
      const result = await recordsSvc.upsertRecord(
        grant.companyId,
        database,
        {
          recordKey,
          title,
          properties: asRecord(args.properties),
          ...(typeof args.documentBody === "string" ? { documentBody: args.documentBody } : {}),
          issueIds: [grant.issueId],
        },
        actor,
      );
      await logActivity(db, {
        companyId: grant.companyId,
        actorType: "agent",
        actorId: grant.agentId,
        agentId: grant.agentId,
        runId: grant.runId,
        action: "record.upserted",
        entityType: "record",
        entityId: result.record.id,
        details: { database, recordKey, source: "azure_foundry_mcp" },
      });
      return result;
    }

    default:
      throw new Error(`Unknown Paperclip Foundry MCP tool: ${name}`);
  }
}

export interface FoundryMcpHttpResponse {
  status: number;
  body?: unknown;
}

export async function executeFoundryMcpJsonRpc(
  db: Db,
  grant: FoundryRunMcpGrant,
  rawBody: unknown,
): Promise<FoundryMcpHttpResponse> {
  const payload = asRecord(rawBody);
  const id = payload.id ?? null;
  const method = typeof payload.method === "string" ? payload.method : "";
  const params = asRecord(payload.params);

  if (method === "initialize") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "paperclip-foundry-mcp", version: "1.0.0" },
        },
      },
    };
  }

  if (method === "notifications/initialized") {
    return { status: 202 };
  }

  if (method === "tools/list") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: { tools: FOUNDRY_MCP_TOOL_DEFINITIONS },
      },
    };
  }

  if (method !== "tools/call") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not found" },
      },
    };
  }

  const toolName = typeof params.name === "string" ? params.name : "";
  if (!FOUNDRY_MCP_TOOL_DEFINITIONS.some((tool) => tool.name === toolName)) {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: `Tool "${toolName}" is not authorized for this run.` }],
        },
      },
    };
  }

  try {
    const output = await callFoundryMcpTool(db, grant, toolName, params.arguments);
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(output) }],
          structuredContent: output,
        },
      },
    };
  } catch (error) {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : "Foundry MCP tool call failed",
            },
          ],
        },
      },
    };
  }
}
