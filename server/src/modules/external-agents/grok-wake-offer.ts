import { McpOAuthError } from "../../services/public-mcp/oauth.js";

type GrokWakeReceipt = {
  assignmentId?: string | null;
  [key: string]: unknown;
};

type GrokAssignment = {
  status: string;
  [key: string]: unknown;
};

const GROK_DIRECT_CHAT_TOOLS = new Set([
  "get_task_context", "get_task_history", "paperclip_block", "paperclip_finish", "report_progress",
]);

export function previewGrokDirectChatTools<T extends { operationId: string }>(tools: readonly T[]) {
  const immediateTools = tools.filter(tool => GROK_DIRECT_CHAT_TOOLS.has(tool.operationId));
  if (immediateTools.length === tools.length ||
    new Set(immediateTools.map(tool => tool.operationId)).size !== GROK_DIRECT_CHAT_TOOLS.size) return undefined;
  const deferredToolIds = tools.filter(tool => !GROK_DIRECT_CHAT_TOOLS.has(tool.operationId)).map(tool => tool.operationId);
  return { tools: immediateTools, deferredToolIds };
}

async function readCurrentOffer(
  assignmentId: string,
  readAssignment: (id: string) => Promise<GrokAssignment>,
) {
  try {
    const assignment = await readAssignment(assignmentId);
    return assignment.status === "offered" ? assignment : null;
  } catch (error) {
    if (error instanceof McpOAuthError && error.code === "access_denied" && error.status === 409) return null;
    throw error;
  }
}

/** Attach an offer only while the acknowledged wake still has current authority. */
export async function maybeIncludeGrokWakeOffer<TReceipt extends GrokWakeReceipt, TAssignment extends GrokAssignment>(
  receipt: TReceipt,
  includeAssignment: boolean,
  readAssignment: (assignmentId: string) => Promise<TAssignment>,
): Promise<Record<string, unknown>> {
  if (!includeAssignment || !receipt.assignmentId) return receipt;

  const assignment = await readCurrentOffer(receipt.assignmentId, readAssignment);
  if (assignment) return { ...receipt, assignment };
  const { assignmentId: _assignmentId, ...contact } = receipt;
  return { ...contact, offerAvailable: false };
}

export function grokAssignmentInboxInstructions(after?: number) {
  return `For pre-finish feedback on this assignment, when assignmentInboxAfter is available, call paperclip_grok_inbox({after: ${after ?? "assignmentInboxAfter"}}) and page with its nextCursor. For normal inbox drains, keep your binding-wide cursor separate and page from it.`;
}

const GROK_INTAKE_TOOLS = new Set([
  ...GROK_DIRECT_CHAT_TOOLS, "search_tasks", "create_task", "create_coordinated_tasks",
  "list_agents", "get_agent", "search_api", "call_api",
]);

function previewConversationOffer(offer: GrokAssignment) {
  const { tools, toolUsageInstructions } = offer;
  if (offer.requestOrigin !== "grok_conversation" || typeof toolUsageInstructions !== "string"
    || !Array.isArray(tools) || !tools.every(tool => typeof tool?.operationId === "string")) return;
  const immediate = tools.filter(tool => GROK_INTAKE_TOOLS.has(tool.operationId));
  const available = new Set(immediate.map(tool => tool.operationId));
  if (![...GROK_DIRECT_CHAT_TOOLS].every(id => available.has(id))) return;
  const deferredToolIds = tools.filter(tool => !available.has(tool.operationId)).map(tool => tool.operationId);
  if (!deferredToolIds.length) return offer;
  return {
    ...offer, tools: immediate, deferredToolIds,
    toolUsageInstructions: "Use these schemas directly after acceptance. For any operation in deferredToolIds, " +
      "call paperclip_grok_read once with the same assignmentId after acceptance to load the full catalog.\n\n" +
      toolUsageInstructions,
  };
}

/** Intake retries reuse the admission receipt. Never replay a cached assignment payload. */
export async function maybeIncludeGrokIntakeOffer(
  receipt: { assignment?: { id: string; status: string } | null; [key: string]: unknown },
  includeAssignment: boolean | "conversation",
  readAssignment: (id: string) => Promise<GrokAssignment>,
) {
  if (!receipt.assignment) return receipt;
  const instructions = (message: string) => "instruction" in receipt ? { message, instruction: message } : { message };
  if (receipt.assignment.status === "accepted") {
    return { ...receipt, ...instructions("Already accepted. Continue the same assignment without accepting again.") };
  }
  const reference = () => ({ ...receipt, ...instructions(
    "Call paperclip_grok_read with assignmentId set to assignment.id before using tools. Accept the offer with paperclip_grok_accept and a stable UUID. " +
    grokAssignmentInboxInstructions(),
  ) });
  if (!includeAssignment) return reference();
  const current = await readCurrentOffer(receipt.assignment.id, readAssignment);
  if (!current) return { ...receipt, assignment: null, offerAvailable: false,
    ...instructions("This offer is no longer available. Stop and check the original run before continuing.") };
  const offer = includeAssignment === "conversation" ? previewConversationOffer(current) : current;
  if (!offer) return reference();
  const after = offer.assignmentInboxAfter;
  const feedback = typeof after === "number" && Number.isSafeInteger(after) && after >= 0
    ? ` ${grokAssignmentInboxInstructions(after)}`
    : "";
  return { ...receipt, offer, ...instructions("Use offer directly. Accept it separately with paperclip_grok_accept and a stable UUID, then use its catalog." + feedback) };
}
