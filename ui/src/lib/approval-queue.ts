import type { Approval, AttentionItem, ToolActionRequestListItem } from "@paperclipai/shared";

export function isPendingApprovalItem(item: Pick<AttentionItem, "sourceKind" | "subject">): boolean {
  const { sourceKind, subject } = item;
  switch (sourceKind) {
    case "approval":
      // A budget override is settled by changing the budget incident.
      return subject.status === "pending" && subject.metadata?.type !== "budget_override_required";
    case "join_request":
      return subject.status === "pending_approval";
    case "review":
      return subject.status === "in_review";
    case "issue_thread_interaction":
      return subject.status === "pending" && (
        subject.metadata?.kind === "request_confirmation"
        || subject.metadata?.kind === "connection_intent"
        || subject.metadata?.kind === "request_item_verdicts"
      );
    default:
      return false;
  }
}

type ApprovalQueueEntry =
  | { kind: "attention"; item: AttentionItem; key: string; createdAt: string }
  | { kind: "board"; item: Approval; key: string; createdAt: Date }
  | { kind: "tool"; item: ToolActionRequestListItem; key: string; createdAt: Date };

export function buildApprovalQueue(
  attention: readonly AttentionItem[],
  approvals: readonly Approval[],
  requests: readonly ToolActionRequestListItem[],
): ApprovalQueueEntry[] {
  const pending = attention.filter(isPendingApprovalItem);
  const pendingApprovals = approvals.filter((approval) =>
    approval.status === "pending" && approval.type !== "budget_override_required");
  const boardIds = new Set(pendingApprovals.map((approval) => approval.id));
  for (const item of pending) {
    if (item.sourceKind === "approval") boardIds.add(item.subject.id);
  }
  const pendingRequests = requests.filter(({ request }) => request.status === "pending");
  const interactionIds = new Set(pendingRequests.map(({ request }) => request.interactionId));
  const entries: ApprovalQueueEntry[] = [];
  const representedApprovals = new Set<string>();
  for (const item of pending) {
    if (item.sourceKind === "issue_thread_interaction" && interactionIds.has(item.subject.id)) continue;
    // A task waiting on its linked board approval is one gate. Independent
    // human review stages don't share the approval's obligation key.
    if (item.sourceKind === "review" && item.obligationKey?.startsWith("approval:")
      && boardIds.has(item.obligationKey.slice("approval:".length))) continue;
    if (item.sourceKind === "approval") representedApprovals.add(item.subject.id);
    entries.push({ kind: "attention", item, key: item.id, createdAt: item.createdAt });
  }
  for (const item of pendingApprovals) {
    if (representedApprovals.has(item.id)) continue;
    entries.push({ kind: "board", item, key: `board:${item.id}`, createdAt: item.createdAt });
  }
  for (const item of pendingRequests) {
    entries.push({ kind: "tool", item, key: `tool:${item.request.id}`, createdAt: item.request.createdAt });
  }
  return entries.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}
