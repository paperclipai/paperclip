import { ListFilter, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { OVERVIEW_RANGES, isFilterActive, type OverviewFilter, type OverviewRange } from "./overview-data";

/** Today / 7 days / 30 days: one choice from a short fixed set. */
export function OverviewRangeControl({
  value,
  onChange,
}: {
  value: OverviewRange;
  onChange: (range: OverviewRange) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label="Range"
      className="flex items-center gap-0.5 rounded-lg border border-border bg-(--rf-raised) p-0.5"
    >
      {OVERVIEW_RANGES.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          onClick={() => onChange(option.value)}
          className="rounded-md px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground aria-checked:bg-(--rf-hover) aria-checked:font-medium aria-checked:text-foreground"
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export interface OverviewFilterOption {
  id: string;
  name: string;
}

type FilterKey = keyof OverviewFilter;

const FILTER_GROUPS: ReadonlyArray<{ key: FilterKey; label: string; plural: string }> = [
  { key: "agentIds", label: "Agent", plural: "agents" },
  { key: "projectIds", label: "Project", plural: "projects" },
];

function toggle(list: string[], id: string): string[] {
  return list.includes(id) ? list.filter((value) => value !== id) : [...list, id];
}

/** The Filter button and its menu of agents and projects. */
export function OverviewFilterMenu({
  filter,
  onChange,
  agents,
  projects,
}: {
  filter: OverviewFilter;
  onChange: (filter: OverviewFilter) => void;
  agents: OverviewFilterOption[];
  projects: OverviewFilterOption[];
}) {
  const options: Record<FilterKey, OverviewFilterOption[]> = { agentIds: agents, projectIds: projects };
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" className="text-muted-foreground aria-expanded:bg-accent aria-expanded:text-foreground">
          <ListFilter aria-hidden />
          Filter
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex max-h-96 w-64 flex-col gap-2 overflow-y-auto rounded-lg p-1 shadow-(--rf-overlay-shadow)">
        {FILTER_GROUPS.map((group) => (
          <div key={group.key} className="flex flex-col">
            <span className="px-2.5 pb-1 pt-2 text-xs text-(--rf-ink-3)">{group.label}</span>
            {options[group.key].length === 0 ? (
              <span className="px-2.5 py-1.5 text-sm text-muted-foreground">No {group.plural}</span>
            ) : (
              options[group.key].map((option) => {
                const checked = filter[group.key].includes(option.id);
                const id = `overview-filter-${group.key}-${option.id}`;
                return (
                  <label
                    key={option.id}
                    htmlFor={id}
                    className="flex h-8 cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-sm text-foreground hover:bg-(--rf-hover)"
                  >
                    <Checkbox
                      id={id}
                      checked={checked}
                      onCheckedChange={() => onChange({ ...filter, [group.key]: toggle(filter[group.key], option.id) })}
                    />
                    <span className="truncate">{option.name}</span>
                  </label>
                );
              })
            )}
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** One chip per active filter, plus Clear. Renders nothing when no filter is set. */
export function OverviewFilterChips({
  filter,
  onChange,
  agents,
  projects,
}: {
  filter: OverviewFilter;
  onChange: (filter: OverviewFilter) => void;
  agents: OverviewFilterOption[];
  projects: OverviewFilterOption[];
}) {
  if (!isFilterActive(filter)) return null;
  const names: Record<FilterKey, Map<string, string>> = {
    agentIds: new Map(agents.map((agent) => [agent.id, agent.name])),
    projectIds: new Map(projects.map((project) => [project.id, project.name])),
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {FILTER_GROUPS.filter((group) => filter[group.key].length > 0).map((group) => {
        const ids = filter[group.key];
        const value = ids.length > 2
          ? `${ids.length} ${group.plural}`
          : ids.map((id) => names[group.key].get(id) ?? "Unknown").join(", ");
        return (
          <div key={group.key} className="flex h-7 items-center overflow-hidden rounded-md border border-border text-xs">
            <span className="flex h-full items-center px-2 text-muted-foreground">{group.label}</span>
            <span className="flex h-full items-center border-l border-border px-2 text-(--rf-ink-3)">{ids.length > 1 ? "is any of" : "is"}</span>
            <span className="flex h-full items-center border-l border-border px-2 text-foreground">{value}</span>
            <button
              type="button"
              aria-label={`Remove the ${group.label.toLowerCase()} filter`}
              onClick={() => onChange({ ...filter, [group.key]: [] })}
              className="flex h-full items-center border-l border-border px-1.5 text-(--rf-ink-3) hover:bg-(--rf-raised) hover:text-foreground"
            >
              <X className="size-3" aria-hidden />
            </button>
          </div>
        );
      })}
      <button
        type="button"
        onClick={() => onChange({ agentIds: [], projectIds: [] })}
        className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
      >
        Clear
      </button>
    </div>
  );
}
