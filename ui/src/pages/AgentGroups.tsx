import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, TriangleAlert } from "lucide-react";
import type { Agent, AgentGroup, AgentGroupConnection, ToolConnection } from "@paperclipai/shared";
import { agentGroupsApi } from "@/api/agentGroups";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { toolsApi } from "@/api/tools";
import { AgentAvatar } from "@/components/AgentAvatar";
import { EmptyState } from "@/components/EmptyState";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToast } from "@/context/ToastContext";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { agentUrl } from "@/lib/utils";
import { AgentGroupDialog } from "./agent-groups/AgentGroupDialog";
import { AssignToGroupDialog } from "./agent-groups/AssignToGroupDialog";
import {
  agentCountLabel,
  assignedConnectionIdentity,
  groupAssignmentOutcome,
  useCanManageAgentGroups,
} from "./agent-groups/agent-group-identity";
import { useAgentGroupMutations } from "./agent-groups/useAgentGroupMutations";

const VISIBLE_AGENT_LIMIT = 8;

const ACCOUNT_KIND_LABELS: Record<ToolConnection["credentialPolicy"], string> = {
  per_agent: "Dedicated account",
  per_user: "Each person's account",
  per_user_with_fallback: "Each person's account",
  shared: "Shared account",
};

export function AgentGroups() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToast();
  const canManage = useCanManageAgentGroups(selectedCompanyId);
  const [editingGroup, setEditingGroup] = useState<AgentGroup | null>(null);
  const [creating, setCreating] = useState(false);
  const [assigningGroup, setAssigningGroup] = useState<AgentGroup | null>(null);
  const [assignError, setAssignError] = useState<string | null>(null);
  const [deletingGroup, setDeletingGroup] = useState<AgentGroup | null>(null);
  const companyId = selectedCompanyId ?? "__none__";
  const mutations = useAgentGroupMutations(companyId);

  useEffect(() => {
    setBreadcrumbs([{ label: "Agents", href: "/agents" }, { label: "Agent groups" }]);
    return () => setBreadcrumbs([]);
  }, [setBreadcrumbs]);

  const groupsQuery = useQuery({
    queryKey: queryKeys.agentGroups.list(companyId),
    queryFn: () => agentGroupsApi.list(companyId),
    enabled: !!selectedCompanyId,
  });
  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: !!selectedCompanyId,
  });
  const connectionsQuery = useQuery({
    queryKey: queryKeys.tools.connections(companyId),
    queryFn: () => toolsApi.listConnections(companyId),
    enabled: !!selectedCompanyId && assigningGroup !== null,
  });
  const groupsView = useQueryView(groupsQuery);
  const agentsView = useQueryView(agentsQuery);
  const connectionsView = useQueryView(connectionsQuery);

  const liveAgents = useMemo(
    () => (agentsQuery.data ?? []).filter((agent) => agent.status !== "terminated"),
    [agentsQuery.data],
  );
  const agentsById = useMemo(() => new Map(liveAgents.map((agent) => [agent.id, agent])), [liveAgents]);
  const toolConnections = useMemo(
    () => (connectionsQuery.data?.connections ?? []).filter((connection) => connection.connectionPurpose === "tool"),
    [connectionsQuery.data],
  );
  const connectionsById = useMemo(
    () => new Map(toolConnections.map((connection) => [connection.id, connection])),
    [toolConnections],
  );
  const connectionChoices = useMemo(() => {
    const assignedIds = new Set(assigningGroup?.connections.map((connection) => connection.connectionId) ?? []);
    return toolConnections
      .filter((connection) => !assignedIds.has(connection.id))
      .map((connection) => ({
        value: connection.id,
        title: connection.name,
        description: ACCOUNT_KIND_LABELS[connection.credentialPolicy],
      }));
  }, [assigningGroup, toolConnections]);

  if (!selectedCompanyId) {
    return <div className="p-6 text-sm text-muted-foreground">Select an organization to manage agent groups.</div>;
  }

  const groups = groupsQuery.data ?? [];
  const openCreate = () => setCreating(true);

  function assignAgain(group: AgentGroup, connection: AgentGroupConnection) {
    mutations.assignConnection.mutate(
      { groupId: group.id, connectionId: connection.connectionId },
      { onError: (error) => pushToast({ title: "Access was not applied", body: describeError(error).body, tone: "error" }) },
    );
  }

  return (
    <div className="max-w-5xl space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold tracking-tight">Agent groups</h1>
          <p className="text-sm text-muted-foreground">
            Assign a connection to a group once, and every agent in the group gets it. A dedicated account lets
            the group work on its own, for example on routines. A personal connection lets each agent work as the
            person who asks.
          </p>
        </div>
        {canManage && groups.length > 0 ? (
          <Button onClick={openCreate}>
            <Plus className="mr-1.5 h-4 w-4" />
            New group
          </Button>
        ) : null}
      </header>

      {groupsQuery.isLoading || groupsView.kind === "reconnecting" ? (
        <div className="space-y-3 pt-2">
          <Skeleton className="h-32 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      ) : groupsView.kind === "error" ? (
        <QueryErrorState
          error={groupsQuery.error}
          action="load agent groups"
          onRetry={groupsView.retry}
          retrying={groupsView.isFetching}
        />
      ) : agentsView.kind === "error" ? (
        <QueryErrorState
          error={agentsQuery.error}
          action="load the agents of these groups"
          onRetry={agentsView.retry}
          retrying={agentsView.isFetching}
        />
      ) : groups.length === 0 ? (
        <EmptyState
          title="No agent groups yet"
          message="Create a group, add agents, then assign a connection to all of them at once."
          action={canManage ? "New group" : undefined}
          onAction={canManage ? openCreate : undefined}
        />
      ) : (
        <div className="flex flex-col gap-4">
          {groups.map((group) => (
            <AgentGroupCard
              key={group.id}
              group={group}
              agentsById={agentsById}
              canManage={canManage}
              assignPending={mutations.assignConnection.isPending}
              removePending={mutations.unassignConnection.isPending}
              onEdit={() => setEditingGroup(group)}
              onAssign={() => {
                setAssignError(null);
                setAssigningGroup(group);
              }}
              onDelete={() => setDeletingGroup(group)}
              onAssignAgain={(connection) => assignAgain(group, connection)}
              onRemoveConnection={(connection) =>
                mutations.unassignConnection.mutate({ groupId: group.id, connectionId: connection.connectionId })}
            />
          ))}
        </div>
      )}

      <AgentGroupDialog
        companyId={selectedCompanyId}
        group={editingGroup}
        agents={liveAgents}
        open={creating || editingGroup !== null}
        onOpenChange={(open) => {
          if (open) return;
          setCreating(false);
          setEditingGroup(null);
        }}
      />

      <AssignToGroupDialog
        open={assigningGroup !== null}
        title="Assign a connection"
        description={assigningGroup ? `${assigningGroup.name} · ${agentCountLabel(assigningGroup.agentIds.length)}` : ""}
        choiceLabel="Connection"
        choices={connectionChoices}
        emptyContent={connectionsView.kind === "error" ? (
          <QueryErrorState
            size="inline"
            error={connectionsQuery.error}
            action="load connections"
            onRetry={connectionsView.retry}
            retrying={connectionsView.isFetching}
          />
        ) : connectionsQuery.isLoading ? "Loading connections…" : (
          <>
            Every app connection is already assigned to this group. <Link to="/apps" className="underline">Add a connection</Link>.
          </>
        )}
        describeOutcome={(connectionId) => {
          const connection = connectionsById.get(connectionId);
          return connection ? groupAssignmentOutcome(connection) : null;
        }}
        pending={mutations.assignConnection.isPending}
        error={assignError}
        onCancel={() => setAssigningGroup(null)}
        onAssign={(connectionId) => {
          if (!assigningGroup) return;
          setAssignError(null);
          mutations.assignConnection.mutate(
            { groupId: assigningGroup.id, connectionId },
            {
              onSuccess: () => setAssigningGroup(null),
              onError: (error) => setAssignError(describeError(error).body),
            },
          );
        }}
      />

      <AlertDialog
        open={deletingGroup !== null}
        onOpenChange={(open) => { if (!open && !mutations.deleteGroup.isPending) setDeletingGroup(null); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className={ANALYTICS_MASK_CLASS}>Delete {deletingGroup?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              The group's agents lose the access that this group gave them. Access that a person gave to one agent stays.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={mutations.deleteGroup.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={mutations.deleteGroup.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (!deletingGroup) return;
                mutations.deleteGroup.mutate(deletingGroup, { onSettled: () => setDeletingGroup(null) });
              }}
            >
              Delete group
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function AgentGroupCard({
  group,
  agentsById,
  canManage,
  assignPending,
  removePending,
  onEdit,
  onAssign,
  onDelete,
  onAssignAgain,
  onRemoveConnection,
}: {
  group: AgentGroup;
  agentsById: Map<string, Agent>;
  canManage: boolean;
  assignPending: boolean;
  removePending: boolean;
  onEdit: () => void;
  onAssign: () => void;
  onDelete: () => void;
  onAssignAgain: (connection: AgentGroupConnection) => void;
  onRemoveConnection: (connection: AgentGroupConnection) => void;
}) {
  const members = group.agentIds.flatMap((agentId) => {
    const agent = agentsById.get(agentId);
    return agent ? [agent] : [];
  });
  const visibleMembers = members.slice(0, VISIBLE_AGENT_LIMIT);
  const hiddenMemberCount = members.length - visibleMembers.length;

  return (
    <section className="flex flex-col gap-4 rounded-2xl border border-border p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className={`min-w-0 space-y-1 ${ANALYTICS_MASK_CLASS}`}>
          <h2 className="text-base font-semibold text-foreground">{group.name}</h2>
          {group.description ? <p className="text-sm text-muted-foreground">{group.description}</p> : null}
        </div>
        {canManage ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={onAssign}>Assign connection</Button>
            <Button variant="outline" size="sm" onClick={onEdit}>Edit</Button>
            <Button variant="ghost" size="sm" onClick={onDelete}>Delete</Button>
          </div>
        ) : null}
      </div>

      <div className="space-y-2">
        <h3 className="text-xs font-medium text-muted-foreground">{agentCountLabel(members.length)}</h3>
        {members.length === 0 ? (
          <p className="text-sm text-muted-foreground">No agents in this group yet.</p>
        ) : (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {visibleMembers.map((agent) => (
              <Link
                key={agent.id}
                to={agentUrl(agent)}
                className="flex items-center gap-2 text-sm text-foreground transition-colors hover:underline"
              >
                <AgentAvatar agent={agent} size={20} />
                <span>{agent.name}</span>
              </Link>
            ))}
            {hiddenMemberCount > 0 ? (
              <span className="text-sm text-muted-foreground">+{hiddenMemberCount} more</span>
            ) : null}
          </div>
        )}
      </div>

      <div className="space-y-2">
        <h3 className="text-xs font-medium text-muted-foreground">Connections</h3>
        {group.connections.length === 0 ? (
          <p className="text-sm text-muted-foreground">No connections assigned yet.</p>
        ) : (
          <div className="flex flex-col divide-y divide-border overflow-hidden rounded-2xl bg-muted/50">
            {group.connections.map((connection) => (
              <div
                key={connection.connectionId}
                className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6"
              >
                <div className="min-w-0">
                  <Link
                    to={`/apps/${connection.connectionId}/permissions`}
                    className={`text-sm font-medium text-foreground hover:underline ${ANALYTICS_MASK_CLASS}`}
                  >
                    {connection.connectionName}
                  </Link>
                  <p className={`text-xs text-muted-foreground ${ANALYTICS_MASK_CLASS}`}>
                    {assignedConnectionIdentity(connection)}
                  </p>
                  {connection.missingAgentIds.length > 0 ? (
                    <p className="mt-1 inline-flex h-6 items-center gap-1.5 rounded-md bg-(--status-task-todo)/15 px-2 text-xs text-(--status-task-icon-todo)">
                      <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      {connection.missingAgentIds.length === 1
                        ? "1 agent does not have access yet"
                        : `${connection.missingAgentIds.length} agents do not have access yet`}
                    </p>
                  ) : null}
                </div>
                {canManage ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {connection.missingAgentIds.length > 0 ? (
                      <Button variant="outline" size="sm" disabled={assignPending} onClick={() => onAssignAgain(connection)}>
                        Apply again
                      </Button>
                    ) : null}
                    <Button variant="ghost" size="sm" disabled={removePending} onClick={() => onRemoveConnection(connection)}>
                      Remove
                    </Button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
