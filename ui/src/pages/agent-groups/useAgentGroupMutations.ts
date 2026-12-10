import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AgentGroup } from "@paperclipai/shared";
import { agentGroupsApi } from "@/api/agentGroups";
import { describeError } from "@/api/errors";
import { useToast } from "@/context/ToastContext";
import { queryKeys } from "@/lib/queryKeys";

function connectionAccessKeys(companyId: string, connectionId: string) {
  return [
    queryKeys.tools.connectionInstalls(connectionId),
    queryKeys.tools.connectionGrants(connectionId),
    queryKeys.tools.testAgentAccessesForConnection(connectionId),
    queryKeys.tools.connection(connectionId),
    queryKeys.tools.connections(companyId),
  ];
}

export function useAgentGroupMutations(companyId: string) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();

  function refresh(connectionIds: string[]) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.agentGroups.list(companyId) });
    for (const connectionId of new Set(connectionIds)) {
      for (const queryKey of connectionAccessKeys(companyId, connectionId)) {
        void queryClient.invalidateQueries({ queryKey });
      }
    }
  }

  function connectionIdsOf(group: AgentGroup) {
    return group.connections.map((connection) => connection.connectionId);
  }

  const assignConnection = useMutation({
    mutationFn: ({ groupId, connectionId }: { groupId: string; connectionId: string }) =>
      agentGroupsApi.assignConnection(groupId, connectionId),
    onSuccess: (group, { connectionId }) => {
      refresh([connectionId]);
      pushToast({ title: "Connection assigned", body: group.name, tone: "success" });
    },
  });

  const unassignConnection = useMutation({
    mutationFn: ({ groupId, connectionId }: { groupId: string; connectionId: string }) =>
      agentGroupsApi.unassignConnection(groupId, connectionId),
    onSuccess: (group, { connectionId }) => {
      refresh([connectionId]);
      pushToast({ title: "Connection removed from the group", body: group.name, tone: "success" });
    },
    onError: (error) =>
      pushToast({ title: "The connection was not removed", body: describeError(error).body, tone: "error" }),
  });

  const deleteGroup = useMutation({
    mutationFn: (group: AgentGroup) => agentGroupsApi.remove(group.id),
    onSuccess: (_result, group) => {
      refresh(connectionIdsOf(group));
      pushToast({ title: "Group deleted", body: group.name, tone: "success" });
    },
    onError: (error) =>
      pushToast({ title: "The group was not deleted", body: describeError(error).body, tone: "error" }),
  });

  return { refresh, connectionIdsOf, assignConnection, unassignConnection, deleteGroup };
}
