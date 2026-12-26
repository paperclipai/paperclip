import type { Db } from "@paperclipai/db";
import { assertAgentToolAssignmentInteractions } from "./connection-management.js";
import { retryTransientLockContention } from "./transient-lock-contention.js";
import { withIgnoredAssignedMcpBackgroundRefreshInvalidation } from "./assigned-mcp-invalidation-guard.js";
import { type ConnectionManagementContext } from "./connection-management.js";
import { measureRunPhase } from "./execution-preparation-timing.js";
import { createHash } from "node:crypto";
import { and, desc, eq, gt, isNull, ne, or, sql } from "drizzle-orm";
import { heartbeatRuns, toolMcpGateways, toolMcpGatewayTokens, toolProfileBindings } from "@paperclipai/db";
import type { CreateToolMcpGateway, ToolMcpGatewayToken, ToolMcpGatewayTokenCreated, ToolMcpGatewayWithTokens, UpdateToolMcpGateway } from "@paperclipai/shared";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { ToolGatewayHttpError, generateNamedGatewayToken, hashGatewayToken, slugSegment, type ToolGatewayDescriptor, type ToolGatewaySession, type NamedGatewayTokenInput } from "./tool-gateway-helpers.js";

type Ctx = {
  assertGatewayContext: (...args: any[]) => Promise<any>;
  assertGatewayTokenAction: (...args: any[]) => Promise<any>;
  db: Db;
  getGatewayWithTokens: (...args: any[]) => Promise<any>;
  insertNamedGatewayToken: (...args: any[]) => Promise<any>;
  listToolsForContext: (...args: any[]) => Promise<any>;
  namedGatewayContextProtocol: (...args: any[]) => Promise<any>;
  namedGatewaySessionFromBearer: (...args: any[]) => Promise<any>;
  toGatewayToken: (...args: any[]) => any;
  writeAudit: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createToolGatewayNamedMethods(ctx: Ctx) {
  const { assertGatewayContext, assertGatewayTokenAction, db, getGatewayWithTokens, insertNamedGatewayToken, listToolsForContext, namedGatewayContextProtocol, namedGatewaySessionFromBearer, toGatewayToken, writeAudit } = ctx;
  return {
    async recordRuntimeMcpDeliveryDiagnostic(input: {
      companyId: string;
      agentId: string;
      runId: string;
      permittedNotInstalledConnections: Array<{ id: string; name: string }>;
    }) {
      if (input.permittedNotInstalledConnections.length === 0) return;
      const [run] = await db
        .select({
          issueId: sql<
            string | null
          >`${heartbeatRuns.contextSnapshot} ->> 'issueId'`,
        })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.id, input.runId),
            eq(heartbeatRuns.companyId, input.companyId),
            eq(heartbeatRuns.agentId, input.agentId),
          ),
        )
        .limit(1);
      await writeAudit({
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        issueId: run?.issueId ?? null,
        action: "tool_gateway.runtime_mcp_delivery",
        details: {
          decision: "diagnostic",
          reasonCode: "permitted_connections_not_installed",
          deliveredServerCount: 0,
          permittedNotInstalledCount:
            input.permittedNotInstalledConnections.length,
          permittedNotInstalledConnections:
            input.permittedNotInstalledConnections,
        },
      });
    },

    async listNamedGateways(
      companyId: string,
    ): Promise<ToolMcpGatewayWithTokens[]> {
      // Archived gateways are retired — they must not appear in the list UI.
      const gateways = await db
        .select()
        .from(toolMcpGateways)
        .where(
          and(
            eq(toolMcpGateways.companyId, companyId),
            ne(toolMcpGateways.status, "archived"),
          ),
        )
        .orderBy(desc(toolMcpGateways.createdAt));
      const rows = await Promise.all(
        gateways.map((gateway) => getGatewayWithTokens(companyId, gateway.id)),
      );
      return rows;
    },

    async createNamedGateway(input: {
      companyId: string;
      body: CreateToolMcpGateway;
      actor?: { agentId?: string | null; userId?: string | null };
      managementContext?: ConnectionManagementContext;
    }): Promise<ToolMcpGatewayWithTokens> {
      await input.managementContext?.reauthorize();
      await assertGatewayContext({
        companyId: input.companyId,
        profileId: input.body.profileId,
        agentId: input.body.agentId ?? null,
        projectId: input.body.projectId ?? null,
        issueId: input.body.issueId ?? null,
      });
      const now = new Date();
      const slug =
        input.body.displaySlug ??
        input.body.slug ??
        slugSegment(input.body.name, "gateway");
      // The create locks the agent row, then its insert takes key-share on the
      // company and profile rows. A writer that locks those in the other order
      // can make this transaction the deadlock victim. The rolled-back attempt
      // wrote nothing, so a bounded retry of the whole transaction is safe.
      const gateway = await retryTransientLockContention(() => db.transaction(async tx => {
        await assertAgentToolAssignmentInteractions(tx as unknown as Db,
          input.managementContext?.actor.type === "agent" ? input.managementContext.actor.agentId : input.actor?.agentId,
          input.companyId, input.body.agentId ? [input.body.agentId] : []);
        const [gateway] = await tx
          .insert(toolMcpGateways)
          .values({
            companyId: input.companyId,
            name: input.body.name,
            slug,
            displaySlug: slug,
            description: input.body.description ?? null,
            defaultProfileMode: input.body.defaultProfileMode ?? "gateway_only",
            contextScopeType: input.body.contextScopeType ?? "none",
            contextScopeId: input.body.contextScopeId ?? null,
            profileId: input.body.profileId,
            agentId: input.body.agentId ?? null,
            projectId: input.body.projectId ?? null,
            issueId: input.body.issueId ?? null,
            approvalIssueId: input.body.approvalIssueId ?? null,
            ...(input.body.authConfig !== undefined
              ? { authConfig: input.body.authConfig }
              : {}),
            ...(input.body.headerPolicy !== undefined
              ? { headerPolicy: input.body.headerPolicy }
              : {}),
            ...(input.body.metadataPolicy !== undefined
              ? { metadataPolicy: input.body.metadataPolicy }
              : {}),
            ...(input.body.onDemandToolsConfig !== undefined
              ? { onDemandToolsConfig: input.body.onDemandToolsConfig }
              : {}),
            metadata: input.body.metadata ?? {},
            createdByAgentId: input.actor?.agentId ?? null,
            createdByUserId: input.actor?.userId ?? null,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        await withIgnoredAssignedMcpBackgroundRefreshInvalidation(() =>
          tx
            .insert(toolProfileBindings)
            .values({
              companyId: input.companyId,
              profileId: input.body.profileId,
              targetType: "gateway",
              targetId: gateway.id,
              priority: 10,
              metadata: { source: "named_mcp_gateway" },
              createdByAgentId: input.actor?.agentId ?? null,
              createdByUserId: input.actor?.userId ?? null,
            })
            .onConflictDoNothing(),
        );
        return gateway;
      }));
      await writeAudit({
        session: {
          id: `gateway:${gateway.id}`,
          token: "",
          companyId: gateway.companyId,
          agentId: gateway.agentId,
          runId: null,
          issueId: gateway.issueId,
          projectId: gateway.projectId,
          gatewayId: gateway.id,
          gatewayName: gateway.name,
          actorType: input.actor?.agentId
            ? "agent"
            : input.actor?.userId
              ? "user"
              : "system",
          actorId: input.actor?.agentId ?? input.actor?.userId ?? gateway.id,
          createdAt: now,
          expiresAt: now,
        },
        companyId: input.companyId,
        agentId: input.actor?.agentId ?? gateway.agentId,
        runId: null,
        issueId: gateway.issueId,
        actorType: input.actor?.agentId
          ? "agent"
          : input.actor?.userId
            ? "user"
            : "system",
        actorId: input.actor?.agentId ?? input.actor?.userId ?? gateway.id,
        action: "tool_gateway.session_created",
        details: {
          decision: "allow",
          reasonCode: "named_gateway_created",
          gatewayId: gateway.id,
          gatewayName: gateway.name,
          profileId: gateway.profileId,
        },
      });
      if (input.managementContext) await logActivity(db, { companyId: input.companyId, ...input.managementContext.audit,
        action: "tool_gateway.created", entityType: "tool_mcp_gateway", entityId: gateway.id,
        details: { profileId: gateway.profileId } });
      return getGatewayWithTokens(input.companyId, gateway.id);
    },

    async updateNamedGateway(input: {
      companyId: string;
      gatewayId: string;
      body: UpdateToolMcpGateway;
      managementContext?: ConnectionManagementContext;
    }): Promise<ToolMcpGatewayWithTokens> {
      await input.managementContext?.reauthorize();
      const updated = await db.transaction(async tx => {
        const [existing] = await tx
          .select()
          .from(toolMcpGateways)
          .where(
            and(
              eq(toolMcpGateways.companyId, input.companyId),
              eq(toolMcpGateways.id, input.gatewayId),
            ),
          )
          .limit(1).for("update");
        if (!existing)
          throw new ToolGatewayHttpError(
            404,
            "MCP gateway not found",
            "gateway_not_found",
          );
        const targets = [...new Set([existing.agentId, input.body.agentId].filter((id): id is string => Boolean(id)))];
        await assertAgentToolAssignmentInteractions(tx as unknown as Db,
          input.managementContext?.actor.type === "agent" ? input.managementContext.actor.agentId : null, input.companyId, targets);
        await assertGatewayContext({
          companyId: input.companyId,
          profileId: input.body.profileId ?? existing.profileId,
          agentId:
            input.body.agentId === undefined
              ? existing.agentId
              : input.body.agentId,
          projectId:
            input.body.projectId === undefined
              ? existing.projectId
              : input.body.projectId,
          issueId:
            input.body.issueId === undefined
              ? existing.issueId
              : input.body.issueId,
        });
        const [updated] = await tx
          .update(toolMcpGateways)
          .set({
            ...(input.body.name !== undefined ? { name: input.body.name } : {}),
            ...(input.body.slug !== undefined ||
            input.body.displaySlug !== undefined
              ? { slug: input.body.displaySlug ?? input.body.slug }
              : {}),
            ...(input.body.slug !== undefined ||
            input.body.displaySlug !== undefined
              ? { displaySlug: input.body.displaySlug ?? input.body.slug }
              : {}),
            ...(input.body.description !== undefined
              ? { description: input.body.description ?? null }
              : {}),
            ...(input.body.status !== undefined
              ? { status: input.body.status }
              : {}),
            ...(input.body.profileId !== undefined
              ? { profileId: input.body.profileId }
              : {}),
            ...(input.body.defaultProfileMode !== undefined
              ? { defaultProfileMode: input.body.defaultProfileMode }
              : {}),
            ...(input.body.contextScopeType !== undefined
              ? { contextScopeType: input.body.contextScopeType }
              : {}),
            ...(input.body.contextScopeId !== undefined
              ? { contextScopeId: input.body.contextScopeId ?? null }
              : {}),
            ...(input.body.agentId !== undefined
              ? { agentId: input.body.agentId ?? null }
              : {}),
            ...(input.body.projectId !== undefined
              ? { projectId: input.body.projectId ?? null }
              : {}),
            ...(input.body.issueId !== undefined
              ? { issueId: input.body.issueId ?? null }
              : {}),
            ...(input.body.approvalIssueId !== undefined
              ? { approvalIssueId: input.body.approvalIssueId ?? null }
              : {}),
            ...(input.body.authConfig !== undefined
              ? { authConfig: input.body.authConfig }
              : {}),
            ...(input.body.headerPolicy !== undefined
              ? { headerPolicy: input.body.headerPolicy }
              : {}),
            ...(input.body.metadataPolicy !== undefined
              ? { metadataPolicy: input.body.metadataPolicy }
              : {}),
            ...(input.body.onDemandToolsConfig !== undefined
              ? { onDemandToolsConfig: input.body.onDemandToolsConfig }
              : {}),
            ...(input.body.metadata !== undefined
              ? { metadata: input.body.metadata ?? {} }
              : {}),
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(toolMcpGateways.companyId, input.companyId),
              eq(toolMcpGateways.id, input.gatewayId),
            ),
          )
          .returning();
        if (input.body.profileId && input.body.profileId !== existing.profileId) {
          await tx
            .insert(toolProfileBindings)
            .values({
              companyId: input.companyId,
              profileId: input.body.profileId,
              targetType: "gateway",
              targetId: input.gatewayId,
              priority: 10,
              metadata: { source: "named_mcp_gateway" },
            })
            .onConflictDoNothing();
        }
        return updated;
      });
      if (input.managementContext) await logActivity(db, { companyId: input.companyId, ...input.managementContext.audit,
        action: "tool_gateway.updated", entityType: "tool_mcp_gateway", entityId: updated.id,
        details: { profileId: updated.profileId, status: updated.status } });
      return getGatewayWithTokens(input.companyId, updated.id);
    },

    async createNamedGatewayToken(input: NamedGatewayTokenInput): Promise<ToolMcpGatewayTokenCreated> {
      const { row, token } = await insertNamedGatewayToken(input, false);
      return { ...toGatewayToken(row), token };
    },

    /**
     * Saves an agent-created client token without a usable value. The value is
     * generated only when the responsible person reveals it, so the creating
     * agent never receives it in a tool result.
     */
    async createPendingRevealGatewayToken(input: NamedGatewayTokenInput): Promise<ToolMcpGatewayToken> {
      return toGatewayToken((await insertNamedGatewayToken(input, true)).row);
    },

    async revealNamedGatewayToken(input: {
      companyId: string;
      tokenId: string;
      userId: string;
    }): Promise<ToolMcpGatewayTokenCreated> {
      const [existing] = await db.select().from(toolMcpGatewayTokens).where(and(
        eq(toolMcpGatewayTokens.companyId, input.companyId),
        eq(toolMcpGatewayTokens.id, input.tokenId),
      )).limit(1);
      if (!existing) throw new ToolGatewayHttpError(404, "MCP gateway token not found", "gateway_token_not_found");
      if (!existing.pendingReveal) throw new ToolGatewayHttpError(409, "This token's value was already shown once. Issue a new token to get a new value.", "gateway_token_already_revealed");
      if (existing.revokedAt) throw new ToolGatewayHttpError(409, "This token was revoked before its value was revealed.", "gateway_token_revoked");
      if (existing.expiresAt && existing.expiresAt.getTime() <= Date.now()) {
        throw new ToolGatewayHttpError(409, "This token expired before its value was revealed. Create a new token instead.", "gateway_token_expired");
      }
      if (existing.responsibleUserId && existing.responsibleUserId !== input.userId) {
        throw new ToolGatewayHttpError(403, "Only the person this agent-created token acts for can reveal its value.", "gateway_token_reveal_requires_responsible_person");
      }
      const token = generateNamedGatewayToken(existing.id);
      const now = new Date();
      // Conditional on pendingReveal so concurrent reveals produce one value.
      // The value exists only in this response, so the reveal and its audit
      // entry commit together: a failed audit write leaves the token pending.
      const publications: ActivityPublication[] = [];
      const row = await db.transaction(async tx => {
        const [updated] = await tx.update(toolMcpGatewayTokens)
          .set({ tokenHash: hashGatewayToken(token), pendingReveal: false, updatedAt: now })
          .where(and(
            eq(toolMcpGatewayTokens.companyId, input.companyId),
            eq(toolMcpGatewayTokens.id, input.tokenId),
            eq(toolMcpGatewayTokens.pendingReveal, true),
            isNull(toolMcpGatewayTokens.revokedAt),
            or(isNull(toolMcpGatewayTokens.expiresAt), gt(toolMcpGatewayTokens.expiresAt, now)),
          ))
          .returning();
        if (!updated) throw new ToolGatewayHttpError(409, "This token's value was already shown once. Issue a new token to get a new value.", "gateway_token_already_revealed");
        await logActivity(tx as unknown as Db, { companyId: input.companyId, actorType: "user", actorId: input.userId,
          action: "tool_gateway.token_revealed", entityType: "tool_mcp_gateway", entityId: updated.gatewayId,
          details: { tokenId: updated.id } }, publications);
        return updated;
      });
      for (const publication of publications) publishActivity(publication);
      return { ...toGatewayToken(row), token };
    },


    async revokeNamedGatewayToken(input: {
      companyId: string;
      tokenId: string;
      revokedAt?: Date;
      managementContext?: ConnectionManagementContext;
    }): Promise<ToolMcpGatewayToken> {
      await input.managementContext?.reauthorize();
      const now = input.revokedAt ?? new Date();
      const [row] = await db
        .update(toolMcpGatewayTokens)
        .set({ revokedAt: now, updatedAt: now })
        .where(
          and(
            eq(toolMcpGatewayTokens.companyId, input.companyId),
            eq(toolMcpGatewayTokens.id, input.tokenId),
          ),
        )
        .returning();
      if (!row)
        throw new ToolGatewayHttpError(
          404,
          "MCP gateway token not found",
          "gateway_token_not_found",
        );
      if (input.managementContext) await logActivity(db, { companyId: input.companyId, ...input.managementContext.audit,
        action: "tool_gateway.token_revoked", entityType: "tool_mcp_gateway", entityId: row.gatewayId,
        details: { tokenId: row.id } });
      return toGatewayToken(row);
    },

    async initializeNamedGatewayProtocol(input: {
      gatewayId?: string | null;
      gatewayPublicId?: string | null;
      bearerToken: string;
      callerHeaders?: Record<string, string | string[] | undefined>;
    }): Promise<ToolGatewaySession> {
      return namedGatewaySessionFromBearer({
        gatewayId: input.gatewayId ?? null,
        gatewayPublicId: input.gatewayPublicId ?? null,
        bearerToken: input.bearerToken,
        protocolMethod: "initialize",
        callerHeaders: input.callerHeaders,
      });
    },

    async listToolsForNamedGateway(input: {
      gatewayId?: string | null;
      gatewayPublicId?: string | null;
      bearerToken: string;
      callerHeaders?: Record<string, string | string[] | undefined>;
      signal?: AbortSignal;
      /** Exact gateway operation names from a pinned assigned-tool search. */
      candidateToolNames?: readonly string[];
      /**
       * The candidates' own connection ids, from the pinned catalog. A hint
       * that narrows catalog reads; it never widens what the listing returns.
       */
      candidateConnectionIds?: readonly string[];
    }): Promise<ToolGatewayDescriptor[]> {
      input.signal?.throwIfAborted();
      const session = await measureRunPhase("connectors.discovery.auth", async () => {
        const resolved = await namedGatewaySessionFromBearer({
          gatewayId: input.gatewayId ?? null,
          gatewayPublicId: input.gatewayPublicId ?? null,
          bearerToken: input.bearerToken,
          protocolMethod: "tools/list",
          callerHeaders: input.callerHeaders,
        });
        await assertGatewayTokenAction(resolved, "tools/list");
        return resolved;
      });
      const candidateToolNames = input.candidateToolNames && new Set(input.candidateToolNames);
      const tools = candidateToolNames?.size === 0 ? [] : await listToolsForContext(session, input.signal, candidateToolNames,
        input.candidateConnectionIds && new Set(input.candidateConnectionIds));
      await measureRunPhase("connectors.discovery.audit", () => writeAudit({
        session,
        companyId: session.companyId,
        agentId: session.agentId,
        runId: session.runId,
        issueId: session.issueId,
        action: "tool_gateway.discovery",
        details: {
          decision: "allow",
          reasonCode: "named_gateway_discovery_filtered",
          ...(candidateToolNames && { candidateToolCount: candidateToolNames.size }),
          visibleToolCount: tools.length,
          visibleToolsHash: createHash("sha256").update(JSON.stringify(tools.map((tool: any) => tool.name).sort())).digest("hex"),
        },
      }));
      return tools;
    },

    async validateNamedGatewayToken(input: {
      gatewayId?: string | null;
      gatewayPublicId?: string | null;
      bearerToken: string;
      expectedAssignmentDigest: string;
      callerHeaders?: Record<string, string | string[] | undefined>;
      signal?: AbortSignal;
    }): Promise<boolean> {
      input.signal?.throwIfAborted();
      const session = await measureRunPhase("connectors.discovery.auth", async () => {
        const resolved = await namedGatewaySessionFromBearer({
          gatewayId: input.gatewayId ?? null,
          gatewayPublicId: input.gatewayPublicId ?? null,
          bearerToken: input.bearerToken,
          protocolMethod: "tools/list",
          callerHeaders: input.callerHeaders,
        });
        await assertGatewayTokenAction(resolved, "tools/list");
        return resolved;
      });
      const expectedDigest = input.expectedAssignmentDigest?.trim();
      if (!expectedDigest || !input.gatewayPublicId) {
        return false;
      }
      const [gw] = await db
        .select({ metadata: toolMcpGateways.metadata })
        .from(toolMcpGateways)
        .where(and(
          eq(toolMcpGateways.companyId, session.companyId),
          eq(toolMcpGateways.gatewayPublicId, input.gatewayPublicId),
        ))
        .limit(1);
      return gw?.metadata?.nativeRuntimeAssignmentDigest === expectedDigest;
    },

    async executeContextForNamedGateway(input: {
      gatewayId?: string | null;
      gatewayPublicId?: string | null;
      bearerToken: string;
      method:
        "resources/list" | "resources/read" | "prompts/list" | "prompts/get";
      params?: Record<string, unknown>;
      callerHeaders?: Record<string, string | string[] | undefined>;
      signal?: AbortSignal;
    }): Promise<Record<string, unknown>> {
      return namedGatewayContextProtocol(input);
    },
  };
}
