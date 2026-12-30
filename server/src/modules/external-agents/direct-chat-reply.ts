import { z } from "zod";

export const DIRECT_CHAT_TOOLS = new Set([
  "get_task_context", "get_task_history", "paperclip_block", "paperclip_finish", "report_progress",
]);

export function splitDirectChatTools<T extends { operationId: string }>(tools: readonly T[], immediateIds: ReadonlySet<string>) {
  const available = new Set(tools.map(tool => tool.operationId));
  if ([...DIRECT_CHAT_TOOLS].some(id => !available.has(id))) return undefined;
  const immediate = tools.filter(tool => immediateIds.has(tool.operationId));
  const deferredToolIds = tools.filter(tool => !immediateIds.has(tool.operationId)).map(tool => tool.operationId);
  return { tools: immediate, deferredToolIds };
}

export function previewDirectChatTools<T extends { operationId: string }>(
  tools: readonly T[], immediateIds: ReadonlySet<string> = DIRECT_CHAT_TOOLS,
) {
  const preview = splitDirectChatTools(tools, immediateIds);
  return preview?.deferredToolIds.length ? preview : undefined;
}

export const directChatReplyReportSchema = z.object({
  name: z.literal("paperclip_finish"),
  arguments: z.object({
    reportedWorkDisposition: z.literal("completed"),
    summary: z.string().min(1).refine(value => value.trim().length > 0),
    completionClaim: z.object({
      contractRevision: z.string(),
      objectiveSatisfied: z.literal(true),
      criteria: z.array(z.object({
        criterionId: z.string(), status: z.enum(["passed", "satisfied"]), evidenceRefs: z.array(z.string()).length(0),
      }).strict()),
      remainingWork: z.array(z.unknown()).length(0),
    }).strict(),
    evidence: z.array(z.unknown()).length(0),
    verification: z.array(z.unknown()).length(0),
  }).strict(),
}).strict();

export function matchesDirectChatReplyContract(
  report: z.infer<typeof directChatReplyReportSchema>, completionContract: unknown,
) {
  if (!completionContract || typeof completionContract !== "object") return false;
  const contract = completionContract as { revision?: unknown; criterionIds?: unknown };
  return typeof contract.revision === "string" && Array.isArray(contract.criterionIds) &&
    report.arguments.completionClaim.contractRevision === contract.revision &&
    report.arguments.completionClaim.criteria.length === contract.criterionIds.length &&
    contract.criterionIds.every((id, index) => report.arguments.completionClaim.criteria[index]?.criterionId === id);
}
