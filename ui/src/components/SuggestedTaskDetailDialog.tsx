import type { Agent } from "@paperclipai/shared";
import { ChevronRight } from "lucide-react";
import {
  ANALYTICS_MASK_CLASS,
  ANALYTICS_WORK_CONTENT_CLASS,
} from "@/lib/analytics/privacy";
import type { CompanyUserProfile } from "@/lib/company-members";
import type { SuggestedTaskTreeNode } from "@/lib/issue-thread-interactions";
import { SHOW_TASK_PRIORITY_UI } from "@/lib/ui-flags";
import { cn } from "@/lib/utils";
import { MarkdownBody, type MarkdownExternalReferenceMap } from "./MarkdownBody";
import { PriorityIcon } from "./PriorityIcon";
import {
  SuggestedTaskAssigneeAvatar,
  SuggestedTaskAssigneeInline,
  resolveSuggestedTaskAssignee,
} from "./SuggestedTaskAssignee";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";

export interface SuggestedTaskDetailDialogProps {
  node: SuggestedTaskTreeNode | null;
  parentTitle?: string | null;
  onOpenChange: (open: boolean) => void;
  onInspectNode?: (node: SuggestedTaskTreeNode) => void;
  selected?: boolean;
  onToggleSelection?: (node: SuggestedTaskTreeNode, checked: boolean) => void;
  selectionDisabled?: boolean;
  agentMap?: Map<string, Agent>;
  currentUserId?: string | null;
  userLabelMap?: ReadonlyMap<string, string> | null;
  userProfileMap?: ReadonlyMap<string, CompanyUserProfile> | null;
  externalReferences?: MarkdownExternalReferenceMap;
}

export function findSuggestedTaskTreeNode(
  roots: readonly SuggestedTaskTreeNode[],
  clientKey: string | null,
): SuggestedTaskTreeNode | null {
  if (!clientKey) return null;
  for (const root of roots) {
    if (root.task.clientKey === clientKey) return root;
    const nested = findSuggestedTaskTreeNode(root.children, clientKey);
    if (nested) return nested;
  }
  return null;
}

