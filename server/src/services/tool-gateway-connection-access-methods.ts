import type { Db } from "@paperclipai/db";
import { type McpSkillRow } from "./mcp-skills.js";
import { measureRunPhase } from "./execution-preparation-timing.js";
import { composeConnectionInstructions } from "./connection-instructions.js";
import { isBrowserUseConnection } from "./browser-use-client.js";
import { githubGuestBotConnectionForSession } from "./chat-github-tools.js";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { issues, toolConnections, toolInvocations } from "@paperclipai/db";
import type { AgentToolDescriptor } from "./plugin-tool-dispatcher.js";
import { type ToolAccessDecision, type ToolAccessDecisionInput } from "@paperclipai/shared";
import type { ToolGatewayDescriptor, ToolGatewaySession } from "./tool-gateway-helpers.js";
import type { mcpSkillsService } from "./mcp-skills.js";
import { DEFAULT_SESSION_TTL_MS, ToolGatewayHttpError, deduplicateToolDescriptors } from "./tool-gateway-helpers.js";

type Ctx = {
  MCP_SKILL_LOAD_BUDGET_MS: any;
  agentRunSession: (...args: any[]) => Promise<any>;
  approvedMcpSkillConnections: (...args: any[]) => Promise<any>;
  assertAgentInCompany: (...args: any[]) => Promise<any>;
  connectedMcpToolsForCompany: (...args: any[]) => Promise<any>;
  connectedMcpToolsForConnection: (
    companyId: string,
    connectionId: string,
    upstreamToolName?: string | null,
  ) => Promise<ToolGatewayDescriptor[]>;
  db: Db;
  decideToolsForListing: <T extends ToolGatewayDescriptor>(
    tools: readonly T[],
    inputForTool: (tool: T) => ToolAccessDecisionInput,
    cache?: any,
    signal?: AbortSignal,
  ) => Promise<Array<{ tool: T; decision: ToolAccessDecision }>>;
  legacyPluginToolKeys: (...args: any[]) => Promise<any>;
  legacyToolPluginKey: (...args: any[]) => any;
  mcpSkills: ReturnType<typeof mcpSkillsService>;
  options: any;
  pluginTools: (...args: any[]) => any;
  policyInputForAgentTool: (input: any) => ToolAccessDecisionInput;
  policyInputForTool: (...args: any[]) => any;
  policyService: any;
  readVerifiedMcpSkillFile: (...args: any[]) => Promise<any>;
  resolveConnectionGrant: (...args: any[]) => Promise<any>;
  summarizeAccessLastChange: (...args: any[]) => Promise<any>;
  usableConnectionsForAgent: (...args: any[]) => Promise<any>;
} & Record<string, any>;

