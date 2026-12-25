import { isDeepStrictEqual } from "node:util";
import { parseObject } from "../../adapters/utils.js";
import { GROK_CHAT_OFFER_MARKDOWN_KEY } from "../../lib/task-markdown-context.js";
import {
  buildNativeModelEnvelope,
  NATIVE_EXECUTION_INPUT_SCHEMA_V6,
  NATIVE_MODEL_ENVELOPE_SCHEMA,
  parseNativeExecutionInput,
} from "../../vendor/paperclip-runner/index.js";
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

function splitGrokTools<T extends { operationId: string }>(tools: readonly T[], immediateIds: ReadonlySet<string>) {
  const available = new Set(tools.map(tool => tool.operationId));
  if ([...GROK_DIRECT_CHAT_TOOLS].some(id => !available.has(id))) return undefined;
  const immediate = tools.filter(tool => immediateIds.has(tool.operationId));
  const deferredToolIds = tools.filter(tool => !immediateIds.has(tool.operationId)).map(tool => tool.operationId);
  return { tools: immediate, deferredToolIds };
}

export function previewGrokDirectChatTools<T extends { operationId: string }>(tools: readonly T[]) {
  const preview = splitGrokTools(tools, GROK_DIRECT_CHAT_TOOLS);
  return preview?.deferredToolIds.length ? preview : undefined;
}

const COMPACT_CHAT_CONTEXT_TOOLS = new Set(["get_task_context", "get_task_history"]);

export function compactGrokChatOffer<T extends { operationId: string }>(input: {
  projection: Record<string, unknown>;
  context: Record<string, unknown> | null | undefined;
  runnerProfile: Record<string, unknown> | null | undefined;
  tools: readonly T[];
  assignmentInboxAfter: number;
}) {
  const { projection, context, runnerProfile, tools } = input;
  const fullNote = context?.paperclipTaskMarkdownAssignment;
  const compactNote = context?.[GROK_CHAT_OFFER_MARKDOWN_KEY];
  const noteStart = runnerProfile?.nativeGrokChatNoteStart;
  if (typeof projection.text !== "string" || typeof fullNote !== "string" || !fullNote.trim()
    || typeof compactNote !== "string" || !compactNote.trim()
    || typeof noteStart !== "number" || !Number.isSafeInteger(noteStart) || noteStart < 0) return undefined;

  let execution: ReturnType<typeof parseNativeExecutionInput>;
  let admitted: Record<string, unknown>;
  try {
    execution = parseNativeExecutionInput(runnerProfile?.nativeExecutionInput);
    admitted = parseObject(JSON.parse(projection.text));
  } catch {
    return undefined;
  }
  if (execution.schema !== NATIVE_EXECUTION_INPUT_SCHEMA_V6
    || execution.provider.kind !== "grok_bot" || execution.completionSources) return undefined;
  const model = buildNativeModelEnvelope(execution);
  const admittedTask = parseObject(admitted.task);
  const admittedPrompt = admittedTask.prompt;
  if (model.schema !== NATIVE_MODEL_ENVELOPE_SCHEMA || typeof admittedPrompt !== "string"
    || !admittedPrompt.endsWith(model.task.prompt)
    || !isDeepStrictEqual({ ...admitted, task: { ...admittedTask, prompt: model.task.prompt } }, model)) return undefined;
  const runnerHandoff = admittedPrompt.slice(0, admittedPrompt.length - model.task.prompt.length);
  if (runnerHandoff && !runnerHandoff.endsWith("\n\n")) return undefined;

  const taskPrompt = execution.task.prompt;
  const noteEnd = noteStart + fullNote.trim().length;
  if (taskPrompt.slice(noteStart, noteEnd) !== fullNote.trim()) return undefined;
  const prompt = taskPrompt.slice(0, noteStart) + compactNote.trim() + taskPrompt.slice(noteEnd);
  const { revision, criteria } = model.completionContract;
  const criterionIds = criteria.map(criterion => criterion.id);
  if (!criterionIds.length || !isDeepStrictEqual(projection.completionContract, { revision, criterionIds })) return undefined;

  const preview = splitGrokTools(tools, COMPACT_CHAT_CONTEXT_TOOLS);
  if (!preview) return undefined;
  const compactModel = buildNativeModelEnvelope({ ...execution, task: { ...execution.task, prompt } });
  compactModel.task.prompt = runnerHandoff + compactModel.task.prompt;

  return {
    offerView: "compact_direct_chat" as const,
    text: JSON.stringify(compactModel),
    ...preview,
    completionInstructions: "If the acceptance receipt supplies feedback status and completionInstructions, follow them. Otherwise check feedback before finishing. " +
      grokAssignmentInboxInstructions(input.assignmentInboxAfter) +
      " For a self-contained text reply with no new follow_up, check each completion criterion. Only when every criterion is satisfied, set replyReport.arguments.summary to the exact reply, set replyReport.arguments.reportedWorkDisposition to completed, set its completionClaim.objectiveSatisfied to true, and give each criterion status satisfied. " +
      "Call paperclip_grok_finish with assignmentId, distinct stable UUIDs for requestId and reportRequestId, and replyReport as report. " +
      "Paperclip posts the summary in this chat. Submit only this reply. For pending results, check paperclip_grok_operation_status using the report or finish UUID for that phase. " +
      "For blocking, evidence, or other work, load the full accepted assignment.",
    toolUsageInstructions: "After acceptance, use the completed replyReport with paperclip_grok_finish. For another workflow, native app, or deferred operation, call paperclip_grok_read once with this assignmentId first to load the full context and catalog. Incorporate new feedback with get_task_history. Honor existing permissions and approvals.",
    replyReport: {
      name: "paperclip_finish",
      arguments: {
        reportedWorkDisposition: null,
        summary: "",
        completionClaim: {
          contractRevision: revision,
          objectiveSatisfied: false,
          criteria: criterionIds.map(criterionId => ({ criterionId, status: "unknown", evidenceRefs: [] })),
          remainingWork: [],
        },
        evidence: [],
        verification: [],
      },
    },
  };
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
  includeAssignment: boolean | "compact",
  readAssignment: (assignmentId: string) => Promise<TAssignment>,
): Promise<Record<string, unknown>> {
  if (!includeAssignment || !receipt.assignmentId) return receipt;

  const assignment = await readCurrentOffer(receipt.assignmentId, readAssignment);
  if (assignment) {
    return includeAssignment === "compact" && assignment.replyReport === undefined
      ? receipt
      : { ...receipt, assignment };
  }
  const { assignmentId: _assignmentId, ...contact } = receipt;
  return { ...contact, offerAvailable: false };
}