function formatWorkMode(workMode: string): string {
  return workMode
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function SuggestedTaskDetailDialog({
  node,
  parentTitle,
  onOpenChange,
  onInspectNode,
  selected,
  onToggleSelection,
  selectionDisabled = false,
  agentMap,
  currentUserId,
  userLabelMap,
  userProfileMap,
  externalReferences,
}: SuggestedTaskDetailDialogProps) {
  const task = node?.task ?? null;
  const assignee = task
    ? resolveSuggestedTaskAssignee({
        agentId: task.assigneeAgentId,
        userId: task.assigneeUserId,
        agentMap,
        currentUserId,
        userLabelMap,
        userProfileMap,
      })
    : null;
  const labels = task?.labels ?? [];
  const description = task?.description?.trim() ?? "";
  const initialPlan = task?.initialPlan?.trim() ?? "";
  const showWorkMode = Boolean(task?.workMode && task.workMode !== "standard");
  const hasMetadata = Boolean(
    assignee ||
      (SHOW_TASK_PRIORITY_UI && task?.priority) ||
      showWorkMode ||
      task?.billingCode ||
      labels.length > 0,
  );
  const subtitleParts = [
    parentTitle ? `Child task of ${parentTitle}` : "Suggested task",
    task?.hiddenInPreview ? "Follow-up task" : null,
  ].filter(Boolean);

  return (
    <Dialog open={node !== null} onOpenChange={onOpenChange}>
      <DialogContent
        className={cn(
          "flex max-h-(--sz-85dvh) flex-col overflow-hidden sm:max-w-2xl",
          ANALYTICS_MASK_CLASS,
        )}
      >
        {node && task ? (
          <>
            <DialogHeader className="shrink-0 text-left">
              <DialogDescription>{subtitleParts.join(" · ")}</DialogDescription>
              <DialogTitle
                className={cn(
                  "break-words pr-6 text-base font-semibold leading-snug text-foreground",
                  ANALYTICS_WORK_CONTENT_CLASS,
                )}
              >
                {task.title}
              </DialogTitle>
            </DialogHeader>

            {hasMetadata ? (
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {SHOW_TASK_PRIORITY_UI && task.priority ? (
                  <Badge variant="outline" className="gap-1">
                    <PriorityIcon priority={task.priority} />
                    <span className="capitalize">{task.priority}</span>
                  </Badge>
                ) : null}
                {assignee ? (
                  <Badge
                    variant="outline"
                    className="gap-1.5 py-0.5 pl-1 pr-2.5"
                    aria-label={`Assignee: ${assignee.name}`}
                    data-testid="suggested-task-detail-assignee"
                  >
                    <SuggestedTaskAssigneeAvatar assignee={assignee} size={20} />
                    <span className={cn("truncate", ANALYTICS_WORK_CONTENT_CLASS)}>
                      {assignee.name}
                    </span>
                  </Badge>
                ) : null}
                {showWorkMode && task.workMode ? (
                  <Badge variant="outline">
                    Mode: {formatWorkMode(task.workMode)}
                  </Badge>
                ) : null}
                {task.billingCode ? (
                  <Badge variant="outline">Billing: {task.billingCode}</Badge>
                ) : null}
                {labels.map((label) => (
                  <Badge key={label} variant="secondary">
                    {label}
                  </Badge>
                ))}
              </div>
            ) : null}

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
              {description ? (
                <div
                  className={cn(
                    "text-sm leading-6 text-foreground",
                    ANALYTICS_WORK_CONTENT_CLASS,
                  )}
                >
                  <MarkdownBody externalReferences={externalReferences}>
                    {description}
                  </MarkdownBody>
                </div>
              ) : !initialPlan ? (
                <p className="text-sm text-muted-foreground">
                  No description provided.
                </p>
              ) : null}

              {initialPlan ? (
                <section className="space-y-1.5">
                  <h4 className="text-xs font-medium uppercase tracking-(--tracking-eyebrow) text-muted-foreground">
                    Initial plan
                  </h4>
                  <div
                    className={cn(
                      "rounded-md border border-border bg-muted/30 p-3 text-sm leading-6 text-foreground",
                      ANALYTICS_WORK_CONTENT_CLASS,
                    )}
                  >
                    <MarkdownBody externalReferences={externalReferences}>
                      {initialPlan}
                    </MarkdownBody>
                  </div>
                </section>
              ) : null}

              {node.children.length > 0 ? (
                <section className="space-y-1.5">
                  <h4 className="text-xs font-medium uppercase tracking-(--tracking-eyebrow) text-muted-foreground">
                    Child tasks ({node.children.length})
                  </h4>
                  <ul className="divide-y divide-border/70 rounded-md border border-border">
                    {node.children.map((child) => {
                      const childAssignee = resolveSuggestedTaskAssignee({
                        agentId: child.task.assigneeAgentId,
                        userId: child.task.assigneeUserId,
                        agentMap,
                        currentUserId,
                        userLabelMap,
                        userProfileMap,
                      });
                      return (
                        <li key={child.task.clientKey}>
                          <button
                            type="button"
                            onClick={() => onInspectNode?.(child)}
                            className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-sm text-foreground transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <span
                              className={cn(
                                "min-w-0 flex-1 truncate",
                                ANALYTICS_WORK_CONTENT_CLASS,
                              )}
                            >
                              {child.task.title}
                            </span>
                            {childAssignee ? (
                              <SuggestedTaskAssigneeInline
                                assignee={childAssignee}
                                size={16}
                                className="max-w-40 shrink-0 text-xs text-muted-foreground"
                                testId="suggested-task-detail-child-assignee"
                              />
                            ) : null}
                            <ChevronRight
                              aria-hidden
                              className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                            />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ) : null}
            </div>

            <DialogFooter className="shrink-0 items-center border-t border-border/70 pt-3 sm:justify-between">
              {onToggleSelection ? (
                <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
                  <Checkbox
                    checked={Boolean(selected)}
                    disabled={selectionDisabled}
                    onCheckedChange={(checked) =>
                      onToggleSelection(node, checked === true)
                    }
                  />
                  <span>Include this task</span>
                </label>
              ) : (
                <span />
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onOpenChange(false)}
              >
                Close
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
