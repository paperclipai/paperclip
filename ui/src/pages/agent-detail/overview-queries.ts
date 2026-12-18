import type { QueryFunctionContext } from "@tanstack/react-query";
import { HEARTBEAT_RUN_LIST_DEFAULT_LIMIT, type CompanySkillListItem } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { api } from "@/api/client";
import { companySkillsApi } from "@/api/companySkills";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

export const OVERVIEW_RECENT_TASKS_LIMIT = 5;
export const OVERVIEW_ACTIVITY_LIMIT = 200;
const OVERVIEW_ACTIVITY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const OVERVIEW_ACTIVITY_BUCKET_MS = 5 * 60 * 1000;
const OVERVIEW_QUERY_STALE_TIME_MS = 30_000;
const OVERVIEW_COMPANY_SKILLS_STALE_TIME_MS = 60_000;

export function resolveAgentDetailQueryGates(input: {
  urlTab?: string | null;
  urlRunId?: string | null;
  activeView: string;
}) {
  const isRedirectingToDefaultTab = !input.urlRunId && !input.urlTab;
  const needsOverviewData = !isRedirectingToDefaultTab && input.activeView === "overview";
  const shouldLoadHeartbeats =
    !isRedirectingToDefaultTab && (needsOverviewData || input.activeView === "run-detail");
  return {
    isRedirectingToDefaultTab,
    needsOverviewData,
    shouldLoadHeartbeats,
  };
}

export function agentOverviewActivitySinceIso(nowMs = Date.now()): string {
  const bucketedNow = Math.floor(nowMs / OVERVIEW_ACTIVITY_BUCKET_MS) * OVERVIEW_ACTIVITY_BUCKET_MS;
  return new Date(bucketedNow - OVERVIEW_ACTIVITY_WINDOW_MS).toISOString();
}

export function agentOverviewActivitySummaryQueryOptions(input: {
  companyId: string | null | undefined;
  agentId: string | null | undefined;
  enabled: boolean;
  nowMs?: number;
  cap?: number;
  getActivitySummary?: typeof agentsApi.activitySummary;
}) {
  const getActivitySummary = input.getActivitySummary ?? agentsApi.activitySummary;
  const cap = input.cap ?? OVERVIEW_ACTIVITY_LIMIT;
  return {
    queryKey: [
      ...queryKeys.activity(input.companyId ?? "__none__"),
      "agent-overview-summary",
      input.agentId ?? "__none__",
      cap,
    ] as const,
    queryFn: () =>
      getActivitySummary(
        input.agentId!,
        { since: agentOverviewActivitySinceIso(input.nowMs), cap },
        input.companyId ?? undefined,
      ),
    enabled: Boolean(input.companyId && input.agentId && input.enabled),
    staleTime: OVERVIEW_QUERY_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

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

export function agentDetailCompanyAgentsQueryOptions(input: {
  companyId: string | null | undefined;
  enabled: boolean;
  listAgents?: typeof agentsApi.list;
}) {
  const listAgents = input.listAgents ?? agentsApi.list;
  return {
    queryKey: queryKeys.agents.list(input.companyId ?? "__none__"),
    queryFn: () => listAgents(input.companyId!),
    enabled: Boolean(input.companyId && input.enabled),
    staleTime: OVERVIEW_QUERY_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function agentDetailHeartbeatsQueryOptions(input: {
  companyId: string | null | undefined;
  agentId: string | null | undefined;
  enabled: boolean;
  listHeartbeats?: typeof heartbeatsApi.list;
}) {
  const listHeartbeats = input.listHeartbeats ?? heartbeatsApi.list;
  const baseKey = queryKeys.heartbeats(input.companyId ?? "__none__", input.agentId ?? undefined);
  return {
    queryKey: [...baseKey, "summary"] as const,
    queryFn: () =>
      listHeartbeats(
        input.companyId!,
        input.agentId ?? undefined,
        HEARTBEAT_RUN_LIST_DEFAULT_LIMIT,
        { summary: true },
      ),
    enabled: Boolean(input.companyId && input.agentId && input.enabled),
    staleTime: OVERVIEW_QUERY_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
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
    queryFn: ({ signal }: Pick<QueryFunctionContext, "signal">) =>
      getAgentSkills(input.agentId!, input.companyId ?? undefined, { signal }),
    enabled: Boolean(input.companyId && input.agentId && input.enabled),
    staleTime: OVERVIEW_QUERY_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function agentOverviewCompanySkillsCacheQueryOptions(input: {
  companyId: string | null | undefined;
  listCompanySkills?: typeof companySkillsApi.list;
}) {
  const listCompanySkills = input.listCompanySkills ?? companySkillsApi.list;
  return {
    queryKey: queryKeys.companySkills.list(input.companyId ?? "__none__"),
    queryFn: ({ signal }: Pick<QueryFunctionContext, "signal">) =>
      listCompanySkills(input.companyId!, { signal }),
    enabled: false as const,
    staleTime: OVERVIEW_COMPANY_SKILLS_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}

export function agentOverviewCompanySkillsListCacheQueryOptions(input: {
  companyId: string | null | undefined;
}) {
  return {
    queryKey: [...queryKeys.companySkills.list(input.companyId ?? "__none__"), "list"] as const,
    queryFn: ({ signal }: Pick<QueryFunctionContext, "signal">) =>
      api.get<CompanySkillListItem[]>(
        `/companies/${encodeURIComponent(input.companyId!)}/skills?view=list`,
        { signal },
      ),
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
