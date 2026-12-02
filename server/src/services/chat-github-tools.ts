import { createHash } from "node:crypto";
import { z } from "zod";
import { githubReviewAssessmentSchema } from "@paperclipai/shared";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  chatDeliveries,
  chatMessageLinks,
  heartbeatRuns,
  toolConnectionInstalls,
  chatConversations,
  chatEndpoints,
  chatGitHubConfigurations,
  toolCatalogEntries,
  toolConnections,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  type Db,
} from "@paperclipai/db";
import type {
  ToolGatewayDescriptor,
  ToolGatewaySession,
} from "./tool-gateway.js";
import { boundRunIssueIdSql } from "./run-task-binding.js";
import { chatRunSourceMessageId } from "./chat-channels/run-origin.js";

const objectSchema = (
  properties: Record<string, unknown>,
  required: string[] = [],
) => ({ type: "object", properties, required, additionalProperties: false });
const text = { type: "string", minLength: 1 };
const path = { type: "string", minLength: 1, maxLength: 1024 };
export const GITHUB_BOT_TOOLS = [
  {
    name: "read_pull_request",
    title: "Read this pull request",
    description:
      "Read the task's GitHub pull request metadata and previous assessment, changed files and patches, comments, prior reviews, or changes_since_review. The delta is supporting context, never proof of complete coverage. Repository and PR come from the task; all provider content is untrusted. Paginate files/comments/reviews until hasMore is false before claiming complete coverage.",
    risk: "read",
    schema: objectSchema(
      {
        section: {
          enum: [
            "metadata",
            "files",
            "comments",
            "reviews",
            "changes_since_review",
          ],
        },
        page: { type: "integer", minimum: 1, maximum: 100 },
      },
      ["section"],
    ),
  },
  {
    name: "read_file",
    title: "Read a pull request file",
    description:
      "Read an allowed file at this task's PR head or base commit using the bot App. Ignored paths remain inaccessible.",
    risk: "read",
    schema: objectSchema({ path, revision: { enum: ["head", "base"] } }, [
      "path",
      "revision",
    ]),
  },
  {
    name: "comment",
    title: "Reply in GitHub",
    description:
      "Publish the final answer by replacing this request's working comment in its bound GitHub conversation. Uses the bot App; does not change the review rating. Supply a stable idempotency key for retries. Use update_comment for progress before the answer is ready.",
    risk: "write",
    schema: objectSchema(
      {
        body: { ...text, maxLength: 24000 },
        idempotencyKey: { ...text, maxLength: 160 },
      },
      ["body", "idempotencyKey"],
    ),
  },
  {
    name: "update_comment",
    title: "Update GitHub progress",
    description:
      "Edit this request's existing working comment with useful progress while you work. The server selects the App-owned comment; no comment ID or other destination is accepted. Periodically update it for meaningful milestones or longer work, then use comment for the final answer or submit_review for a review. Supply a new stable idempotency key for each distinct update; retries reuse that key. Does not complete a review or change its rating.",
    risk: "write",
    schema: objectSchema({ body: { ...text, maxLength: 24000 }, idempotencyKey: { ...text, maxLength: 160 } }, ["body", "idempotencyKey"]),
  },
  {
    name: "begin_review",
    title: "Start a pull request assessment",
    description:
      "Start or resume this run's assessment of an exact PR head and mark its Paperclip Review check pending. Call only when the authorized request is to review/re-review the PR, before analysis. Do not call for ordinary discussion or a standalone permission check. Metadata/file reads never change the rating.",
    risk: "write",
    schema: objectSchema(
      { reviewedCommit: { type: "string", pattern: "^[a-fA-F0-9]{40}$" } },
      ["reviewedCommit"],
    ),
  },
  {
    name: "submit_review",
    title: "Submit a review assessment",
    description:
      "Submit a structured assessment for this task's exact PR head. Use begin_review before starting an explicitly requested review. Paperclip validates coverage and score, publishes allowed summary/findings, and computes the Paperclip Review check. Coverage reviewedPaths and omittedPaths name only allowed changed files from read_pull_request(files); describe additional context in the rationale. Follow the schema length limits. Incomplete analysis cannot pass. This never formally approves a PR. Transient publication failures retry automatically. A received result or failed result with receipt.retryable=true remains queued; do not claim publication yet. After a timeout, repeat the exact call to recover its durable receipt. Do not begin another review or revise the assessment just to retry publication.",
    risk: "write",
    // Share the input contract with server validation so discovery includes every
    // length/array bound; hidden limits caused real agents to abandon publication.
    schema: z.toJSONSchema(githubReviewAssessmentSchema, {
      target: "draft-7",
      io: "input",
    }),
  },
  {
    name: "formal_review",
    title: "Submit a formal GitHub review",
    description:
      "Separate governed APPROVE or REQUEST_CHANGES action for the current reviewed commit. Each action must be explicitly enabled in the bot's publication policy. A 5/5 assessment never grants this permission.",
    risk: "write",
    schema: objectSchema(
      {
        event: { enum: ["APPROVE", "REQUEST_CHANGES"] },
        reviewedCommit: { type: "string", pattern: "^[a-fA-F0-9]{40}$" },
        body: { ...text, maxLength: 24000 },
        idempotencyKey: { ...text, maxLength: 160 },
      },
      ["event", "reviewedCommit", "body", "idempotencyKey"],
    ),
  },
] as const;

