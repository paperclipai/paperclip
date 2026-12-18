import { useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { buildCompanyUserProfileMap } from "@/lib/company-members";
import { queryKeys } from "@/lib/queryKeys";

export interface TaskPanelPerson {
  name: string;
  agent: Agent | null;
  image: string | null;
}

const UNASSIGNED = "Unassigned";

/**
 * Names for the people a task list or task reader mentions. Both queries share
 * their keys with the task page, so the panel reads its cache.
 */
export function useTaskPanelPeople(companyId: string) {
  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: Boolean(companyId),
  });
  const { data: directory } = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId),
    queryFn: () => accessApi.listUserDirectory(companyId),
    enabled: Boolean(companyId),
  });
  const agentMap = useMemo(() => new Map((agents ?? []).map((agent) => [agent.id, agent])), [agents]);
  const userMap = useMemo(() => buildCompanyUserProfileMap(directory?.users), [directory?.users]);

  const person = useCallback(
    (agentId: string | null | undefined, userId: string | null | undefined, fallback: string): TaskPanelPerson => {
      const agent = agentId ? agentMap.get(agentId) ?? null : null;
      if (agent) return { name: agent.name, agent, image: null };
      const user = userId ? userMap.get(userId) ?? null : null;
      if (user) return { name: user.label, agent: null, image: user.image };
      return { name: agentId ? "Agent" : userId ? "Board" : fallback, agent: null, image: null };
    },
    [agentMap, userMap],
  );

  const assigneeName = useCallback(
    (task: { assigneeAgentId?: string | null; assigneeUserId?: string | null }) =>
      person(task.assigneeAgentId, task.assigneeUserId, UNASSIGNED).name,
    [person],
  );

  return { person, assigneeName };
}
