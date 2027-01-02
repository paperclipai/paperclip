import type { NativeToolCatalog } from "../contracts/types.js";
import {
  PRP_BLOCK_TOOL_NAME,
  PRP_COMPLETION_TOOL_NAME,
} from "../contracts/completion-result.js";
import { PAPERCLIP_SEMANTIC_ACTION_CATALOG } from "../catalog/semantic-action-catalog.js";

export const TOOL_LIST_BUDGET_DIAGNOSTIC_SCHEMA = "paperclip.runner.tool-list-budget/v1" as const;

export interface RunnerToolListBudget {
  /** Maximum estimated client-side declaration bytes for `tools/list`. */
  maxBytes: number;
  /** Fixed per-tool wrapper overhead added by the MCP client (default 0). */
  perToolOverheadBytes?: number;
}

/**
 * Antigravity CLI (`agy`) adds ~360 B of server-prefix + `toolSummary` wrapper
 * metadata to every MCP tool and packs declarations smallest-first under a
 * ~90 KB global cap across all MCP servers, silently evicting the largest tools
 * (`paperclip_finish`, `paperclip_block`, `request_human_input`) when a
 * connector-heavy catalog overflows. Keeping estimated declarations <= 82 KB
 * leaves safe headroom so `agy` never triggers smallest-first eviction.
 */
export const ANTIGRAVITY_MCP_TOOL_LIST_BUDGET: Readonly<Required<RunnerToolListBudget>> = {
  maxBytes: 82_000,
  perToolOverheadBytes: 380,
};

/** Reserve deducted from the bridge budget per external MCP server attached to the same `agy` session. */
export const ANTIGRAVITY_EXTRA_MCP_SERVER_RESERVE_BYTES = 16_000;

/** Floor for the bridge budget so lifecycle and essential coordination tools always fit. */
export const ANTIGRAVITY_MIN_BRIDGE_TOOL_LIST_BYTES = 20_000;

export const ANTIGRAVITY_BRIDGE_BUDGET = Object.freeze({
  ...ANTIGRAVITY_MCP_TOOL_LIST_BUDGET,
  extraServerReserveBytes: ANTIGRAVITY_EXTRA_MCP_SERVER_RESERVE_BYTES,
  minBytes: ANTIGRAVITY_MIN_BRIDGE_TOOL_LIST_BYTES,
});

export function antigravityBridgeToolListBudget(extraMcpServerCount = 0) {
  return bridgeToolListBudget(ANTIGRAVITY_BRIDGE_BUDGET, extraMcpServerCount);
}

export function bridgeToolListBudget(
  budget: NonNullable<NativeToolCatalog["bridge"]>,
  extraMcpServerCount = 0,
): Readonly<Required<RunnerToolListBudget>> {
  const extraCount = Number.isFinite(extraMcpServerCount) && extraMcpServerCount > 0
    ? Math.floor(extraMcpServerCount)
    : 0;
  return {
    maxBytes: Math.max(budget.minBytes, budget.maxBytes - extraCount * budget.extraServerReserveBytes),
    perToolOverheadBytes: budget.perToolOverheadBytes,
  };
}

export interface BudgetableToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

const MANDATORY_LIFECYCLE_TOOL_NAMES = new Set<string>([
  PRP_COMPLETION_TOOL_NAME,
  PRP_BLOCK_TOOL_NAME,
]);

const HIGH_PRIORITY_CORE_TOOL_NAMES = new Set<string>([
  "request_human_input",
  "get_task_context",
  "get_task_history",
  "get_identity",
  "report_progress",
  "comment_on_task",
  "react_to_message",
  "set_chat_updates",
  "read_current_wake_comments",
  "paperclip_search_assigned_tools",
  "search_assigned_tools",
  "paperclip_call_assigned_tool",
  "call_assigned_tool",
  "read_tool_result",
  "connections_search",
  "connection_request",
  "search_api",
  "call_api",
  "search_skills",
  "load_skill",
  "register_deliverable",
  "set_task_monitor",
  "set_dependencies",
  "get_workspace",
  "list_workspaces",
  "select_workspace",
  "prepare_repository",
]);