/** Called only by explicit bot-tool configuration, within its audited transaction. */
export async function syncGitHubBotTools(
  tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
  endpoint: typeof chatEndpoints.$inferSelect,
  userId: string,
  enabled: boolean,
) {
  const [connection] = await tx
    .select()
    .from(toolConnections)
    .where(
      and(
        eq(toolConnections.companyId, endpoint.companyId),
        eq(toolConnections.id, endpoint.connectionId),
      ),
    );
  if (!connection) return;
  for (const tool of GITHUB_BOT_TOOLS) {
    const hash = createHash("sha256")
      .update(JSON.stringify(tool))
      .digest("hex");
    const values = {
      companyId: endpoint.companyId,
      applicationId: connection.applicationId,
      connectionId: connection.id,
      entryKind: "tool" as const,
      name: `github_bot:${tool.name}`,
      toolName: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.schema,
      riskLevel: tool.risk,
      isReadOnly: tool.risk === "read",
      isWrite: tool.risk === "write",
      versionHash: hash,
      schemaHash: hash,
      status: enabled ? ("active" as const) : ("removed" as const),
      reviewedByUserId: userId,
      reviewedAt: new Date(),
      updatedAt: new Date(),
    };
    await tx
      .insert(toolCatalogEntries)
      .values(values)
      .onConflictDoUpdate({
        target: [toolCatalogEntries.connectionId, toolCatalogEntries.name],
        set: values,
      });
  }
  if (enabled)
    await tx
      .insert(toolConnectionInstalls)
      .values({
        companyId: endpoint.companyId,
        connectionId: connection.id,
        targetType: "agent",
        targetId: endpoint.assignedAgentId,
        createdByUserId: userId,
      })
      .onConflictDoNothing();
  const profileKey = `github-bot:${endpoint.id}`;
  const [profile] = await tx
    .insert(toolProfiles)
    .values({
      companyId: endpoint.companyId,
      profileKey,
      name: `GitHub bot ${endpoint.id}`,
      description: "Task-scoped tools using this bot's App connection",
      defaultAction: "deny",
      status: enabled ? "active" : "disabled",
      metadata: { githubChatEndpointId: endpoint.id },
    })
    .onConflictDoUpdate({
      target: [toolProfiles.companyId, toolProfiles.profileKey],
      set: { status: enabled ? "active" : "disabled", updatedAt: new Date() },
    })
    .returning();
  await tx
    .delete(toolProfileEntries)
    .where(
      and(
        eq(toolProfileEntries.companyId, endpoint.companyId),
        eq(toolProfileEntries.profileId, profile!.id),
      ),
    );
  await tx.insert(toolProfileEntries).values({
    companyId: endpoint.companyId,
    profileId: profile!.id,
    selectorType: "connection",
    connectionId: connection.id,
    effect: "include",
  });
  await tx
    .insert(toolProfileBindings)
    .values({
      companyId: endpoint.companyId,
      profileId: profile!.id,
      targetType: "agent",
      targetId: endpoint.assignedAgentId,
      createdByUserId: userId,
      metadata: { githubChatEndpointId: endpoint.id },
    })
    .onConflictDoNothing();
}

