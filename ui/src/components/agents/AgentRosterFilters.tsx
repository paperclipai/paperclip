import { uiStyle } from "@/lib/ui-refresh";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Filter, User } from "lucide-react";
import type { Agent } from "@paperclipai/shared";
import { getAdapterDisplay } from "@/adapters/adapter-display-registry";
import { accessApi } from "@/api/access";
import { aiConnectionsApi } from "@/api/ai-connections";
import {
  agentRosterFilterFields,
  buildAgentRosterIndex,
  countActiveAgentRosterFilters,
  emptyAgentRosterFilters,
  matchesAgentRosterFilters,
  normalizeAgentRosterFilters,
  searchAgentRosterFilterOptions,
  toggleAgentRosterFilterValue,
  type AgentRosterFilterField,
  type AgentRosterFilters as FilterState,
  type AgentRosterOption,
} from "@/lib/agent-roster-filters";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { FilterGroup, FilterRow } from "@/components/CollectionFilterOptions";
import { deriveInitials } from "@/components/Identity";
import { AgentStatusCapsule } from "@/components/StatusBadge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { FlyoutAppearanceProvider, FlyoutHeader } from "@/components/ui/flyout";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

const emptyAgents: Agent[] = [];
const labels: Record<AgentRosterFilterField, string> = {
  model: "Model",
  status: "Status",
  harness: "Harness",
  connection: "Connection",
  createdBy: "Created by",
};
const searchLabels: Record<AgentRosterFilterField, string> = {
  model: "models",
  status: "statuses",
  harness: "harnesses",
  connection: "connections",
  createdBy: "creators",
};
const emptyQueries: Record<AgentRosterFilterField, string> = {
  model: "",
  status: "",
  harness: "",
  connection: "",
  createdBy: "",
};

function renderOptionIcon(field: AgentRosterFilterField, option: AgentRosterOption): ReactNode {
  if (field === "status") {
    return <AgentStatusCapsule status={option.value} />;
  }
  if (field === "harness") {
    const Icon = getAdapterDisplay(option.value).icon;
    return <Icon />;
  }
  if (field === "createdBy") {
    if (option.value === "unknown") {
      return <User />;
    }
    return (
      <Avatar size="xs">
        {option.avatarUrl ? <AvatarImage src={option.avatarUrl} alt="" /> : null}
        <AvatarFallback>{deriveInitials(option.label)}</AvatarFallback>
      </Avatar>
    );
  }
  return undefined;
}

/** Page-owned state keeps filters when switching views and isolates them by company. */
export function useAgentRosterFilters(companyId: string | null, agents: Agent[] = emptyAgents) {
  const [selection, setSelection] = useState({ companyId, filters: emptyAgentRosterFilters });
  const rawFilters = selection.companyId === companyId ? selection.filters : emptyAgentRosterFilters;
  const accounts = useQuery({
    queryKey: ["ai-connections", companyId],
    queryFn: () => aiConnectionsApi.list(companyId!),
    enabled: !!companyId,
  });
  const userDirectory = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId ?? ""),
    queryFn: () => accessApi.listUserDirectory(companyId!),
    enabled: !!companyId,
  });
  const index = useMemo(
    () => buildAgentRosterIndex(agents, accounts.data, userDirectory.data?.users),
    [agents, accounts.data, userDirectory.data?.users],
  );
  const filters = useMemo(
    () => normalizeAgentRosterFilters(rawFilters, index.options),
    [rawFilters, index.options],
  );
  const activeCount = countActiveAgentRosterFilters(filters);
  const matches = useCallback(
    (agent: Agent) => matchesAgentRosterFilters(index.byAgentId.get(agent.id), filters),
    [index, filters],
  );
  return {
    filters,
    options: index.options,
    activeCount,
    onChange: (next: FilterState) => setSelection({ companyId, filters: next }),
    matches,
    connectionError: accounts.error,
    retryConnections: () => void accounts.refetch(),
    creatorError: userDirectory.error,
    retryCreators: () => void userDirectory.refetch(),
  };
}

