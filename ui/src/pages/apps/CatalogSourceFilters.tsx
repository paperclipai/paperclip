import { AgentAvatar, type AvatarAgent } from "@/components/AgentAvatar";
import { TabFilters, type TabBarItem } from "@/components/TabBar";

export const CATALOG_SOURCES = ["all", "composio", "arcade", "installed"] as const;
export type CatalogSource = typeof CATALOG_SOURCES[number] | "agent";
export const CATALOG_SOURCE_NAMES = { composio: "Composio", arcade: "Arcade", executor: "Executor", installed: "Installed", all: "All" };

export type CatalogAgentFilter = AvatarAgent & { id: string; name: string };

export function CatalogSourceFilters({
  source,
  onChange,
  agentFilter,
}: {
  source: CatalogSource;
  onChange: (source: CatalogSource) => void;
  agentFilter?: CatalogAgentFilter | null;
}) {
  const items: TabBarItem<CatalogSource>[] = CATALOG_SOURCES.map((value) => ({
    value,
    label: CATALOG_SOURCE_NAMES[value],
  }));
  if (agentFilter) {
    items.push({
      value: "agent",
      label: (
        <span className="inline-flex items-center gap-1.5">
          Installed on{" "}
          <AgentAvatar agent={agentFilter} size={16} className="shrink-0" />
          <span className="max-w-40 truncate">{agentFilter.name}</span>
        </span>
      ),
    });
  }
  return <TabFilters label="App filters" size="standard" items={items} value={source} onValueChange={onChange} />;
}
