import { useRef, useState } from "react";
import {
  defaultAgentRosterColumns,
  normalizeAgentRosterColumns,
  type AgentRosterColumnId,
} from "@/lib/agent-roster-columns";
import {
  loadTaskCollectionPreferences,
  saveTaskCollectionPreferences,
} from "@/lib/task-collection-preferences";

const COLLECTION_KEY = "agents-roster";

export function useAgentRosterColumnPreferences(
  companyId: string | null | undefined,
  initialColumns: readonly AgentRosterColumnId[] = defaultAgentRosterColumns,
) {
  const location = companyId ? { companyId, collectionKey: COLLECTION_KEY } : undefined;
  const key = companyId ?? "";

  const load = () => {
    const fallback = { key, columns: [...initialColumns] };
    if (!location) return fallback;
    try {
      const saved = loadTaskCollectionPreferences({
        ...location,
        defaultColumns: [...initialColumns],
        defaultViewState: {},
        normalizeColumns: (value) => normalizeAgentRosterColumns(value, initialColumns),
        normalizeViewState: () => ({}),
      });
      return { key, columns: saved.columns };
    } catch {
      return fallback;
    }
  };

  const [state, setState] = useState(load);
  const current = state.key === key ? state : load();
  const latest = useRef(current);
  latest.current = current;

  const setColumns = (columns: readonly AgentRosterColumnId[]) => {
    const normalized = normalizeAgentRosterColumns(columns, initialColumns);
    const next = { key, columns: normalized };
    latest.current = next;
    setState(next);
    try {
      if (location) {
        saveTaskCollectionPreferences(location, { columns: next.columns, viewState: {} });
      }
    } catch {
      // Preferences are an enhancement; storage denial must not break the roster.
    }
  };

  const toggleColumn = (column: AgentRosterColumnId, enabled: boolean) => {
    const next = enabled
      ? [...latest.current.columns, column]
      : latest.current.columns.filter((id) => id !== column);
    setColumns(next);
  };

  const resetColumns = () => {
    setColumns(initialColumns);
  };

  return {
    columns: current.columns,
    setColumns,
    toggleColumn,
    resetColumns,
  };
}
