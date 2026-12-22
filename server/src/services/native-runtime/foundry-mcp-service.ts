import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import { and, eq } from "drizzle-orm";
import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import { conflict, forbidden } from "../../errors.js";
import { resolvePaperclipInstanceId } from "../../home-paths.js";
import { logActivity } from "../activity-log.js";
import {
  authorizationService,
  type AuthorizationActor,
} from "../authorization.js";
import { issueService } from "../issues.js";
import { recordsService } from "../records.js";
import {
  resolveRecordServiceActor,
  type RecordServiceActor,
} from "../records/common.js";

export interface FoundryRunMcpGrant {
  runId: string;
  companyId: string;
  agentId: string;
  issueId: string;
  responsibleUserId: string | null;
}

export interface MintedFoundryRunMcpToken {
  token: string;
  urlPath: string;
}

interface FoundryRunMcpTokenClaims {
  v: 1;
  runId: string;
  companyId: string;
  agentId: string;
  issueId: string;
  iat: number;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOUNDRY_MCP_SIGNING_DOMAIN = "paperclip.foundry-run-mcp.v1";
const MAX_LOCAL_REVOKED_RUNS = 4096;
const EPHEMERAL_TEST_SECRET = randomBytes(32).toString("hex");
const REVOKED_RUN_IDS = new Set<string>();

function resolveFoundryMcpMasterSecret(): string | null {
  const configured =
    process.env.PAPERCLIP_AGENT_JWT_SECRET?.trim() ||
    process.env.BETTER_AUTH_SECRET?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === "test" || process.env.VITEST) {
    return EPHEMERAL_TEST_SECRET;
  }
  return null;
}

function deriveFoundryRunSigningKey(
  masterSecret: string,
  companyId: string,
  instanceId: string,
): Buffer {
  return createHmac("sha256", masterSecret)
    .update(`${FOUNDRY_MCP_SIGNING_DOMAIN}:${instanceId}:${companyId}`)
    .digest();
}

function signClaimsPayload(
  signingKey: Buffer,
  payloadBase64Url: string,
): string {
  return createHmac("sha256", signingKey)
    .update(payloadBase64Url, "utf8")
    .digest("base64url");
}

function safeCompareStrings(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.length === 0 || leftBuf.length !== rightBuf.length) {
    return false;
  }
  return timingSafeEqual(leftBuf, rightBuf);
}

export function mintFoundryRunMcpToken(input: {
  runId: string;
  companyId: string;
  agentId: string;
  issueId: string;
  nowMs?: number;
}): MintedFoundryRunMcpToken {
  const masterSecret = resolveFoundryMcpMasterSecret();
  if (!masterSecret) {
    throw new Error(
      "Foundry run MCP requires PAPERCLIP_AGENT_JWT_SECRET or BETTER_AUTH_SECRET",
    );
  }
  REVOKED_RUN_IDS.delete(input.runId);
  const claims: FoundryRunMcpTokenClaims = {
    v: 1,
    runId: input.runId,
    companyId: input.companyId,
    agentId: input.agentId,
    issueId: input.issueId,
    iat: input.nowMs ?? Date.now(),
  };
  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url",
  );
  const signingKey = deriveFoundryRunSigningKey(
    masterSecret,
    input.companyId,
    resolvePaperclipInstanceId(),
  );
  const sigB64 = signClaimsPayload(signingKey, payloadB64);
  return {
    token: `${payloadB64}.${sigB64}`,
    urlPath: `/api/mcp/foundry-runs/${input.runId}`,
  };
}

export function revokeFoundryRunMcpTokensForRun(runId: string): number {
  if (REVOKED_RUN_IDS.has(runId)) return 0;
  if (REVOKED_RUN_IDS.size >= MAX_LOCAL_REVOKED_RUNS) {
    const oldest = REVOKED_RUN_IDS.values().next().value;
    if (oldest !== undefined) REVOKED_RUN_IDS.delete(oldest);
  }
  REVOKED_RUN_IDS.add(runId);
  return 1;
}

export function clearAllFoundryRunMcpTokensForTest(): void {
  REVOKED_RUN_IDS.clear();
}

