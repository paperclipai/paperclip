import type { DashboardRunActivityDay } from "@paperclipai/shared";

export function successRate(activity: readonly DashboardRunActivityDay[]): number | null {
  let succeeded = 0;
  let finished = 0;
  for (const day of activity) {
    succeeded += day.succeeded + day.recovered;
    finished += day.total - (day.pending ?? 0);
  }
  return finished > 0 ? Math.round((succeeded / finished) * 100) : null;
}

export function countCreatedSince(items: readonly { createdAt: Date | string }[], firstDay: string): number {
  const start = Date.parse(`${firstDay}T00:00:00.000Z`);
  return items.filter((item) => new Date(item.createdAt).getTime() >= start).length;
}
