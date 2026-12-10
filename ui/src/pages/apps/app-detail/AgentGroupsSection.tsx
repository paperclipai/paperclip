import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ToolConnection } from "@paperclipai/shared";
import { agentGroupsApi } from "@/api/agentGroups";
import { describeError } from "@/api/errors";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { AssignToGroupDialog } from "../../agent-groups/AssignToGroupDialog";
import {
  agentCountLabel,
  groupAssignmentOutcome,
  useCanManageAgentGroups,
} from "../../agent-groups/agent-group-identity";
import { useAgentGroupMutations } from "../../agent-groups/useAgentGroupMutations";

export function AgentGroupsSection({ connection, canConfigureConnection }: { connection: ToolConnection; canConfigureConnection: boolean }) {
  const canManageGroups = useCanManageAgentGroups(connection.companyId);
  const canManage = canManageGroups || canConfigureConnection;
  const mutations = useAgentGroupMutations(connection.companyId);
  const [assigning, setAssigning] = useState(false);
  const [assignError, setAssignError] = useState<string | null>(null);

  const groupsQuery = useQuery({
    queryKey: queryKeys.agentGroups.list(connection.companyId),
    queryFn: () => agentGroupsApi.list(connection.companyId),
  });
  const groupsView = useQueryView(groupsQuery);
  const groups = useMemo(() => groupsQuery.data ?? [], [groupsQuery.data]);
  const assignedGroups = useMemo(
    () => groups.filter((group) => group.connections.some((item) => item.connectionId === connection.id)),
    [connection.id, groups],
  );
  const groupChoices = useMemo(() => {
    const assignedIds = new Set(assignedGroups.map((group) => group.id));
    return groups
      .filter((group) => !assignedIds.has(group.id))
      .map((group) => ({ value: group.id, title: group.name, description: agentCountLabel(group.agentIds.length) }));
  }, [assignedGroups, groups]);

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4">
        <div className="flex flex-col gap-1">
          <h2 className="text-sm text-muted-foreground">Agent groups</h2>
          <p className="text-xs text-muted-foreground">{groupAssignmentOutcome(connection)}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="sm" asChild>
            <Link to="/agents/groups">{canManageGroups ? "Manage groups" : "View groups"}</Link>
          </Button>
          {canManage ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setAssignError(null);
                setAssigning(true);
              }}
            >
              Assign to group
            </Button>
          ) : null}
        </div>
      </div>

      {groupsQuery.isLoading || groupsView.kind === "reconnecting" ? (
        <Skeleton className="h-14 w-full rounded-2xl" />
      ) : groupsView.kind === "error" ? (
        <QueryErrorState
          size="inline"
          className="px-4"
          error={groupsQuery.error}
          action="load agent groups"
          onRetry={groupsView.retry}
          retrying={groupsView.isFetching}
        />
      ) : assignedGroups.length === 0 ? (
        <p className="px-4 text-sm text-muted-foreground">No group uses this connection yet.</p>
      ) : (
        <div className="flex flex-col divide-y divide-border overflow-hidden rounded-2xl bg-muted/50">
          {assignedGroups.map((group) => (
            <div key={group.id} className="flex min-h-11 items-center justify-between gap-4 px-4 py-2">
              <div className={`min-w-0 text-sm ${ANALYTICS_MASK_CLASS}`}>
                <span className="font-medium text-foreground">{group.name}</span>
                <span className="text-muted-foreground"> · {agentCountLabel(group.agentIds.length)}</span>
              </div>
              {canManage ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={mutations.unassignConnection.isPending}
                  onClick={() => mutations.unassignConnection.mutate({ groupId: group.id, connectionId: connection.id })}
                >
                  Remove
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      )}

      <AssignToGroupDialog
        open={assigning}
        title="Assign to a group"
        description={connection.name}
        choiceLabel="Group"
        choices={groupChoices}
        emptyContent={groups.length === 0 ? canManageGroups ? (
          <>
            There are no agent groups yet. <Link to="/agents/groups" className="underline">Create a group</Link> first.
          </>
        ) : "There are no agent groups yet. Ask a company owner or admin to create one." : "Every group already uses this connection."}
        describeOutcome={() => groupAssignmentOutcome(connection)}
        pending={mutations.assignConnection.isPending}
        error={assignError}
        onCancel={() => setAssigning(false)}
        onAssign={(groupId) => {
          setAssignError(null);
          mutations.assignConnection.mutate(
            { groupId, connectionId: connection.id },
            {
              onSuccess: () => setAssigning(false),
              onError: (error) => setAssignError(describeError(error).body),
            },
          );
        }}
      />
    </section>
  );
}