const FIRST_PARTY_CORE_TOOL_NAMES = new Set<string>([
  ...PAPERCLIP_SEMANTIC_ACTION_CATALOG.map(action => action.operationId),
  "list_people",
  "get_task",
  "list_task_documents",
  "read_task_document",
  "write_task_document",
  "save_api_response",
  "list_assigned_skills",
  "read_assigned_skill",
  "list_chat_attachments",
  "reuse_chat_attachment",
  "read_chat_attachment",
  "download_artifact",
  "generate_image",
  "run_paperclip_script",
]);

function toolBudgetPriorityTier(toolName: string, canonicalizeName: (name: string) => string): 0 | 1 | 2 | 3 {
  const canonical = canonicalizeName(toolName);
  if (MANDATORY_LIFECYCLE_TOOL_NAMES.has(canonical)) return 0;
  if (HIGH_PRIORITY_CORE_TOOL_NAMES.has(canonical) || HIGH_PRIORITY_CORE_TOOL_NAMES.has(toolName)) return 1;
  if (FIRST_PARTY_CORE_TOOL_NAMES.has(canonical) || FIRST_PARTY_CORE_TOOL_NAMES.has(toolName)) return 2;
  return 3;
}

export function estimateToolListBytes(
  tools: readonly BudgetableToolDefinition[],
  perToolOverheadBytes = 0,
): number {
  const overhead = Number.isFinite(perToolOverheadBytes) && perToolOverheadBytes > 0
    ? perToolOverheadBytes
    : 0;
  return tools.reduce(
    (sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool), "utf8") + overhead,
    0,
  );
}

export function applyToolListBudget<T extends BudgetableToolDefinition>(
  tools: readonly T[],
  budget: RunnerToolListBudget | undefined,
  canonicalizeName: (name: string) => string,
  onDiagnostic?: (message: string) => void,
): T[] {
  if (!budget || !Number.isFinite(budget.maxBytes) || budget.maxBytes <= 0) return [...tools];
  const overhead = typeof budget.perToolOverheadBytes === "number" && Number.isFinite(budget.perToolOverheadBytes) && budget.perToolOverheadBytes > 0
    ? budget.perToolOverheadBytes
    : 0;
  const entries = tools.map((tool, index) => ({
    tool,
    index,
    tier: toolBudgetPriorityTier(tool.name, canonicalizeName),
    estimatedBytes: Buffer.byteLength(JSON.stringify(tool), "utf8") + overhead,
  }));
  const totalEstimatedBytes = entries.reduce((sum, entry) => sum + entry.estimatedBytes, 0);
  if (totalEstimatedBytes <= budget.maxBytes) return [...tools];

  const keptIndices = new Set<number>();
  let usedBytes = 0;

  // Tier 0 (paperclip_finish / paperclip_block) is always reserved first.
  for (const entry of entries) {
    if (entry.tier !== 0) continue;
    keptIndices.add(entry.index);
    usedBytes += entry.estimatedBytes;
  }
  for (const tier of [1, 2, 3] as const) {
    for (const entry of entries) {
      if (entry.tier !== tier) continue;
      if (usedBytes + entry.estimatedBytes > budget.maxBytes) continue;
      keptIndices.add(entry.index);
      usedBytes += entry.estimatedBytes;
    }
  }

  const kept = entries.filter(entry => keptIndices.has(entry.index)).map(entry => entry.tool);
  const omittedCount = entries.length - kept.length;
  if (omittedCount > 0 && onDiagnostic) {
    try {
      onDiagnostic(JSON.stringify({
        schema: TOOL_LIST_BUDGET_DIAGNOSTIC_SCHEMA,
        reason: "tool_list_budget_trimmed",
        maxBytes: budget.maxBytes,
        perToolOverheadBytes: overhead,
        totalTools: entries.length,
        keptTools: kept.length,
        omittedTools: omittedCount,
        estimatedBytes: usedBytes,
      }));
    } catch { /* Optional diagnostics never change admission. */ }
  }
  return kept;
}
