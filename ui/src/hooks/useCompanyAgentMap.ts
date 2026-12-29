import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import { companyAgentsQuery } from "@/lib/company-agents-query";

export function useCompanyAgentMap(companyId: string | null | undefined, enabled: boolean): ReadonlyMap<string, Agent> {
  const agentsQuery = useQuery({
    ...companyAgentsQuery(companyId ?? "__none__"),
    enabled: Boolean(companyId) && enabled,
  });
  return useMemo(
    () => new Map((agentsQuery.data ?? []).map((agent) => [agent.id, agent])),
    [agentsQuery.data],
  );
}
