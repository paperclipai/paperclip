import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { IssueStatus } from "@paperclipai/shared";

interface KnownTask {
  issueId?: string | null;
  identifier?: string | null;
  status?: IssueStatus | null;
}

const KnownTasksContext = createContext<ReadonlyMap<string, IssueStatus> | null>(null);

export function KnownTasksProvider({ tasks, children }: { tasks: readonly KnownTask[]; children: ReactNode }) {
  const statuses = useMemo(() => {
    const byRef = new Map<string, IssueStatus>();
    for (const { issueId, identifier, status } of tasks) {
      if (!status) continue;
      if (issueId) byRef.set(issueId, status);
      if (identifier) byRef.set(identifier, status);
    }
    return byRef;
  }, [tasks]);
  return <KnownTasksContext.Provider value={statuses}>{children}</KnownTasksContext.Provider>;
}

export function useKnownTaskStatus(ref: string) {
  return useContext(KnownTasksContext)?.get(ref);
}
