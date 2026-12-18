import type { QueryFunctionContext } from "@tanstack/react-query";
import type { CompanySkillListItem } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { builtInAgentsApi } from "@/api/builtInAgents";
import { api } from "@/api/client";
import { companySkillsApi } from "@/api/companySkills";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { queryKeys } from "@/lib/queryKeys";

export const AGENT_SKILLS_LIST_STALE_TIME_MS = 60_000;
export const AGENT_DETAIL_METADATA_STALE_TIME_MS = 60_000;

export function agentCompanySkillsListQueryOptions(input: {
  companyId: string | null | undefined;
  enabled?: boolean;
}) {
  return {
    queryKey: [...queryKeys.companySkills.list(input.companyId ?? ""), "list"] as const,
    queryFn: ({ signal }: Pick<QueryFunctionContext, "signal">) =>
      api.get<CompanySkillListItem[]>(
        `/companies/${encodeURIComponent(input.companyId!)}/skills?view=list`,
        { signal },
      ),
    enabled: Boolean(input.companyId) && (input.enabled ?? true),
    staleTime: AGENT_SKILLS_LIST_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function agentCompanySkillsSearchQueryOptions(input: {
  companyId: string | null | undefined;
  query: string;
  enabled?: boolean;
}) {
  return {
    queryKey: [
      ...queryKeys.companySkills.list(input.companyId ?? ""),
      "list",
      "search",
      input.query,
    ] as const,
    queryFn: ({ signal }: Pick<QueryFunctionContext, "signal">) =>
      api.get<CompanySkillListItem[]>(
        `/companies/${encodeURIComponent(input.companyId!)}/skills?view=list&q=${encodeURIComponent(input.query)}`,
        { signal },
      ),
    enabled: Boolean(input.companyId && input.query) && (input.enabled ?? true),
    staleTime: AGENT_SKILLS_LIST_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function agentSkillVersionsQueryOptions(input: {
  companyId: string | null | undefined;
  skillId: string | null | undefined;
  enabled: boolean;
}) {
  return {
    queryKey: queryKeys.companySkills.versions(input.companyId ?? "", input.skillId ?? ""),
    queryFn: ({ signal }: Pick<QueryFunctionContext, "signal">) =>
      companySkillsApi.versions(input.companyId!, input.skillId!, { signal }),
    enabled: Boolean(input.companyId && input.skillId && input.enabled),
    staleTime: AGENT_SKILLS_LIST_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function agentDetailBoardAccessQueryOptions(input?: { enabled?: boolean }) {
  return {
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    enabled: input?.enabled ?? true,
    staleTime: AGENT_DETAIL_METADATA_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function agentDetailExperimentalSettingsQueryOptions(input?: { enabled?: boolean }) {
  return {
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: ({ signal }: Pick<QueryFunctionContext, "signal">) =>
      instanceSettingsApi.getExperimental({ signal }),
    enabled: input?.enabled ?? true,
    staleTime: AGENT_DETAIL_METADATA_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function agentDetailBuiltInAgentsQueryOptions(input: {
  companyId: string | null | undefined;
  enabled: boolean;
}) {
  return {
    queryKey: queryKeys.builtInAgents.list(input.companyId ?? "__none__"),
    queryFn: () => builtInAgentsApi.list(input.companyId!),
    enabled: Boolean(input.companyId && input.enabled),
    staleTime: AGENT_DETAIL_METADATA_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}
