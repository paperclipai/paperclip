import { HEARTBEAT_RUN_LIST_DEFAULT_LIMIT } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { companySkillsApi } from "@/api/companySkills";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

export const OVERVIEW_RECENT_TASKS_LIMIT = 5;
const OVERVIEW_QUERY_STALE_TIME_MS = 30_000;
const OVERVIEW_COMPANY_SKILLS_STALE_TIME_MS = 60_000;

export function selectAgentOverviewRecentIssues<T>(issues: readonly T[] | undefined): T[] {
  // The server ranks participant issues by canonical activity (latest of
  // updatedAt, comment time, and activity time) when queried with
  // sortField: "updated", sortDir: "desc". Preserve that order for display so
  // selection and rendering follow the same clock.
  return issues ? issues.slice(0, OVERVIEW_RECENT_TASKS_LIMIT) : [];
}

export function agentOverviewRecentIssuesQueryOptions(input: {
  companyId: string | null | undefined;
  agentId: string | null | undefined;
  enabled: boolean;
  listIssues?: typeof issuesApi.list;
}) {
  const listIssues = input.listIssues ?? issuesApi.list;
  return {
    queryKey: [
      ...queryKeys.issues.list(input.companyId ?? "__none__"),
      "participant-agent",
      input.agentId ?? "__none__",
      "recent",
      OVERVIEW_RECENT_TASKS_LIMIT,
    ] as const,
    queryFn: () =>
      listIssues(input.companyId!, {
        participantAgentId: input.agentId!,
        sortField: "updated",
        sortDir: "desc",
        limit: OVERVIEW_RECENT_TASKS_LIMIT,
      }),
    enabled: Boolean(input.companyId && input.agentId && input.enabled),
    staleTime: OVERVIEW_QUERY_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function agentDetailHeartbeatsQueryOptions(input: {
  companyId: string | null | undefined;
  agentId: string | null | undefined;
  needsRunData: boolean;
  enabled: boolean;
  listHeartbeats?: typeof heartbeatsApi.list;
}) {
  const listHeartbeats = input.listHeartbeats ?? heartbeatsApi.list;
  const summaryOnly = !input.needsRunData;
  const baseKey = queryKeys.heartbeats(input.companyId ?? "__none__", input.agentId ?? undefined);
  return {
    queryKey: summaryOnly ? ([...baseKey, "summary"] as const) : baseKey,
    queryFn: () =>
      listHeartbeats(
        input.companyId!,
        input.agentId ?? undefined,
        HEARTBEAT_RUN_LIST_DEFAULT_LIMIT,
        summaryOnly ? { summary: true } : {},
      ),
    enabled: Boolean(input.companyId && input.agentId && input.enabled),
    ...(summaryOnly
      ? {
          staleTime: OVERVIEW_QUERY_STALE_TIME_MS,
          refetchOnWindowFocus: false as const,
        }
      : {}),
  };
}

export function agentOverviewSkillsSnapshotQueryOptions(input: {
  companyId: string | null | undefined;
  agentId: string | null | undefined;
  enabled: boolean;
  getAgentSkills?: typeof agentsApi.skills;
}) {
  const getAgentSkills = input.getAgentSkills ?? agentsApi.skills;
  return {
    queryKey: queryKeys.agents.skills(input.agentId ?? "__none__"),
    queryFn: () => getAgentSkills(input.agentId!, input.companyId ?? undefined),
    enabled: Boolean(input.companyId && input.agentId && input.enabled),
    staleTime: OVERVIEW_QUERY_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

/**
 * Reads any already-cached company skill catalog entries reactively without
 * triggering a full `GET /companies/:id/skills` fetch from AgentDetail Overview.
 */
export function agentOverviewCompanySkillsCacheQueryOptions(input: {
  companyId: string | null | undefined;
  listCompanySkills?: typeof companySkillsApi.list;
}) {
  const listCompanySkills = input.listCompanySkills ?? companySkillsApi.list;
  return {
    queryKey: queryKeys.companySkills.list(input.companyId ?? "__none__"),
    queryFn: () => listCompanySkills(input.companyId!),
    enabled: false as const,
    staleTime: OVERVIEW_COMPANY_SKILLS_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function selectAgentOverviewSkillNames(
  skillSnapshot:
    | {
        desiredSkills?: readonly string[] | null;
        entries?: readonly { key: string; runtimeName?: string | null }[] | null;
      }
    | null
    | undefined,
  cachedCompanySkills: readonly { key: string; name: string }[] | null | undefined,
): string[] {
  const desiredSkills = skillSnapshot?.desiredSkills ?? [];
  if (desiredSkills.length === 0) return [];
  const namesByKey = new Map((cachedCompanySkills ?? []).map((skill) => [skill.key, skill.name]));
  const runtimeNamesByKey = new Map<string, string>();
  for (const entry of skillSnapshot?.entries ?? []) {
    if (entry.runtimeName && !runtimeNamesByKey.has(entry.key)) {
      runtimeNamesByKey.set(entry.key, entry.runtimeName);
    }
  }
  return desiredSkills.map((key) => namesByKey.get(key) ?? runtimeNamesByKey.get(key) ?? key);
}