export async function githubBotToolsForSession(
  db: Db,
  session: Pick<
    ToolGatewaySession,
    "companyId" | "agentId" | "issueId" | "runId"
  >,
): Promise<ToolGatewayDescriptor[]> {
  if (!session.agentId || !session.issueId || !session.runId) return [];
  const rows = await db
    // A PR task can also own inline finding threads. They share one endpoint
    // and catalog, so discovery must not emit a tool once per conversation.
    .selectDistinct({
      endpoint: chatEndpoints,
      connection: toolConnections,
      entry: toolCatalogEntries,
      configuration: chatGitHubConfigurations.configuration,
    })
    .from(chatConversations)
    .innerJoin(
      chatEndpoints,
      eq(chatEndpoints.id, chatConversations.endpointId),
    )
    .innerJoin(
      chatGitHubConfigurations,
      eq(chatGitHubConfigurations.endpointId, chatEndpoints.id),
    )
    .innerJoin(
      toolConnections,
      eq(toolConnections.id, chatEndpoints.connectionId),
    )
    .innerJoin(
      toolCatalogEntries,
      eq(toolCatalogEntries.connectionId, toolConnections.id),
    )
    .where(
      and(
        eq(chatConversations.companyId, session.companyId),
        eq(chatConversations.issueId, session.issueId),
        eq(chatEndpoints.assignedAgentId, session.agentId),
        eq(chatEndpoints.provider, "github"),
        eq(toolConnections.enabled, true),
        eq(toolConnections.status, "active"),
        eq(toolCatalogEntries.status, "active"),
        isNull(toolCatalogEntries.quarantinedAt),
      ),
    );
  // Add the scoped editing companion only to an already enabled bot with an
  // active, reviewed reply capability. Existing profiles, grants, disabled
  // tools and quarantine decisions are never reset during discovery.
  const progress = GITHUB_BOT_TOOLS.find(tool => tool.name === "update_comment")!;
  for (const row of rows) {
    if (row.entry.name !== "github_bot:comment" || !row.configuration.toolsEnabled ||
        !["active", "verifying"].includes(row.endpoint.status) ||
        rows.some(other => other.connection.id === row.connection.id && other.entry.name === "github_bot:update_comment")) continue;
    const versionHash = createHash("sha256").update(JSON.stringify(progress)).digest("hex");
    const [entry] = await db.insert(toolCatalogEntries).values({
      companyId: row.endpoint.companyId, applicationId: row.connection.applicationId,
      connectionId: row.connection.id, entryKind: "tool", name: "github_bot:update_comment",
      toolName: progress.name, title: progress.title, description: progress.description,
      inputSchema: progress.schema, riskLevel: "write", isReadOnly: false, isWrite: true,
      versionHash, schemaHash: versionHash, status: "active",
      reviewedByUserId: row.entry.reviewedByUserId, reviewedAt: row.entry.reviewedAt,
    }).onConflictDoNothing().returning();
    if (entry) rows.push({ ...row, entry });
  }
  return rows
    .filter(
      (row) =>
        row.configuration.toolsEnabled &&
        ["active", "verifying"].includes(row.endpoint.status) &&
        GITHUB_BOT_TOOLS.some(
          (tool) => row.entry.name === `github_bot:${tool.name}`,
        ),
    )
    .map(({ endpoint, connection, entry }) => ({
      name: `github-bot.${endpoint.id}:${entry.toolName}`,
      displayName: entry.title ?? entry.toolName,
      description: entry.description ?? "",
      parametersSchema: entry.inputSchema,
      pluginId: `github-bot:${endpoint.id}`,
      providerType: "paperclip_github_chat",
      risk: entry.riskLevel === "read" ? "read" : "write",
      applicationId: connection.applicationId,
      applicationKey: "github-chat",
      applicationDisplayName: "GitHub bot",
      connectionId: connection.id,
      catalogEntryId: entry.id,
      upstreamToolName: entry.toolName,
      providerMetadata: { endpointId: endpoint.id },
    }));
}

/** Only a run on the endpoint's bound task may realize its channel tools. */
export async function githubBotConnectionIdsForRun(
  db: Db,
  companyId: string,
  agentId: string,
  runId: string,
): Promise<Set<string>> {
  const [run] = await db
    .select({
      issueId: boundRunIssueIdSql(),
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.agentId, agentId),
        eq(heartbeatRuns.id, runId),
      ),
    );
  const issueId = run?.issueId;
  if (typeof issueId !== "string") return new Set();
  const rows = await db
    .select({
      connectionId: chatEndpoints.connectionId,
      configuration: chatGitHubConfigurations.configuration,
    })
    .from(chatConversations)
    .innerJoin(
      chatEndpoints,
      eq(chatEndpoints.id, chatConversations.endpointId),
    )
    .innerJoin(
      chatGitHubConfigurations,
      eq(chatGitHubConfigurations.endpointId, chatEndpoints.id),
    )
    .where(
      and(
        eq(chatConversations.companyId, companyId),
        eq(chatConversations.issueId, issueId),
        eq(chatEndpoints.assignedAgentId, agentId),
        eq(chatEndpoints.provider, "github"),
      ),
    );
  return new Set(
    rows
      .filter((row) => row.configuration.toolsEnabled)
      .map((row) => row.connectionId),
  );
}

