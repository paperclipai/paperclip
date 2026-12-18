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
  let session: ReturnType<typeof gateway.createSession> | undefined;
  let closed = false;

  async function authenticate() {
    if (closed) throw new Error("run_tool_session_closed");
    const current = session ??= gateway.createSession({ ...scope, ttlMs: 60 * 60_000 });
    const { token } = await current.catch(error => {
      if (session === current) session = undefined;
      throw error;
    });
    if (closed) throw new Error("run_tool_session_closed");
    return { ...scope, sessionToken: token };
  }

  return {
    authenticate,
    close() {
      if (closed) return;
      closed = true;
      // The normal run cleanup also expires credentials after a server crash.
      void session?.then(({ id }) => gateway.revokeSession({
        companyId, sessionId: id, agentScope: { agentId, runId },
      })).catch(() => logger.warn({ runId }, "Unable to close the app tool session before expiry"));
    },
    async select(budget: RunCatalogBudget, reserved: Selection["reserved"]) {
      const byDefinition = new Map<object, Action>();
      const definitions = await selectRunnerDirectTools({
        ...budget, reserved,
        async *authorizedCandidates(limit) {
          const candidates = await readDirectToolCandidates(db, { companyId, agentId, limit });
          if (!candidates.length) return;
          const auth = await authenticate();
          for (let i = 0; i < candidates.length; i += 20) {
            const batch = candidates.slice(i, i + 20);
            const resolved = await gateway.resolveRunTools({
              ...auth, catalogEntryIds: batch.map(c => c.catalogEntryId),
            });
            const entries = new Map(resolved.map(action => [action.catalogEntryId, action]));
            for (const candidate of batch) {
              const action = entries.get(candidate.catalogEntryId);
              if (!action || action.connectionId !== candidate.connectionId) {
                yield null;
                continue;
              }
              const definition = {
                name: assignedToolName(action.name),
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
