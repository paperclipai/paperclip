import { useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { extractSkillMentionIds } from "@paperclipai/shared";
import { agentsApi, type AgentPrewarmMode, type AgentPrewarmRequest, type AgentPrewarmSource } from "../api/agents";
import {
  companySkillsAutocompleteQueryOptions,
  type CompanySkillAutocompleteItem,
} from "../lib/companySkillsAutocompleteQuery";
import { subscribeToQueryState } from "@/lib/query-cache-events";

export const DEFAULT_PREWARM_SKILL_DEBOUNCE_MS = 400;
const MAX_PREWARM_MENTIONED_SKILL_KEYS = 20;

export interface UseAgentPrewarmOptions {
  agentId: string | null | undefined;
  companyId?: string | null;
  projectId?: string | null;
  issueId?: string | null;
  mentionedSkillKeys?: readonly string[] | null;
  source: AgentPrewarmSource;
  mode?: AgentPrewarmMode;
  enabled?: boolean;
  onlyOnMentionedSkills?: boolean;
  skillDebounceMs?: number;
}

export function normalizeMentionedSkillKeys(
  keys: readonly string[] | null | undefined,
): string[] {
  if (!keys || keys.length === 0) return [];
  const unique = new Set<string>();
  for (const key of keys) {
    if (typeof key !== "string") continue;
    const trimmed = key.trim();
    if (trimmed) unique.add(trimmed);
  }
  return Array.from(unique).sort().slice(0, MAX_PREWARM_MENTIONED_SKILL_KEYS);
}

export function buildSkillKeyLookupMap(
  skillLookup?: ReadonlyArray<{ id: string; key: string }>,
): ReadonlyMap<string, string> | null {
  if (!skillLookup || skillLookup.length === 0) return null;
  const byId = new Map<string, string>();
  for (const skill of skillLookup) {
    byId.set(skill.id, skill.key);
  }
  return byId;
}

export function extractMentionedSkillKeys(
  sources: ReadonlyArray<string | null | undefined>,
  skillLookup?: ReadonlyArray<{ id: string; key: string }> | ReadonlyMap<string, string> | null,
): string[] {
  let hasSkillScheme = false;
  for (const source of sources) {
    if (typeof source === "string" && source.includes("skill://")) {
      hasSkillScheme = true;
      break;
    }
  }
  if (!hasSkillScheme) return [];

  const byId =
    skillLookup instanceof Map
      ? skillLookup
      : Array.isArray(skillLookup)
        ? buildSkillKeyLookupMap(skillLookup)
        : null;
  const extracted: string[] = [];
  for (const source of sources) {
    if (typeof source !== "string" || !source.includes("skill://")) continue;
    for (const skillId of extractSkillMentionIds(source)) {
      extracted.push(byId?.get(skillId) ?? skillId);
    }
  }
  return normalizeMentionedSkillKeys(extracted);
}

export function useMentionedSkillKeys(
  sources: ReadonlyArray<string | null | undefined>,
  companyId?: string | null,
): string[] {
  const queryClient = useContext(QueryClientContext);
  const queryKey = useMemo(
    () => companySkillsAutocompleteQueryOptions(companyId).queryKey,
    [companyId],
  );
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!queryClient || !companyId) return () => {};
      const [root] = queryKey;
      return subscribeToQueryState(queryClient, (event) => {
        if (event.query.queryKey[0] === root) onStoreChange();
      });
    },
    [queryClient, companyId, queryKey],
  );
  const getSnapshot = useCallback(
    () =>
      queryClient && companyId
        ? queryClient.getQueryData<CompanySkillAutocompleteItem[]>(queryKey)
        : undefined,
    [queryClient, companyId, queryKey],
  );
  const cachedSkills = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const skillLookupMap = useMemo(
    () => buildSkillKeyLookupMap(cachedSkills),
    [cachedSkills],
  );
  const sourcesKey = sources.map((value) => value ?? "").join("\u001f");
  return useMemo(
    () => extractMentionedSkillKeys(sources, skillLookupMap),
    [sourcesKey, skillLookupMap],
  );
}