export function grokAssignmentInboxInstructions(after?: number) {
  return `For pre-finish feedback on this assignment, when assignmentInboxAfter is available, call paperclip_grok_inbox({after: ${after ?? "assignmentInboxAfter"}}) and page with its nextCursor. For normal inbox drains, keep your binding-wide cursor separate and page from it.`;
}

const GROK_INTAKE_TOOLS = new Set([
  ...GROK_DIRECT_CHAT_TOOLS, "search_tasks", "get_task", "create_task", "create_coordinated_tasks",
  "list_agents", "get_agent", "search_api", "call_api",
]);

function previewConversationOffer(offer: GrokAssignment) {
  const { tools, toolUsageInstructions } = offer;
  if (offer.requestOrigin !== "grok_conversation" || typeof toolUsageInstructions !== "string"
    || !Array.isArray(tools) || !tools.every(tool => typeof tool?.operationId === "string")) return;
  const preview = splitGrokTools(tools, GROK_INTAKE_TOOLS);
  if (!preview) return;
  if (!preview.deferredToolIds.length) return offer;
  const canLookUpTask = ["search_tasks", "get_task"].every(id => preview.tools.some(tool => tool.operationId === id));
  const lookupInstructions = canLookUpTask
    ? "Use a known task UUID, or start with one search_tasks call by identifier or title. Reuse the matching result's id as taskId in get_task if you need more detail.\n\n"
    : "";
  return {
    ...offer, ...preview,
    toolUsageInstructions: "Use these schemas directly after acceptance. For any operation in deferredToolIds, " +
      "call paperclip_grok_read once with the same assignmentId after acceptance to load the full catalog.\n\n" +
      lookupInstructions + toolUsageInstructions,
  };
}

/** Intake retries reuse the admission receipt. Never replay a cached assignment payload. */
export async function maybeIncludeGrokIntakeOffer(
  receipt: { assignment?: { id: string; status: string } | null; [key: string]: unknown },
  mode: "reference" | "full" | "compact",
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
  if (mode === "reference") return reference();
  const current = await readCurrentOffer(receipt.assignment.id, readAssignment);
  if (!current) return { ...receipt, assignment: null, offerAvailable: false,
    ...instructions("This offer is no longer available. Stop and check the original run before continuing.") };
  const offer = mode === "compact" ? previewConversationOffer(current) : current;
  if (!offer) return reference();
  const after = offer.assignmentInboxAfter;
  const feedback = typeof after === "number" && Number.isSafeInteger(after) && after >= 0
    ? ` ${grokAssignmentInboxInstructions(after)}`
    : "";
  return { ...receipt, offer, ...instructions("Use offer directly. Accept it separately with paperclip_grok_accept and a stable UUID, then use its catalog." + feedback) };
}
