import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { buildRoutineMentionHref, buildSkillMentionHref } from "@paperclipai/shared";
import { api } from "../api/client";
import { routinesApi } from "../api/routines";
import { useCompany } from "./CompanyContext";
import { queryKeys } from "../lib/queryKeys";

export interface SkillCommandOption {
  id: string;
  kind: "skill";
  skillId: string;
  key: string;
  name: string;
  slug: string;
  description: string | null;
  href: string;
  aliases: string[];
}

export interface RoutineCommandOption {
  id: string;
  kind: "routine";
  routineId: string;
  name: string;
  status: string;
  href: string;
  aliases: string[];
}

export interface ActionCommandOption {
  id: string;
  kind: "action";
  command: string;
  name: string;
  description: string;
  aliases: string[];
  disabled?: boolean;
  disabledReason?: string | null;
}

export type SlashCommandOption = SkillCommandOption | RoutineCommandOption | ActionCommandOption;

interface EditorAutocompleteContextValue {
  slashCommands: SlashCommandOption[];
  /** Starts the skills and routines reads. Editors call it when they mount. */
  requestSlashCommands: () => void;
}

const EditorAutocompleteContext = createContext<EditorAutocompleteContextValue>({
  slashCommands: [],
  requestSlashCommands: () => {},
});

interface SkillAutocompleteItem {
  id: string;
  key: string;
  name: string;
  slug: string;
  description: string | null;
}

const AUTOCOMPLETE_STALE_TIME_MS = 5 * 60_000;

/**
 * Slash-command options for Markdown editors. Most pages have no editor, so
 * the provider reads lightweight skill and routine autocomplete items only
 * after the first editor mounts. Routines autocomplete uses an isolated query
 * key prefix so background routine-run live invalidations (`["routines"]`) do
 * not trigger redundant autocomplete refetches.
 */
export function EditorAutocompleteProvider({ children }: { children: ReactNode }) {
  const { selectedCompanyId } = useCompany();
  const queryClient = useQueryClient();
  const [requested, setRequested] = useState(false);
  const requestedRef = useRef(false);
  const requestSlashCommands = useCallback(() => {
    if (!requestedRef.current) {
      requestedRef.current = true;
      setRequested(true);
      return;
    }
    if (!selectedCompanyId) return;
    const routinesQueryKey = ["editor-autocomplete", "routines", selectedCompanyId] as const;
    const routinesQuery = queryClient.getQueryCache().find({
      queryKey: routinesQueryKey,
      exact: true,
    });
    if (
      routinesQuery
      && routinesQuery.state.dataUpdatedAt > 0
      && routinesQuery.state.fetchStatus !== "fetching"
      && routinesQuery.isStale()
    ) {
      void queryClient.refetchQueries({
        queryKey: routinesQueryKey,
        exact: true,
        stale: true,
      });
    }
  }, [queryClient, selectedCompanyId]);
  const { data: companySkills = [] } = useQuery({
    queryKey: selectedCompanyId
      ? [...queryKeys.companySkills.list(selectedCompanyId), "autocomplete"]
      : ["company-skills", "__none__", "autocomplete"],
    queryFn: () =>
      api.get<SkillAutocompleteItem[]>(
        `/companies/${encodeURIComponent(selectedCompanyId!)}/skills?view=autocomplete`,
      ),
    enabled: requested && Boolean(selectedCompanyId),
    staleTime: AUTOCOMPLETE_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
  const { data: routines = [] } = useQuery({
    queryKey: selectedCompanyId
      ? ["editor-autocomplete", "routines", selectedCompanyId]
      : ["editor-autocomplete", "routines", "__none__"],
    queryFn: () => routinesApi.listAutocomplete(selectedCompanyId!),
    enabled: requested && Boolean(selectedCompanyId),
    staleTime: AUTOCOMPLETE_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });

  const value = useMemo<EditorAutocompleteContextValue>(() => ({
    slashCommands: [
      ...companySkills.map((skill) => ({
        id: `skill:${skill.id}`,
        kind: "skill" as const,
        skillId: skill.id,
        key: skill.key,
        name: skill.name,
        slug: skill.slug,
        description: skill.description ?? null,
        href: buildSkillMentionHref(skill.id, skill.slug),
        aliases: [skill.slug, skill.name, skill.key],
      })),
      ...routines
        .filter((routine) => routine.status !== "archived")
        .sort((left, right) => left.title.localeCompare(right.title))
        .map((routine) => ({
          id: `routine:${routine.id}`,
          kind: "routine" as const,
          routineId: routine.id,
          name: routine.title,
          status: routine.status,
          href: buildRoutineMentionHref(routine.id),
          aliases: [`routine:${routine.title}`, routine.title, routine.id],
        })),
    ],
    requestSlashCommands,
  }), [companySkills, requestSlashCommands, routines]);

  return (
    <EditorAutocompleteContext.Provider value={value}>
      {children}
    </EditorAutocompleteContext.Provider>
  );
}

/** Returns the slash commands and starts their reads on first use. */
export function useEditorAutocomplete() {
  const value = useContext(EditorAutocompleteContext);
  const { requestSlashCommands } = value;
  useEffect(() => {
    requestSlashCommands();
  }, [requestSlashCommands]);
  return value;
}