export function AgentRosterFilters({
  filters,
  options,
  onChange,
  activeCount,
  count,
  connectionError,
  retryConnections,
  creatorError,
  retryCreators,
  compact = false,
}: {
  filters: FilterState;
  options: Record<AgentRosterFilterField, AgentRosterOption[]>;
  onChange: (filters: FilterState) => void;
  activeCount: number;
  count: number;
  compact?: boolean;
  connectionError?: unknown;
  retryConnections: () => void;
  creatorError?: unknown;
  retryCreators?: () => void;
}) {
  const [queries, setQueries] = useState<Record<AgentRosterFilterField, string>>(emptyQueries);

  return (
    <FlyoutAppearanceProvider appearance="refreshed">
      <div
        data-canonical-toolbar="agent-filters"
        role="toolbar"
        aria-label="Agent filters"
        className={cn("flex flex-wrap items-center gap-3", !compact && "justify-between")}
      >
        <Popover onOpenChange={(open) => { if (!open) setQueries(emptyQueries); }}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant={compact ? "outline" : "ghost"}
              size="icon"
              aria-label="Filter agents"
              title={activeCount ? `Filters: ${activeCount}` : "Filter agents"}
              data-active={activeCount > 0}
              className={cn(
                "relative shrink-0",
                compact && "design-toolbar-button design-toolbar-icon",
                activeCount > 0 && uiStyle("text-blue-600 dark:text-blue-400", "text-info"),
              )}
            >
              <Filter className="size-3.5" aria-hidden />
              {activeCount > 0 && (
                <span
                  aria-hidden
                  className={`absolute -right-1 -top-1 ${uiStyle("flex size-3.5 items-center justify-center rounded-full bg-blue-600 text-(length:--text-nano) font-bold text-white", "count-badge count-compact count-filter")}`}
                >
                  {activeCount}
                </span>
              )}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            aria-label="Agent filter choices"
            align="start"
            collisionPadding={8}
            className="task-filters-popover"
          >
            <FlyoutHeader className="task-filters-header">
              <span>Filters{activeCount > 0 ? ` (${activeCount})` : ""}</span>
              {activeCount > 0 ? (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    onChange(emptyAgentRosterFilters);
                    setQueries(emptyQueries);
                  }}
                >
                  Clear filters
                </Button>
              ) : null}
            </FlyoutHeader>
            <div className="task-filters-grid">
              {agentRosterFilterFields.map((field) => {
                const selectedValues = filters[field];
                const selectedSet = new Set(selectedValues);
                const knownValues = new Set(options[field].map((option) => option.value));
                const missingSelected: AgentRosterOption[] = selectedValues
                  .filter((value) => !knownValues.has(value))
                  .map((value) => ({
                    value,
                    label: `Previously selected ${labels[field].toLowerCase()}`,
                  }));
                const allFieldOptions = [...missingSelected, ...options[field]];
                const visibleOptions = searchAgentRosterFilterOptions(allFieldOptions, queries[field]);
                return (
                  <FilterGroup
                    key={field}
                    title={labels[field]}
                    optionsKey={field}
                    searchLabel={searchLabels[field]}
                    query={queries[field]}
                    onQueryChange={(value) => setQueries((current) => ({ ...current, [field]: value }))}
                  >
                    {visibleOptions.map((option) => (
                      <FilterRow
                        key={option.value}
                        label={option.label}
                        checked={selectedSet.has(option.value)}
                        onToggle={() =>
                          onChange({
                            ...filters,
                            [field]: toggleAgentRosterFilterValue(selectedValues, option.value),
                          })
                        }
                        icon={renderOptionIcon(field, option)}
                      />
                    ))}
                    {!visibleOptions.length ? (
                      <p className="task-filter-empty">
                        {queries[field].trim()
                          ? `No ${searchLabels[field]} match.`
                          : `No ${searchLabels[field]} available.`}
                      </p>
                    ) : null}
                  </FilterGroup>
                );
              })}
            </div>
          </PopoverContent>
        </Popover>
        {!compact && <span className="text-xs text-muted-foreground">{count} {count === 1 ? "agent" : "agents"}</span>}
        {!!connectionError && (
          <p role="alert" className="basis-full text-xs text-destructive">
            Connection names couldn’t be loaded.{" "}
            <Button variant="link" size="sm" onClick={retryConnections}>Retry</Button>
          </p>
        )}
        {!!creatorError && retryCreators && (
          <p role="alert" className="basis-full text-xs text-destructive">
            Creator names couldn’t be loaded.{" "}
            <Button variant="link" size="sm" onClick={retryCreators}>Retry</Button>
          </p>
        )}
      </div>
    </FlyoutAppearanceProvider>
  );
}
