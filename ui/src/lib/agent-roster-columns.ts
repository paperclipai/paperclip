export const agentRosterColumns = [
  { id: "status", label: "Status" },
  { id: "harness", label: "Harness" },
  { id: "model", label: "Default model" },
  { id: "connection", label: "Connection" },
  { id: "environment", label: "Environment" },
  { id: "lastRun", label: "Last run" },
  { id: "createdBy", label: "Created by" },
] as const;

export type AgentRosterColumnId = (typeof agentRosterColumns)[number]["id"];

export const allAgentRosterColumns: readonly AgentRosterColumnId[] = agentRosterColumns.map(
  (column) => column.id,
);

export const defaultAgentRosterColumns: readonly AgentRosterColumnId[] = [
  "harness",
  "model",
  "connection",
  "environment",
  "createdBy",
];

export function normalizeAgentRosterColumns(
  value: unknown,
  fallback: readonly AgentRosterColumnId[] = defaultAgentRosterColumns,
): AgentRosterColumnId[] {
  if (!Array.isArray(value)) return [...fallback];
  const selected = new Set(
    value.filter((id): id is AgentRosterColumnId =>
      allAgentRosterColumns.includes(id as AgentRosterColumnId),
    ),
  );
  return allAgentRosterColumns.filter((id) => selected.has(id));
}
