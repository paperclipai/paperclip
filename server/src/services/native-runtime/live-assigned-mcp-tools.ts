import { describeRunnerdNativeSessionBackend, nativeRunAttachReservedBytes, type NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { usesLiveApps } from "./app-tool-contract.js";
import type { Db } from "@paperclipai/db";
import { z } from "zod";
import { hashToolValue } from "../tool-content-guards.js";
import type { RunToolBinding, ToolGatewayService } from "../tool-gateway.js";
import { CALL_TOOL, SEARCH_TOOL, executeAssignedAction, getAssignedMcpGateway, type AssignedMcpTools } from "./assigned-mcp-tools.js";
import { buildLegacyDirectNameIndex, legacyDirectAppToolName, resolveDirectToolName } from "./assigned-tool-name.js";
import { runAppCatalog, type RunCatalogBudget } from "./run-app-catalog.js";

const reference = z.string().min(1).max(4096);
const cursorGuidance = "Omit cursor on the first page and with schemaTool. Only pass a non-empty nextCursor as cursor for the same query, even after an empty page. Stop when nextCursor is null or absent.";
const search = z.strictObject({
  query: z.string().max(200),
  cursor: z.string().min(1, cursorGuidance).max(32768).describe(cursorGuidance).optional(),
  limit: z.number().int().min(1).max(20).optional(),
  schemaTool: reference.optional(),
  schemaOffset: z.number().int().nonnegative().optional(),
});
const invoke = z.strictObject({
  name: z.string().min(1),
  ref: reference,
  arguments: z.record(z.string(), z.unknown()),
});
const wrappers = [
  {
    name: SEARCH_TOOL,
    description: `Find additional connected app actions by app or action, including actions omitted from the initial list. Empty query browses. ${cursorGuidance} For inputSchemaRef, pass it as schemaTool with an empty query and follow nextSchemaOffset as schemaOffset. Join schemaJson chunks and parse JSON.`,
    inputSchema: z.toJSONSchema(search, { target: "draft-7" }),
  },
  {
    name: CALL_TOOL,
    description: "Run a connected app action with its returned name, ref and arguments matching inputSchema. The same permissions and approvals apply as for a direct call.",
    inputSchema: z.toJSONSchema(invoke, { target: "draft-7" }),
  },
];

export async function liveAppsForExecution(db: Db, execution: NativeExecutionInput) {
  if (!usesLiveApps(execution) || !("runtimeContext" in execution) ||
      execution.provider.kind === "grok_bot" || execution.provider.kind === "claude_duet" || execution.provider.kind === "muse" ||
      execution.task.workMode === "skill_test" || ("homeMode" in execution && execution.homeMode === "preconfigured")) return;
  const { capabilities } = await describeRunnerdNativeSessionBackend(execution);
  const { companyId, agentId, issueId, runId } = execution.binding;
  return createLiveAssignedMcpTools({
    db, binding: { companyId, agentId, issueId, runId },
    gateway: getAssignedMcpGateway(db),
    deliveredInstructions: execution.runtimeContext.connectionInstructions?.text,
    budget: { toolCatalog: capabilities.toolCatalog, reservedRunAttachBytes: nativeRunAttachReservedBytes(execution) },
  });
}

// attachRun retains the provider's original declarations. Check them before
// accepting a warm process, even when it will bypass the fast attach path.
export function warmAppCatalog() {
  let prepared: AssignedMcpTools | undefined;
  let disposed = false;
  return {
    async matches(previous: AssignedMcpTools | undefined, next: AssignedMcpTools | undefined) {
      let kept = false;
      try {
        if (disposed || !previous?.reservedDefinitions || !next?.prepareDirectTools) return false;
        await next.prepareDirectTools(previous.reservedDefinitions);
        if (disposed) return false;
        prepared?.close?.();
        prepared = next;
        kept = true;
        return Boolean(next.catalogDigest && next.catalogDigest === previous.catalogDigest);
      } finally {
        if (!kept) next?.close?.();
      }
    },
    take() {
      const tools = prepared;
      prepared = undefined;
      return tools;
    },
    [Symbol.dispose]() {
      disposed = true;
      prepared?.close?.();
      prepared = undefined;
    },
  };
}

export function createLiveAssignedMcpTools(input: {
  db: Db;
  binding: RunToolBinding;
  gateway: ToolGatewayService;
  deliveredInstructions?: string;
  budget: RunCatalogBudget;
}): AssignedMcpTools {
  const { gateway, binding, budget, deliveredInstructions } = input;
  const catalog = runAppCatalog(input.db, gateway, binding);
  const onDemand = budget.toolCatalog?.appToolDelivery === "deferred";
  let selected: Awaited<ReturnType<typeof catalog.select>> | undefined;
  let deferred = false;
  let reservedDefinitions: AssignedMcpTools["reservedDefinitions"];
  let reservedDigest: string | undefined;
  const directRefs = new Map<string, string>();
  let legacyDirectNames = new Map<string, string | null>();
  const resolveDirectName = (name: string) =>
    resolveDirectToolName(name, directRefs, legacyDirectNames);
  const isReadOnlyTool = (call: { tool: string }) => {
    if (call.tool === SEARCH_TOOL) return true;
    const resolved = resolveDirectName(call.tool);
    return resolved ? selected?.actions.get(resolved)?.risk === "read" : false;
  };

  return {
    hasCustomByteBudget: budget.toolCatalog?.maxBytes != null || budget.toolCatalog?.bridge != null,
    async discoverDirectTools() {
      if (!deferred) await catalog.discover(budget);
    },
    async prepareDirectTools(reserved) {
      if (deferred) return;
      const normalizedReserved = directRefs.size > 0
        ? reserved.filter(def => !(typeof def.name === "string" && directRefs.has(def.name)))
        : reserved;
      const nextReservedDigest = hashToolValue(normalizedReserved);
      if (selected && reservedDigest === nextReservedDigest) return;
      const nextSelected = await catalog.select(budget, normalizedReserved);
      if (deferred) return;
      reservedDefinitions = normalizedReserved;
      reservedDigest = nextReservedDigest;
      selected = nextSelected;
      directRefs.clear();
      for (const [name, action] of nextSelected.actions) directRefs.set(name, action.ref);
      legacyDirectNames = buildLegacyDirectNameIndex(
        nextSelected.actions,
        (action) => legacyDirectAppToolName(action.name, action.operationDigest),
      );
    },
    get reservedDefinitions() { return reservedDefinitions; },
    get directToolNames() { return [...directRefs.keys()]; },
    get catalogDigest() {
      const { reservedRunAttachBytes: _, ...stableBudget } = budget;
      // References are randomized and run-bound. Compare stable operation identities instead.
      return hashToolValue(["live.v1", stableBudget, deferred,
        [...(selected?.actions ?? [])].map(([name, t]) => [name, t.catalogEntryId, t.operationDigest])]);
    },
    deferDirectTools() {
      deferred = true;
      selected = undefined;
      reservedDigest = undefined;
      directRefs.clear();
      legacyDirectNames = new Map();
    },
    definitions() {
      return [...structuredClone(wrappers), ...(selected?.definitions ?? [])];
    },
    has(name) { return name === CALL_TOOL || name === SEARCH_TOOL || Boolean(resolveDirectName(name)); },
    isReadOnlyTool,
    async isReadOnlyCall(call) {
      if (call.tool !== CALL_TOOL) return isReadOnlyTool(call);
      const parsed = invoke.safeParse(call.arguments);
      return parsed.success && gateway.isRunToolReadOnly({ ...await catalog.authenticate(), ref: parsed.data.ref });
    },
    async execute(call) {
      if (call.tool === SEARCH_TOOL) {
        const { query, cursor, limit, schemaTool, schemaOffset } = search.parse(call.arguments);
        if (schemaTool !== undefined) {
          if (query) throw new Error('assigned_mcp_tool_invalid_arguments: With schemaTool, set query to "".');
          if (cursor !== undefined) throw new Error("assigned_mcp_tool_invalid_arguments: With schemaTool, omit cursor.");
          if (limit !== undefined) throw new Error("assigned_mcp_tool_invalid_arguments: With schemaTool, omit limit.");
          return gateway.readRunToolSchema({
            ...await catalog.authenticate(), ref: schemaTool, schemaOffset: schemaOffset ?? 0,
            maxCharacters: onDemand ? 16 * 1024 : undefined,
          });
        }
        if (schemaOffset !== undefined) {
          throw new Error("assigned_mcp_tool_invalid_arguments: schemaOffset requires schemaTool. Omit schemaOffset to search.");
        }
        return gateway.searchRunTools({
          ...await catalog.authenticate(), query, cursor, limit, directToolRefs: directRefs,
          maxBytes: onDemand ? 32 * 1024 : undefined,
        });
      }
      const wrapped = call.tool === CALL_TOOL ? invoke.parse(call.arguments) : null;
      const directName = resolveDirectName(wrapped?.name ?? call.tool);
      const direct = directName ? selected?.actions.get(directName) : undefined;
      const ref = wrapped?.ref ?? direct?.ref;
      if (!ref) throw new Error("assigned_mcp_tool_unknown");
      const { sessionToken } = await catalog.authenticate();
      let review = false;
      return executeAssignedAction(() => gateway.executeTool({
        sessionToken, tool: direct?.name ?? wrapped?.name, parameters: wrapped?.arguments ?? call.arguments,
        runTarget: {
          ...binding, ref, deliveredInstructions,
          onResolved(tool) {
            review = tool.providerType === "paperclip_github_chat" && tool.upstreamToolName === "submit_review";
          },
        },
      }), onDemand, () => review);
    },
    close: catalog.close,
  };
}