export function createToolGatewayConnectionAccessMethods(ctx: Ctx) {
  const { MCP_SKILL_LOAD_BUDGET_MS, agentRunSession, approvedMcpSkillConnections, assertAgentInCompany, connectedMcpToolsForCompany, connectedMcpToolsForConnection, db, decideToolsForListing, legacyPluginToolKeys, legacyToolPluginKey, mcpSkills, options, pluginTools, policyInputForAgentTool, policyInputForTool, policyService, readVerifiedMcpSkillFile, resolveConnectionGrant, summarizeAccessLastChange, usableConnectionsForAgent } = ctx;
  return {
    async listPluginToolsForAgent(input: {
      companyId: string;
      agentId: string;
    }): Promise<AgentToolDescriptor[]> {
      await assertAgentInCompany(input.companyId, input.agentId);
      const allowed = await legacyPluginToolKeys(input.companyId, input.agentId);
      const decisions = await decideToolsForListing(pluginTools().filter((tool: any) => allowed.has(legacyToolPluginKey(tool) ?? "")), (tool: any) =>
        policyInputForAgentTool({
          companyId: input.companyId,
          agentId: input.agentId,
          tool,
        }),
      );
      const visibleTools = decisions
        .filter(
          ({ decision }: any) =>
            decision.allowed || decision.decision === "require_approval",
        )
        .map(({ tool }: any) => tool);
      return deduplicateToolDescriptors(visibleTools)
        .map((tool) => {
          const {
            providerType: _providerType,
            risk: _risk,
            ...descriptor
          } = tool;
          return descriptor;
        });
    },

    async browserUseSessionAuthorized(binding: { companyId: string; agentId: string; runId: string; issueId: string; connectionId: string; grantId: string; invocationId: string }) {
      const [connection] = await db.select().from(toolConnections).where(and(eq(toolConnections.companyId, binding.companyId), eq(toolConnections.id, binding.connectionId)));
      const [invocation] = await db.select().from(toolInvocations).where(and(eq(toolInvocations.companyId, binding.companyId), eq(toolInvocations.id, binding.invocationId)));
      if (!connection || !invocation || !connection.enabled || connection.status !== "active") return false;
      const [issue] = await db.select({ projectId: issues.projectId }).from(issues).where(and(eq(issues.companyId, binding.companyId), eq(issues.id, binding.issueId)));
      const session: ToolGatewaySession = { ...binding, id: randomUUID(), token: "", projectId: issue?.projectId ?? null, createdAt: new Date(), expiresAt: new Date(Date.now() + 60000) };
      try {
        const grant = await resolveConnectionGrant(session, connection, false);
        if (grant.id !== binding.grantId) return false;
        const tool = (await connectedMcpToolsForConnection(binding.companyId, binding.connectionId)).find((t: any) => t.name === invocation.toolName);
        if (!tool) return false;
        const decision = await policyService.decide(policyInputForTool({ session, tool, consumeRateLimit: false }));
        return decision.allowed || decision.decision === "require_approval";
      } catch { return false; }
    },

    /** Standing instructions use exactly the same authorization as tool discovery. */
    async resolveConnectionInstructionsForRun(binding: {
      companyId: string;
      agentId: string;
      runId: string;
      prewarmContext?: { responsibleUserId: string | null };
    }) {
      const candidates = await db.select().from(toolConnections).where(and(
        eq(toolConnections.companyId, binding.companyId), eq(toolConnections.enabled, true),
        eq(toolConnections.status, "active"), sql`${toolConnections.agentInstructions}->>'enabled' = 'true'`,
      ));
      if (!candidates.length) return null;
      const session = await agentRunSession(binding);
      const sources = await usableConnectionsForAgent(session, candidates);
      return composeConnectionInstructions(sources);
    },

    /**
     * MCP Skills: approved skills of the connections this agent can use, each
     * with its verified SKILL.md. A skill that cannot be loaded now is left out
     * with a reason; it never blocks the run. Runs in a company without an
     * approved MCP skill cost one indexed read.
     */
    async resolveConnectionSkillsForRun(
      binding: {
        companyId: string;
        agentId: string;
        runId: string;
        prewarmContext?: { responsibleUserId: string | null };
      },
      options: { budgetMs?: number } = {},
    ) {
      const loaded: Array<{ skill: McpSkillRow; appName: string; markdown: string }> = [];
      const skipped: Array<{ skillName: string; appName: string; reason: string }> = [];
      if (!(await mcpSkills.hasApproved(binding.companyId))) return { loaded, skipped };
      // The whole optional step shares one deadline: a slow database or app
      // must not hold the run back. Reads still in flight at the deadline
      // finish in the background and fill the cache for later runs.
      const budgetMs = options.budgetMs ?? MCP_SKILL_LOAD_BUDGET_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), budgetMs); });
      try {
        const prepare = (async () => {
          const candidates = await approvedMcpSkillConnections(binding.companyId);
          if (!candidates.length) return null;
          const session = await agentRunSession(binding);
          const usable = (await usableConnectionsForAgent(session, candidates)).map((source: any) => source.connection);
          const skills = await mcpSkills.approvedForConnections(binding.companyId, usable.map((connection: any) => connection.id));
          return { session, skills, byId: new Map(usable.map((connection: any) => [connection.id, connection])) };
        })();
        prepare.catch(() => undefined);
        const prepared = await Promise.race([prepare, deadline]);
        if (prepared === "late") {
          skipped.push({ skillName: "", appName: "", reason: "Skills from connected apps took too long to prepare." });
          return { loaded, skipped };
        }
        if (!prepared) return { loaded, skipped };
        const { session, skills, byId } = prepared;
        await Promise.all(skills.map(async (skill) => {
          const connection: any = byId.get(skill.connectionId)!;
          const read = readVerifiedMcpSkillFile(session, connection, skill, "SKILL.md");
          read.catch(() => undefined);
          try {
            const bytes = await Promise.race([read, deadline]);
            if (bytes === "late") {
              skipped.push({ skillName: skill.name, appName: connection.name, reason: "The app took too long to answer." });
              return;
            }
            loaded.push({ skill, appName: connection.name, markdown: bytes.toString("utf8") });
          } catch (error) {
            skipped.push({ skillName: skill.name, appName: connection.name,
              reason: error instanceof ToolGatewayHttpError ? error.message : "The app could not be reached." });
          }
        }));
      } finally {
        clearTimeout(timer);
      }
      loaded.sort((a, b) => a.skill.id.localeCompare(b.skill.id));
      return { loaded, skipped };
    },

    /**
     * MCP Skills: one supporting file of an approved skill, for an agent in an
     * active run. The file must be listed in the approved manifest, and the
     * read goes only to the skill's own connection.
     */
    async readConnectionSkillFile(input: { companyId: string; agentId: string; runId: string; skillId: string; path: string }) {
      const skill = await mcpSkills.get(input.companyId, input.skillId).catch(() => null);
      if (!skill || skill.status !== "approved" || skill.approvedManifestDigest !== skill.manifestDigest) {
        throw new ToolGatewayHttpError(404, "Skill not found", "mcp_skill_not_found");
      }
      const [connection] = await approvedMcpSkillConnections(input.companyId, skill.connectionId);
      if (!connection) throw new ToolGatewayHttpError(404, "Skill not found", "mcp_skill_not_found");
      const session = await agentRunSession(input);
      if (!(await usableConnectionsForAgent(session, [connection])).length) {
        throw new ToolGatewayHttpError(404, "Skill not found", "mcp_skill_not_found");
      }
      return readVerifiedMcpSkillFile(session, connection, skill, input.path);
    },

    /**
     * MCP Skills: the SKILL.md of any listed skill, for a board member to read
     * before deciding. It is read with the viewer's own access, verified like
     * any other read, and never counts as loading the skill.
     */
    async readConnectionSkillForReview(input: { companyId: string; userId: string; skillId: string }) {
      const skill = await mcpSkills.get(input.companyId, input.skillId);
      if (!skill.manifest) throw new ToolGatewayHttpError(409, "This skill's content can't be checked, so it can't be shown.", "mcp_skill_not_verifiable");
      const [connection] = await db.select().from(toolConnections)
        .where(and(eq(toolConnections.id, skill.connectionId), eq(toolConnections.companyId, input.companyId))).limit(1);
      if (!connection) throw new ToolGatewayHttpError(404, "Skill not found", "mcp_skill_not_found");
      const session: ToolGatewaySession = {
        id: "mcp-skill-review", token: "mcp-skill-review", companyId: input.companyId, agentId: null, runId: null,
        issueId: null, projectId: null, actorType: "user", actorId: input.userId, responsibleUserId: input.userId,
        createdAt: new Date(), expiresAt: new Date(Date.now() + DEFAULT_SESSION_TTL_MS),
      };
      try {
        await resolveConnectionGrant(session, connection, false);
      } catch {
        throw new ToolGatewayHttpError(404, "Skill not found", "mcp_skill_not_accessible");
      }
      const bytes = await readVerifiedMcpSkillFile(session, connection, skill, "SKILL.md");
      // The digest the content was verified against, so the board approves what it read.
      return { markdown: bytes.toString("utf8"), manifestDigest: skill.manifestDigest! };
    },

    async browserUseResources(binding: { companyId: string; agentId: string; runId?: string; issueId?: string }) {
      if (!binding.runId || !binding.issueId) return [];
      const connections = await measureRunPhase("connectors.browser_use.connection", () => db.select({ id: toolConnections.id }).from(toolConnections).where(and(
        eq(toolConnections.companyId, binding.companyId), eq(toolConnections.transport, "rest_api"),
        eq(toolConnections.enabled, true), eq(toolConnections.status, "active"),
        sql`${toolConnections.config}->>'sourceTemplateKey' = 'browser-use-cloud'`,
      )).orderBy(toolConnections.name, toolConnections.id));
      if (!connections.length) return [];
      const session: ToolGatewaySession = { ...binding, runId: binding.runId, issueId: binding.issueId, id: randomUUID(), token: "", projectId: null, createdAt: new Date(), expiresAt: new Date(Date.now() + 60000) };
      await assertAgentInCompany(binding.companyId, binding.agentId);
      if (await githubGuestBotConnectionForSession(db, session)) return [];
      const tools = await measureRunPhase("connectors.browser_use.catalog", async () => {
        const candidates = await connectedMcpToolsForCompany(binding.companyId, { connectionIds: new Set(connections.map(connection => connection.id)) });
        const decisions = await decideToolsForListing(candidates, (tool: any) => policyInputForTool({ session, tool }));
        return decisions.filter(({ decision }: any) => decision.allowed || decision.decision === "require_approval").map(({ tool }: any) => tool);
      });
      const visible = new Set(tools.map((tool: any) => tool.connectionId));
      const resources: Array<{ id: string; label: string; connectionId: string }> = [];
      for (const candidate of connections) {
        if (!visible.has(candidate.id)) continue;
        const [connection] = await measureRunPhase("connectors.browser_use.connection", () => db.select().from(toolConnections).where(and(
          eq(toolConnections.companyId, binding.companyId), eq(toolConnections.id, candidate.id),
          eq(toolConnections.enabled, true), eq(toolConnections.status, "active"),
        )));
        if (!connection || !isBrowserUseConnection(connection)) continue;
        try { await measureRunPhase("connectors.browser_use.grant", () => resolveConnectionGrant(session, connection, false)); resources.push({ id: connection.id, connectionId: connection.id, label: "Browser Use Cloud" }); } catch { /* Unavailable grants do not contribute a runtime skill. */ }
      }
      return resources;
    },

    async summarizeConnectionAccessForAgent(input: {
      companyId: string;
      connectionId: string;
      agentId: string;
      heartbeatRunId?: string | null;
      issueId?: string | null;
      projectId?: string | null;
      signal?: AbortSignal;
    }) {
      input.signal?.throwIfAborted();
      await assertAgentInCompany(input.companyId, input.agentId);
      input.signal?.throwIfAborted();
      const tools = await connectedMcpToolsForConnection(
        input.companyId,
        input.connectionId,
      );
      input.signal?.throwIfAborted();
      const decisions = (
        await decideToolsForListing(tools, (tool: any) =>
          policyInputForAgentTool({
            companyId: input.companyId,
            agentId: input.agentId,
            heartbeatRunId: input.heartbeatRunId,
            issueId: input.issueId,
            projectId: input.projectId,
            tool,
          }),
          undefined,
          input.signal,
        )
      ).map(({ tool, decision }: any) => {
        const testDecision =
          decision.decision === "require_approval"
            ? "ask_first"
            : decision.allowed
              ? "allowed"
              : "off";
        return {
          toolName: tool.upstreamToolName ?? tool.name,
          gatewayToolName: tool.name,
          displayName: tool.displayName,
          risk: tool.risk,
          decision: testDecision,
          reasonCode: decision.reasonCode,
          matchedPolicyIds: decision.matchedPolicyIds,
          effectiveProfileIds: decision.effectiveProfileIds,
        };
      });
      const lastChange = await summarizeAccessLastChange({
        companyId: input.companyId,
        connectionId: input.connectionId,
        agentId: input.agentId,
        policyIds: [
          ...new Set(
            decisions.flatMap((decision: any) => decision.matchedPolicyIds),
          ),
        ],
        profileIds: [
          ...new Set(
            decisions.flatMap((decision: any) => decision.effectiveProfileIds),
          ),
        ],
      });
      return {
        connectionId: input.connectionId,
        toolCount: decisions.length,
        allowedCount: decisions.filter(
          (decision: any) => decision.decision === "allowed",
        ).length,
        askFirstCount: decisions.filter(
          (decision: any) => decision.decision === "ask_first",
        ).length,
        offCount: decisions.filter((decision: any) => decision.decision === "off")
          .length,
        lastChangedAt: lastChange.lastChangedAt,
        lastChangedByAgentId: lastChange.lastChangedByAgentId,
        lastChangedByName: lastChange.lastChangedByName,
        tools: decisions.map(
          ({ effectiveProfileIds: _effectiveProfileIds, ...tool }: any) => tool,
        ),
      };
    },
  };
}
