import { directAppToolName } from "@paperclipai/shared";
import type { Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { selectRunnerDirectTools } from "../../vendor/paperclip-runner/index.js";
import { readDirectToolCandidates } from "../tool-access/profiles/direct-candidates.js";
import type { RunToolBinding, ToolGatewayService } from "../tool-gateway.js";
import { assignedToolName } from "./assigned-mcp-tools.js";

type Selection = Parameters<typeof selectRunnerDirectTools>[0];
type Action = Awaited<ReturnType<ToolGatewayService["resolveRunTools"]>>[number];
export type RunCatalogBudget = Pick<Selection, "toolCatalog" | "reservedRunAttachBytes" | "extraMcpServerCount">;

// The credential never enters the provider context. A run without direct actions
// only creates a gateway session if it actually searches for or calls an action.
export function runAppCatalog(db: Db, gateway: ToolGatewayService, binding: RunToolBinding) {
  const { companyId, agentId, issueId, runId } = binding;
  const scope = { companyId, agentId, issueId, runId };
  type Session = ReturnType<typeof gateway.createSession>;
  type DirectCandidate = Awaited<ReturnType<typeof readDirectToolCandidates>>[number];
  let session: Session | undefined;
  let renewAt = 0;
  let closed = false;
  let cachedCandidates: { limit: number; rows: DirectCandidate[]; exhausted: boolean } | undefined;
  const resolvedEntries = new Map<string, Action | null>();

  function retire(previous: Session) {
    void previous.then(({ id }) => gateway.revokeSession({
      companyId, sessionId: id, agentScope: { agentId, runId },
    })).catch(() => logger.warn({ runId }, "Unable to retire the app tool session before expiry"));
  }

  async function authenticate() {
    if (closed) throw new Error("run_tool_session_closed");
    if (session && Date.now() >= renewAt) {
      retire(session);
      session = undefined;
    }
    // Share one in-flight credential across simultaneous searches and calls.
    if (!session) {
      renewAt = Infinity;
      session = gateway.createSession({ ...scope, ttlMs: 60 * 60_000 });
    }
    const current = session;
    const { token, expiresAt } = await current.catch(error => {
      if (session === current) session = undefined;
      throw error;
    });
    if (closed) throw new Error("run_tool_session_closed");
    renewAt = expiresAt.getTime() - 30_000;
    return { ...scope, sessionToken: token };
  }

  const batchSize = 256; // Maximum number of IDs accepted by the gateway.

  async function readCandidates(limit: number) {
    if (cachedCandidates && (cachedCandidates.exhausted || cachedCandidates.limit >= limit)) {
      return cachedCandidates.rows.slice(0, limit);
    }
    const rows = await readDirectToolCandidates(db, { companyId, agentId, limit });
    if (!closed) cachedCandidates = { limit, rows, exhausted: rows.length < limit };
    return rows;
  }

  async function resolveBatch(batch: DirectCandidate[]) {
    const missingIds = batch
      .map(c => c.catalogEntryId)
      .filter(id => !resolvedEntries.has(id));
    if (missingIds.length > 0) {
      let resolved: Action[];
      if (
        !closed &&
        (!session || Date.now() >= renewAt) &&
        typeof gateway.createSessionAndResolveRunTools === "function"
      ) {
        if (session && Date.now() >= renewAt) {
          retire(session);
          session = undefined;
        }
        let resolveSession!: (value: Awaited<Session>) => void;
        let rejectSession!: (reason?: unknown) => void;
        const pendingSession = new Promise<Awaited<Session>>((resolve, reject) => {
          resolveSession = resolve;
          rejectSession = reject;
        });
        pendingSession.catch(() => {});
        renewAt = Infinity;
        session = pendingSession;
        let combined: Awaited<ReturnType<NonNullable<ToolGatewayService["createSessionAndResolveRunTools"]>>>;
        try {
          combined = await gateway.createSessionAndResolveRunTools({
            ...scope,
            ttlMs: 60 * 60_000,
            catalogEntryIds: missingIds,
          });
        } catch (error) {
          if (session === pendingSession) session = undefined;
          rejectSession(error);
          throw error;
        }
        resolveSession(combined.session);
        if (closed) throw new Error("run_tool_session_closed");
        renewAt = combined.session.expiresAt.getTime() - 30_000;
        resolved = combined.tools;
      } else {
        resolved = await gateway.resolveRunTools({
          ...await authenticate(), catalogEntryIds: missingIds,
        });
      }
      const entries = new Map(resolved.map(action => [action.catalogEntryId, action]));
      for (const id of missingIds) {
        if (!closed) resolvedEntries.set(id, entries.get(id) ?? null);
      }
    }
  }

  return {
    authenticate,
    close() {
      if (closed) return;
      closed = true;
      cachedCandidates = undefined;
      resolvedEntries.clear();
      if (session) retire(session);
    },
    async discover(budget: RunCatalogBudget) {
      // The workspace is still starting. Authorize at most one batch, without
      // building definitions or guessing how many slots the workspace needs.
      if (cachedCandidates || budget.toolCatalog?.appToolDelivery === "deferred") return;
      const limit = Math.min(batchSize, budget.toolCatalog?.maxOperations ?? batchSize);
      await resolveBatch(await readCandidates(limit));
    },
    async select(budget: RunCatalogBudget, reserved: Selection["reserved"]) {
      const byDefinition = new Map<object, Action>();
      const definitions = await selectRunnerDirectTools({
        ...budget, reserved,
        async *authorizedCandidates(limit) {
          const candidates = await readCandidates(limit);
          for (let i = 0; i < candidates.length; i += batchSize) {
            const batch = candidates.slice(i, i + batchSize);
            await resolveBatch(batch);
            for (const candidate of batch) {
              const action = resolvedEntries.get(candidate.catalogEntryId) ?? null;
              if (!action || action.connectionId !== candidate.connectionId) {
                yield null;
                continue;
              }
              const definition = {
                name: directAppToolName(assignedToolName(action.name), action.operationDigest),
                description: `${action.displayName}: ${action.description}`,
                inputSchema: action.parametersSchema ?? { type: "object", properties: {} },
              };
              byDefinition.set(definition, action);
              yield definition;
            }
          }
        },
      });
      const actions = new Map(definitions.map(def => [def.name, byDefinition.get(def)!]));
      return { definitions, actions };
    },
  };
}
