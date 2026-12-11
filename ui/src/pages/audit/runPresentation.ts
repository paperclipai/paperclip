import type { HeartbeatRun } from "@paperclipai/shared";
import { formatDurationMs } from "@/lib/utils";

export function formatRunDuration(run: Pick<HeartbeatRun, "startedAt" | "finishedAt">): string | null {
  if (!run.startedAt || !run.finishedAt) return null;
  const duration = new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime();
  return Number.isFinite(duration) ? formatDurationMs(duration) : null;
}

export function readableSource(source: string) {
  return source.replaceAll("_", " ");
}