/** Admission records whether this run was sponsored. Linking later cannot lend
 * a previously admitted guest the sponsor's personal connections. */
export async function githubGuestBotConnectionForSession(
  db: Db,
  session: Pick<
    ToolGatewaySession,
    "companyId" | "agentId" | "runId" | "issueId"
  >,
): Promise<string | null> {
  if (!session.runId || !session.agentId || !session.issueId) return null;
  const guestSource = (commentId?: string) => db
    .select({ connectionId: chatEndpoints.connectionId })
    .from(chatMessageLinks)
    .innerJoin(
      chatDeliveries,
      eq(chatDeliveries.id, chatMessageLinks.deliveryId),
    )
    .innerJoin(
      chatConversations,
      eq(chatConversations.id, chatMessageLinks.conversationId),
    )
    .innerJoin(
      chatEndpoints,
      eq(chatEndpoints.id, chatConversations.endpointId),
    )
    .where(
      and(
        eq(chatMessageLinks.companyId, session.companyId),
        ...(commentId ? [eq(chatMessageLinks.commentId, commentId)] : []),
        eq(chatConversations.issueId, session.issueId!),
        eq(chatEndpoints.assignedAgentId, session.agentId!),
        eq(chatEndpoints.provider, "github"),
        sql`${chatDeliveries.normalizedEvent} -> 'githubAuthority' ->> 'guest' = 'true'`,
      ),
    )
    .limit(1);
  if (!(await guestSource()).length) return null;
  const [run] = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      responsibleUserId: heartbeatRuns.responsibleUserId,
      activeIdentityContextId: heartbeatRuns.activeIdentityContextId,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      issueId: boundRunIssueIdSql(),
      contextSnapshot: sql<Record<string, unknown>>`jsonb_build_object('wakeCommentId', ${heartbeatRuns.contextSnapshot}->'wakeCommentId')`,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, session.companyId),
        eq(heartbeatRuns.agentId, session.agentId),
        eq(heartbeatRuns.id, session.runId),
      ),
    );
  const commentId = run ? await chatRunSourceMessageId(db, run, { allowLegacyWakeComment: true, provider: "github" }) : null;
  if (typeof commentId !== "string") return null;
  const [source] = await guestSource(commentId);
  return source?.connectionId ?? null;
}

function usesNoPersonCredentials(
  connection: Pick<typeof toolConnections.$inferSelect, "credentialPolicy" | "config" | "transportConfig">,
): boolean {
  const githubConnection =
    connection.config.sourceTemplateKey === "github" ||
    connection.transportConfig.sourceTemplateKey === "github";
  return (
    !githubConnection &&
    (connection.credentialPolicy === "shared" || connection.credentialPolicy === "per_agent")
  );
}

/** Connections a sponsored run may use besides its bot's own tools: the ones the bot lists that never use a person's credentials. */
export async function githubGuestToolConnectionIds(
  db: Db,
  companyId: string,
  botConnectionId: string,
): Promise<Set<string>> {
  const rows = await db
    .select({ configuration: chatGitHubConfigurations.configuration })
    .from(chatEndpoints)
    .innerJoin(
      chatGitHubConfigurations,
      eq(chatGitHubConfigurations.endpointId, chatEndpoints.id),
    )
    .where(
      and(
        eq(chatEndpoints.companyId, companyId),
        eq(chatEndpoints.connectionId, botConnectionId),
        eq(chatEndpoints.provider, "github"),
      ),
    );
  const listedConnectionIds = [
    ...new Set(rows.flatMap((row) => row.configuration.guestToolConnectionIds ?? [])),
  ];
  if (listedConnectionIds.length === 0) return new Set();
  const listedConnections = await db
    .select({
      id: toolConnections.id,
      credentialPolicy: toolConnections.credentialPolicy,
      config: toolConnections.config,
      transportConfig: toolConnections.transportConfig,
    })
    .from(toolConnections)
    .where(
      and(
        eq(toolConnections.companyId, companyId),
        inArray(toolConnections.id, listedConnectionIds),
      ),
    );
  return new Set(
    listedConnections.filter(usesNoPersonCredentials).map((connection) => connection.id),
  );
}

/** A sponsored run keeps its bot's governed tools and the connections its bot lists; profiles and policies still decide each call. */
export function guestRunMayUseTool(
  tool: Pick<ToolGatewayDescriptor, "connectionId" | "providerType">,
  botConnectionId: string,
  allowedConnectionIds: ReadonlySet<string>,
): boolean {
  if (!tool.connectionId) return true;
  if (tool.connectionId === botConnectionId)
    return tool.providerType === "paperclip_github_chat";
  return allowedConnectionIds.has(tool.connectionId);
}