export function useAgentPrewarm({
  agentId,
  companyId,
  projectId,
  issueId,
  mentionedSkillKeys,
  source,
  mode,
  enabled = true,
  onlyOnMentionedSkills = false,
  skillDebounceMs = DEFAULT_PREWARM_SKILL_DEBOUNCE_MS,
}: UseAgentPrewarmOptions): void {
  const lastPrewarmedRef = useRef<{
    agentId: string;
    companyId: string | undefined;
    projectId: string | undefined;
    issueId: string | undefined;
    skillsSignature: string;
    mode: AgentPrewarmMode;
  } | null>(null);

  const normalizedSkills = useMemo(
    () => normalizeMentionedSkillKeys(mentionedSkillKeys),
    [mentionedSkillKeys],
  );
  const skillsSignature = normalizedSkills.join("\0");
  const normalizedMode: AgentPrewarmMode = mode ?? "full";

  useEffect(() => {
    const trimmedAgentId = agentId?.trim() ?? "";
    const normalizedCompanyId = companyId?.trim() || undefined;
    const normalizedProjectId = projectId?.trim() || undefined;
    const normalizedIssueId = issueId?.trim() || undefined;
    if (!enabled || !trimmedAgentId) {
      lastPrewarmedRef.current = null;
      return;
    }

    if (onlyOnMentionedSkills && normalizedSkills.length === 0) {
      lastPrewarmedRef.current = {
        agentId: trimmedAgentId,
        companyId: normalizedCompanyId,
        projectId: normalizedProjectId,
        issueId: normalizedIssueId,
        skillsSignature: "",
        mode: normalizedMode,
      };
      return;
    }

    const previous = lastPrewarmedRef.current;
    const sameAgentProjectSkills =
      previous !== null &&
      previous.agentId === trimmedAgentId &&
      previous.companyId === normalizedCompanyId &&
      previous.projectId === normalizedProjectId &&
      previous.skillsSignature === skillsSignature;
    const firstSendGainedIssueId =
      sameAgentProjectSkills &&
      previous.issueId === undefined &&
      normalizedIssueId !== undefined &&
      (previous.mode === normalizedMode || (previous.mode === "full" && normalizedMode === "memory_only"));
    if (firstSendGainedIssueId) {
      lastPrewarmedRef.current = {
        ...previous,
        issueId: normalizedIssueId,
      };
      return;
    }
    const sameTargetAndScope = sameAgentProjectSkills && previous.issueId === normalizedIssueId;
    if (
      sameTargetAndScope &&
      (previous.mode === normalizedMode || (previous.mode === "full" && normalizedMode === "memory_only"))
    ) {
      return;
    }

    const isSkillOnlyChange =
      onlyOnMentionedSkills ||
      (previous !== null &&
        previous.agentId === trimmedAgentId &&
        previous.companyId === normalizedCompanyId &&
        previous.projectId === normalizedProjectId &&
        previous.issueId === normalizedIssueId &&
        previous.mode === normalizedMode &&
        previous.skillsSignature !== skillsSignature);

    const firePrewarm = () => {
      const currentPrev = lastPrewarmedRef.current;
      const previousAgentId =
        currentPrev !== null &&
        currentPrev.agentId !== trimmedAgentId &&
        currentPrev.companyId === normalizedCompanyId
          ? currentPrev.agentId
          : undefined;

      lastPrewarmedRef.current = {
        agentId: trimmedAgentId,
        companyId: normalizedCompanyId,
        projectId: normalizedProjectId,
        issueId: normalizedIssueId,
        skillsSignature,
        mode: normalizedMode,
      };

      const body: AgentPrewarmRequest = { source };
      if (mode) body.mode = mode;
      if (previousAgentId) body.previousAgentId = previousAgentId;
      if (normalizedProjectId) body.projectId = normalizedProjectId;
      if (normalizedIssueId) body.issueId = normalizedIssueId;
      if (normalizedSkills.length > 0) body.mentionedSkillKeys = normalizedSkills;

      void Promise.resolve(
        agentsApi.prewarm?.(trimmedAgentId, body, normalizedCompanyId),
      ).catch(() => undefined);
    };

    if (isSkillOnlyChange && skillDebounceMs > 0) {
      const timer = window.setTimeout(firePrewarm, skillDebounceMs);
      return () => window.clearTimeout(timer);
    }

    firePrewarm();
  }, [agentId, companyId, projectId, issueId, skillsSignature, source, mode, normalizedMode, enabled, onlyOnMentionedSkills, skillDebounceMs]);
}
