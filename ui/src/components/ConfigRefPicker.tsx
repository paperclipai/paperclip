import { useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { agentsApi } from "../api/agents";
import { projectsApi } from "../api/projects";
import { goalsApi } from "../api/goals";
import { toolsApi } from "../api/tools";
import { queryKeys } from "../lib/queryKeys";
import { useCompany } from "../context/CompanyContext";
import { InlineEntitySelector, type InlineEntityOption } from "./InlineEntitySelector";
import type { RefKind, RefNameResolver } from "./json-schema-form-extensions";

const HIDDEN_AGENT_STATUSES = new Set(["terminated"]);

/** Match a stored value (agent ID, URL key, or name) to an agent of the list. */
export function findAgentRef(agents: Array<{ id: string; name: string; urlKey?: string | null }>, value: string): string | null {
  const wanted = value.trim().toLowerCase();
  if (!wanted) return null;
  const agent = agents.find((a) => a.id === value)
    ?? agents.find((a) => (a.urlKey ?? "").toLowerCase() === wanted || a.name.toLowerCase() === wanted);
  return agent?.id ?? null;
}

const NOUNS: Record<RefKind, { one: string; many: string }> = {
  agent: { one: "agent", many: "agents" },
  project: { one: "project", many: "projects" },
  goal: { one: "goal", many: "goals" },
  connection: { one: "connection", many: "connections" },
};

/** The company's entities of one kind as picker options, loaded only when enabled. */
export function useRefOptions(kind: RefKind, enabled = true): { options: InlineEntityOption[]; isLoading: boolean } {
  const { selectedCompanyId } = useCompany();
  const companyId = selectedCompanyId ?? "";
  const on = Boolean(selectedCompanyId) && enabled;
  const agents = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: on && kind === "agent",
  });
  const projects = useQuery({
    queryKey: queryKeys.projects.list(companyId),
    queryFn: () => projectsApi.list(companyId),
    enabled: on && kind === "project",
  });
  const goals = useQuery({
    queryKey: queryKeys.goals.list(companyId),
    queryFn: () => goalsApi.list(companyId),
    enabled: on && kind === "goal",
  });
  const connections = useQuery({
    queryKey: queryKeys.tools.connections(companyId),
    queryFn: () => toolsApi.listConnections(companyId),
    enabled: on && kind === "connection",
  });

  return useMemo(() => {
    switch (kind) {
      case "agent":
        return {
          isLoading: agents.isLoading,
          options: (agents.data ?? [])
            .filter((a) => !HIDDEN_AGENT_STATUSES.has(a.status))
            .map((a) => ({ id: a.id, label: a.name, searchText: `${a.urlKey ?? ""} ${a.role ?? ""}` })),
        };
      case "project":
        return {
          isLoading: projects.isLoading,
          options: (projects.data ?? [])
            .filter((p) => !p.archivedAt)
            .map((p) => ({ id: p.id, label: p.name })),
        };
      case "goal":
        return {
          isLoading: goals.isLoading,
          options: (goals.data ?? []).map((g) => ({ id: g.id, label: g.title, searchText: g.level })),
        };
      case "connection":
        return {
          isLoading: connections.isLoading,
          options: (connections.data?.connections ?? []).map((c) => ({ id: c.id, label: c.name, searchText: `${c.uid} ${c.applicationId}` })),
        };
    }
  }, [kind, agents.data, agents.isLoading, projects.data, projects.isLoading, goals.data, goals.isLoading, connections.data, connections.isLoading]);
}

/** Resolve the stored value to an option ID: agents also match by name or URL key, connections by uid. */
function matchStored(kind: RefKind, options: InlineEntityOption[], raw: string): string | null {
  if (!raw) return null;
  if (options.some((o) => o.id === raw)) return raw;
  if (kind === "agent") {
    return findAgentRef(options.map((o) => ({ id: o.id, name: o.label, urlKey: (o.searchText ?? "").split(" ")[0] })), raw);
  }
  if (kind === "connection") return options.find((o) => (o.searchText ?? "").split(" ")[0] === raw)?.id ?? null;
  return null;
}

/**
 * Searchable picker of the selected company's agents, projects, goals, or
 * connections for plugin config fields. It stores the entity ID; the user
 * only ever sees names. A legacy value (an agent name or URL key) shows as
 * the matching entity; an unknown value stays visible until replaced.
 */
export function ConfigRefPicker({
  kind,
  value,
  onChange,
  disabled,
  label,
  isRequired,
}: {
  kind: RefKind;
  value: string | null;
  onChange: (next: string | undefined) => void;
  disabled?: boolean;
  label: string;
  isRequired?: boolean;
}) {
  const { options, isLoading } = useRefOptions(kind);
  const raw = value ?? "";
  const matched = matchStored(kind, options, raw);
  const unknown = raw && !matched && !isLoading ? raw : null;
  const noun = NOUNS[kind];
  const allOptions = useMemo(
    () => (unknown ? [{ id: unknown, label: `${unknown} (not a ${noun.one} of this company)` }, ...options] : options),
    [noun.one, options, unknown],
  );

  return (
    <InlineEntitySelector
      value={matched ?? unknown ?? ""}
      options={allOptions}
      placeholder={isLoading ? `Loading ${noun.many}...` : `Select a ${noun.one}`}
      noneLabel="None"
      noneAtTop
      hideNone={isRequired}
      searchPlaceholder={`Search ${noun.many}...`}
      emptyMessage={`No ${noun.many} found.`}
      onChange={(id) => onChange(id ? id : undefined)}
      openOnFocus={false}
      disabled={disabled || isLoading}
      mobileTitle={label || `Select a ${noun.one}`}
      triggerTestId={`config-ref-${kind}`}
      className="h-9 w-full justify-between bg-background font-normal"
      renderTriggerValue={(option) => (
        <>
          <span className={option ? "truncate" : "truncate text-muted-foreground"}>
            {option?.label ?? (isLoading ? `Loading ${noun.many}...` : `Select a ${noun.one}`)}
          </span>
          <ChevronDown className="ml-auto h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        </>
      )}
    />
  );
}

/** A resolver from entity IDs to names for the given kinds, loading only what is needed. */
export function useRefNameResolver(kinds: RefKind[]): RefNameResolver {
  const agents = useRefOptions("agent", kinds.includes("agent"));
  const projects = useRefOptions("project", kinds.includes("project"));
  const goals = useRefOptions("goal", kinds.includes("goal"));
  const connections = useRefOptions("connection", kinds.includes("connection"));
  return useCallback<RefNameResolver>((kind, id) => {
    const list = { agent: agents, project: projects, goal: goals, connection: connections }[kind].options;
    const matchedId = matchStored(kind, list, id);
    return list.find((o) => o.id === matchedId)?.label ?? null;
  }, [agents, projects, goals, connections]);
}
