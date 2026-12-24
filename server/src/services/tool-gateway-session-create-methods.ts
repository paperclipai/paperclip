import type { Db } from "@paperclipai/db";
import { notifyDeliveryWork, DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { randomUUID } from "node:crypto";
import { toolGatewaySessions } from "@paperclipai/db";
import { type LogActivityInput } from "./activity-log.js";
import { generateGatewayToken, hashGatewayToken, sessionTtlMs, type ToolGatewaySession } from "./tool-gateway-helpers.js";
import type { createGatewaySessionAttribution } from "./tool-gateway-session-attribution.js";

type Ctx = {
  assertAgentInCompany: (...args: any[]) => Promise<any>;
  db: Db;
  resolveRunContext: (...args: any[]) => Promise<any>;
  sessionAttribution: ReturnType<typeof createGatewaySessionAttribution>;
  writeAudit: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createToolGatewaySessionCreateMethods(ctx: Ctx) {
  const { assertAgentInCompany, db, resolveRunContext, sessionAttribution, writeAudit } = ctx;
  return {
    async createSession(input: {
      companyId: string;
      agentId: string;
      runId: string;
      issueId?: string | null;
      projectId?: string | null;
      ttlMs?: number;
      actorType?: LogActivityInput["actorType"];
      actorId?: string;
      createdByUserId?: string | null;
    }): Promise<ToolGatewaySession> {
      const [agentCheck, runContextResult] = await Promise.allSettled([
        assertAgentInCompany(input.companyId, input.agentId),
        resolveRunContext(input),
      ]);
      if (agentCheck.status === "rejected") throw agentCheck.reason;
      if (runContextResult.status === "rejected") throw runContextResult.reason;
      const {
        issueId,
        projectId,
        responsibleUserId = null,
        runExecutionPolicy = null,
        issueExecutionPolicy = null,
        projectExecutionWorkspacePolicy = null,
      } = runContextResult.value;
      const now = new Date();
      const sessionId = randomUUID();
      const token = generateGatewayToken(sessionId);
      const session: ToolGatewaySession = {
        id: sessionId,
        token,
        companyId: input.companyId,
        agentId: input.agentId,
        runId: input.runId,
        issueId,
        projectId,
        createdByUserId: input.createdByUserId ?? null,
        responsibleUserId,
        createdAt: now,
        expiresAt: new Date(now.getTime() + sessionTtlMs(input.ttlMs)),
      };
      sessionAttribution.recordAuthentication(
        session,
        {
          agent: { companyId: input.companyId, agentId: input.agentId, permissions: agentCheck.value.permissions },
          run: {
            id: input.runId,
            companyId: input.companyId,
            agentId: input.agentId,
            issueId,
            projectId,
            routineId: null,
            executionPolicy: runExecutionPolicy,
          },
          ...(issueId ? { issue: { id: issueId, companyId: input.companyId, projectId, executionPolicy: issueExecutionPolicy } } : {}),
          ...(projectId ? { project: { id: projectId, companyId: input.companyId, executionWorkspacePolicy: projectExecutionWorkspacePolicy } } : {}),
        },
        responsibleUserId,
      );

      await db.transaction(async tx => {
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.gatewayCredentialExpiry);
        await tx.insert(toolGatewaySessions).values({
          id: session.id,
          companyId: session.companyId,
          agentId: input.agentId,
          runId: input.runId,
          issueId: session.issueId,
          projectId: session.projectId,
          createdByUserId: session.createdByUserId,
          tokenHash: hashGatewayToken(token),
          expiresAt: session.expiresAt,
          createdAt: session.createdAt,
          updatedAt: session.createdAt,
        } as any);
      });

      await writeAudit({
        session,
        companyId: session.companyId,
        agentId: session.agentId,
        runId: session.runId,
        issueId: session.issueId,
        actorType: input.actorType,
        actorId: input.actorId,
        action: "tool_gateway.session_created",
        details: {
          decision: "allow",
          reasonCode: "session_created",
          expiresAt: session.expiresAt.toISOString(),
        },
      });

      return session;
    },
  };
}
