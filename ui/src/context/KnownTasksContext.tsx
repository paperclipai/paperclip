import { createContext, useContext, useMemo, type ReactNode } from "react";
import { taskStatusIconProps, type TaskStatusPresentationInput } from "@/lib/task-status-presentation";

type KnownTask = Partial<TaskStatusPresentationInput> & { issueId?: string | null; identifier?: string | null };

const KnownTasksContext = createContext<ReadonlyMap<string, TaskStatusPresentationInput> | null>(null);

export function KnownTasksProvider({ tasks, children }: { tasks: readonly KnownTask[]; children: ReactNode }) {
  const statuses = useMemo(() => {
    const byRef = new Map<string, TaskStatusPresentationInput>();
    for (const task of tasks) {
      if (!task.status) continue;
      const presentation = taskStatusIconProps({ ...task, status: task.status });
      if (task.issueId) byRef.set(task.issueId, presentation);
      if (task.identifier) byRef.set(task.identifier, presentation);
    }
    return byRef;
  }, [tasks]);
  return <KnownTasksContext.Provider value={statuses}>{children}</KnownTasksContext.Provider>;
}

export function useKnownTaskStatus(ref: string) {
  return useContext(KnownTasksContext)?.get(ref) ?? null;
}