export async function authenticateFoundryRunMcpToken(
  db: Db,
  pathRunId: string | undefined,
  authorizationHeader: string | undefined,
): Promise<FoundryRunMcpGrant | null> {
  if (!pathRunId || !UUID_RE.test(pathRunId) || !authorizationHeader) {
    return null;
  }
  const masterSecret = resolveFoundryMcpMasterSecret();
  if (!masterSecret) return null;

  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match) return null;
  const bearerToken = match[1]!.trim();
  const parts = bearerToken.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts as [string, string];
  if (!payloadB64 || !sigB64) return null;

  let parsed: Partial<FoundryRunMcpTokenClaims>;
  try {
    parsed = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    ) as Partial<FoundryRunMcpTokenClaims>;
  } catch {
    return null;
  }

  if (
    parsed.v !== 1 ||
    typeof parsed.runId !== "string" ||
    parsed.runId !== pathRunId ||
    typeof parsed.companyId !== "string" ||
    !UUID_RE.test(parsed.companyId) ||
    typeof parsed.agentId !== "string" ||
    !UUID_RE.test(parsed.agentId) ||
    typeof parsed.issueId !== "string" ||
    !UUID_RE.test(parsed.issueId)
  ) {
    return null;
  }

  if (REVOKED_RUN_IDS.has(parsed.runId)) {
    return null;
  }

  const signingKey = deriveFoundryRunSigningKey(
    masterSecret,
    parsed.companyId,
    resolvePaperclipInstanceId(),
  );
  const expectedSig = signClaimsPayload(signingKey, payloadB64);
  if (!safeCompareStrings(sigB64, expectedSig)) {
    return null;
  }

  const [liveRun] = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status,
      responsibleUserId: heartbeatRuns.responsibleUserId,
      agentStatus: agents.status,
    })
    .from(heartbeatRuns)
    .innerJoin(
      agents,
      and(
        eq(agents.id, heartbeatRuns.agentId),
        eq(agents.companyId, heartbeatRuns.companyId),
      ),
    )
    .where(
      and(
        eq(heartbeatRuns.id, parsed.runId),
        eq(heartbeatRuns.companyId, parsed.companyId),
        eq(heartbeatRuns.agentId, parsed.agentId),
      ),
    )
    .limit(1);

  if (
    !liveRun ||
    liveRun.id !== parsed.runId ||
    liveRun.companyId !== parsed.companyId ||
    liveRun.agentId !== parsed.agentId ||
    liveRun.status !== "running" ||
    liveRun.agentStatus === "terminated" ||
    liveRun.agentStatus === "archived"
  ) {
    return null;
  }

  return {
    runId: parsed.runId,
    companyId: parsed.companyId,
    agentId: parsed.agentId,
    issueId: parsed.issueId,
    responsibleUserId:
      liveRun.responsibleUserId === "local-board"
        ? null
        : (liveRun.responsibleUserId ?? null),
  };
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
          description:
            "Optional issue UUID or identifier. Defaults to the current task.",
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
    description:
      "Post a progress update or findings comment on a Paperclip task in this company.",
    inputSchema: {
      type: "object",
      required: ["body"],
      properties: {
        issueId: {
          type: "string",
          description:
            "Optional issue UUID or identifier. Defaults to the current task.",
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
        description: {
          type: "string",
          description: "Optional task details in Markdown.",
        },
        priority: {
          type: "string",
          enum: ["low", "medium", "high", "urgent"],
          description: "Task priority (default medium).",
        },
        assigneeAgentId: {
          type: "string",
          description:
            "Optional agent UUID within this company to assign the subtask to.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paperclip_update_task_status",
    description:
      "Update the status of the current Paperclip task (done, in_review, blocked, or in_progress).",
    inputSchema: {
      type: "object",
      required: ["status"],
      properties: {
        issueId: {
          type: "string",
          description:
            "Optional issue UUID or identifier. Defaults to the current task.",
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
    description:
      "List Paperclip Record Databases accessible to this agent in the company.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: {
          type: "string",
          description: "Optional folder path prefix filter.",
        },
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
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Max rows to return.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paperclip_upsert_record",
    description:
      "Create or update a record in a company Paperclip Record Database.",
    inputSchema: {
      type: "object",
      required: ["database", "recordKey", "title"],
      properties: {
        database: { type: "string", description: "Database path or UUID." },
        recordKey: {
          type: "string",
          description: "Stable idempotent key for the record.",
        },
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

function buildFoundryAgentAuthActor(
  grant: FoundryRunMcpGrant,
): AuthorizationActor {
  return {
    type: "agent",
    agentId: grant.agentId,
    companyId: grant.companyId,
    source: "agent_jwt",
    runId: grant.runId,
    onBehalfOfUserId: grant.responsibleUserId,
  };
}

async function buildFoundryRecordActor(
  db: Db,
  grant: FoundryRunMcpGrant,
): Promise<RecordServiceActor> {
  const actor = await resolveRecordServiceActor(
    db,
    { actor: buildFoundryAgentAuthActor(grant) } as unknown as Request,
    grant.companyId,
    { allowLowTrustRecordBoundary: true },
  );
  return {
    ...actor,
    sourceIssueId: actor.sourceIssueId ?? grant.issueId,
  };
}

async function assertFoundryIssueAccess(
  db: Db,
  grant: FoundryRunMcpGrant,
  issue: {
    id: string;
    companyId: string;
    projectId?: string | null;
    parentId?: string | null;
    assigneeAgentId?: string | null;
    assigneeUserId?: string | null;
    originKind?: string | null;
    originId?: string | null;
    responsibleUserId?: string | null;
    status: string;
  },
  action: "issue:read" | "issue:comment" | "issue:mutate",
): Promise<void> {
  const decision = await authorizationService(db).decide({
    actor: buildFoundryAgentAuthActor(grant),
    action,
    resource: {
      type: "issue",
      companyId: issue.companyId,
      issueId: issue.id,
      projectId: issue.projectId ?? null,
      parentIssueId: issue.parentId ?? null,
      assigneeAgentId: issue.assigneeAgentId ?? null,
      assigneeUserId: issue.assigneeUserId ?? null,
      originKind: issue.originKind ?? null,
      originId: issue.originId ?? null,
      responsibleUserId: issue.responsibleUserId ?? null,
      status: issue.status,
    },
    scope: {
      issueId: issue.id,
      projectId: issue.projectId ?? null,
      parentIssueId: issue.parentId ?? null,
      assigneeAgentId: issue.assigneeAgentId ?? null,
      assigneeUserId: issue.assigneeUserId ?? null,
    },
  });
  if (!decision.allowed) {
    throw forbidden(
      decision.explanation ||
        "Task is outside this agent's authorization boundary.",
    );
  }
}

async function assertStatusChangeKeepsLiveRunBound(
  db: Db,
  grant: FoundryRunMcpGrant,
  issue: {
    id: string;
    companyId: string;
    checkoutRunId?: string | null;
    executionRunId?: string | null;
  },
  requestedStatus: string,
): Promise<{ executionRunId: string | null; checkoutRunId: string | null } | null> {
  if (requestedStatus === "in_progress") return null;
  const lock = {
    executionRunId: issue.executionRunId ?? null,
    checkoutRunId: issue.checkoutRunId ?? null,
  };
  const foreignLockRunIds = [
    ...new Set([lock.executionRunId, lock.checkoutRunId]),
  ].filter((runId): runId is string => Boolean(runId) && runId !== grant.runId);

  for (const foreignRunId of foreignLockRunIds) {
    const [foreignRun] = await db
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        status: heartbeatRuns.status,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, foreignRunId),
          eq(heartbeatRuns.companyId, issue.companyId),
        ),
      )
      .limit(1);
    if (
      foreignRun &&
      foreignRun.companyId === issue.companyId &&
      foreignRun.id !== grant.runId &&
      (foreignRun.status === "running" || foreignRun.status === "queued")
    ) {
      throw conflict(
        "Cannot change task status while another active run holds the execution lock.",
      );
    }
  }
  return lock;
}

async function resolveCompanyIssueOrThrow(
  db: Db,
  grant: FoundryRunMcpGrant,
  requestedIssueRef: unknown,
  action: "issue:read" | "issue:comment" | "issue:mutate",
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
  await assertFoundryIssueAccess(db, grant, issue, action);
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
      const issue = await resolveCompanyIssueOrThrow(
        db,
        grant,
        args.issueId,
        "issue:read",
      );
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
      const issue = await resolveCompanyIssueOrThrow(
        db,
        grant,
        args.issueId,
        "issue:comment",
      );
      const comment = await issuesSvc.addComment(issue.id, body, {
        agentId: grant.agentId,
        runId: grant.runId,
      });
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
      const parent = await resolveCompanyIssueOrThrow(
        db,
        grant,
        grant.issueId,
        "issue:mutate",
      );
      const priority =
        args.priority === "low" ||
        args.priority === "medium" ||
        args.priority === "high" ||
        args.priority === "urgent"
          ? args.priority
          : "medium";
      const created = await issuesSvc.create(grant.companyId, {
        title,
        description:
          typeof args.description === "string" ? args.description : null,
        priority,
        status: "todo",
        parentId: parent.id,
        projectId: parent.projectId ?? null,
        createdByAgentId: grant.agentId,
        actorRunId: grant.runId,
        ...(typeof args.assigneeAgentId === "string" &&
        args.assigneeAgentId.trim()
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
        details: {
          parentId: parent.id,
          title: created.title,
          source: "azure_foundry_mcp",
        },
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
        throw new Error(
          "status must be done, in_review, blocked, or in_progress",
        );
      }
      const issue = await resolveCompanyIssueOrThrow(
        db,
        grant,
        args.issueId,
        "issue:mutate",
      );
      const checkedLock = await assertStatusChangeKeepsLiveRunBound(
        db,
        grant,
        issue,
        status,
      );
      const updated = await issuesSvc.update(issue.id, {
        status,
        ...(checkedLock ? { expectedExecutionLock: checkedLock } : {}),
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
      const actor = await buildFoundryRecordActor(db, grant);
      return recordsSvc.listDatabases(
        grant.companyId,
        {
          ...(typeof args.prefix === "string" && args.prefix.trim()
            ? { prefix: args.prefix.trim() }
            : {}),
          ...(typeof args.search === "string" && args.search.trim()
            ? { search: args.search.trim() }
            : {}),
          includeArchived: false,
        },
        actor,
      );
    }

    case "paperclip_query_records": {
      const database =
        typeof args.database === "string" ? args.database.trim() : "";
      if (!database) throw new Error("database is required");
      const actor = await buildFoundryRecordActor(db, grant);
      const limit =
        typeof args.limit === "number" && Number.isInteger(args.limit)
          ? Math.max(1, Math.min(100, args.limit))
          : 50;
      return recordsSvc.queryRecords(
        grant.companyId,
        database,
        {
          ...(typeof args.search === "string" && args.search.trim()
            ? { search: args.search.trim() }
            : {}),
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
      const database =
        typeof args.database === "string" ? args.database.trim() : "";
      const recordKey =
        typeof args.recordKey === "string" ? args.recordKey.trim() : "";
      const title = typeof args.title === "string" ? args.title.trim() : "";
      if (!database || !recordKey || !title) {
        throw new Error("database, recordKey, and title are required");
      }
      const actor = await buildFoundryRecordActor(db, grant);
      const result = await recordsSvc.upsertRecord(
        grant.companyId,
        database,
        {
          recordKey,
          title,
          properties: asRecord(args.properties),
          ...(typeof args.documentBody === "string"
            ? { documentBody: args.documentBody }
            : {}),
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
          content: [
            {
              type: "text",
              text: `Tool "${toolName}" is not authorized for this run.`,
            },
          ],
        },
      },
    };
  }

  try {
    const output = await callFoundryMcpTool(
      db,
      grant,
      toolName,
      params.arguments,
    );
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
              text:
                error instanceof Error
                  ? error.message
                  : "Foundry MCP tool call failed",
            },
          ],
        },
      },
    };
  }
}
