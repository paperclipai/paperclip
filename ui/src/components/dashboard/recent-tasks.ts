import type { CompactIssue } from "@paperclipai/shared";

type RecentTask = Pick<CompactIssue, "scope" | "updatedAt">;

export function latestDashboardTasks<T extends RecentTask>(tasks: readonly T[], limit: number): T[] {
  const recent: { task: T; updatedAt: number }[] = [];
  for (const task of tasks) {
    if (task.scope === "chat" || task.scope === "channel") continue;

    const updatedAt = new Date(task.updatedAt).getTime();
    if (!Number.isFinite(updatedAt)) continue;

    const index = recent.findIndex((entry) => entry.updatedAt < updatedAt);
    if (index === -1) {
      if (recent.length < limit) recent.push({ task, updatedAt });
    } else {
      recent.splice(index, 0, { task, updatedAt });
      if (recent.length > limit) recent.pop();
    }
  }
  return recent.map(({ task }) => task);
}
