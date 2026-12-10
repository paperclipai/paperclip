import type { AgentGroup } from "@paperclipai/shared";
import { QueryErrorState } from "@/components/QueryView";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { agentCountLabel } from "./agent-group-identity";

export function AgentGroupChecklist({
  groups,
  selectedGroupIds,
  onChange,
  loading = false,
  disabled = false,
  emptyMessage,
  loadFailure,
}: {
  groups: Pick<AgentGroup, "id" | "name" | "agentIds">[];
  selectedGroupIds: Set<string>;
  onChange: (next: Set<string>) => void;
  loading?: boolean;
  disabled?: boolean;
  emptyMessage: string;
  loadFailure?: { error: unknown; retry: () => void; retrying: boolean };
}) {
  if (loadFailure) {
    return <QueryErrorState size="inline" error={loadFailure.error} action="load agent groups" onRetry={loadFailure.retry} retrying={loadFailure.retrying} />;
  }
  if (loading) return <Skeleton className="h-11 w-full rounded-md" aria-label="Loading agent groups" />;
  if (groups.length === 0) return <p className="text-sm text-muted-foreground">{emptyMessage}</p>;

  const toggle = (groupId: string, checked: boolean) => {
    const next = new Set(selectedGroupIds);
    if (checked) next.add(groupId);
    else next.delete(groupId);
    onChange(next);
  };

  return (
    <ul aria-label="Agent groups" className="flex max-h-72 flex-col divide-y divide-border overflow-y-auto rounded-md border border-border">
      {groups.map((group) => {
        const inputId = `agent-group-choice-${group.id}`;
        return (
          <li key={group.id}>
            <label htmlFor={inputId} className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2">
              <Checkbox
                id={inputId}
                checked={selectedGroupIds.has(group.id)}
                disabled={disabled}
                onCheckedChange={(checked) => toggle(group.id, checked === true)}
              />
              <span className={`min-w-0 flex-1 truncate text-sm font-medium text-foreground ${ANALYTICS_MASK_CLASS}`}>{group.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{agentCountLabel(group.agentIds.length)}</span>
            </label>
          </li>
        );
      })}
    </ul>
  );
}
