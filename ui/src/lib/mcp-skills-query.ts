import { queryOptions } from "@tanstack/react-query";
import { mcpSkillsApi } from "@/api/mcpSkills";
import { queryKeys } from "@/lib/queryKeys";

export const MCP_SKILLS_STALE_TIME_MS = 30_000;

export function mcpSkillsListQuery(companyId: string | null | undefined) {
  return queryOptions({
    queryKey: queryKeys.mcpSkills.list(companyId ?? ""),
    queryFn: () => mcpSkillsApi.list(companyId!),
    enabled: Boolean(companyId),
    staleTime: MCP_SKILLS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}
