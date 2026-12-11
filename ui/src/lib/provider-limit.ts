import { useEffect, useState } from "react";
import type { Agent, AgentProviderLimit } from "@paperclipai/shared";

export function formatLimitCountdown(resetAt: string | Date, now: number): string | null {
  const target = typeof resetAt === "string" ? Date.parse(resetAt) : resetAt.getTime();
  if (!Number.isFinite(target)) return null;
  const remainingMs = target - now;
  if (remainingMs <= 0) return null;
  const totalSeconds = Math.ceil(remainingMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.ceil(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  return minutes > 0 ? `${hours}h${String(minutes).padStart(2, "0")}m` : `${hours}h`;
}

export function activeProviderLimit(
  agent: Pick<Agent, "providerLimit"> | null | undefined,
  now: number,
): AgentProviderLimit | null {
  const limit = agent?.providerLimit;
  if (!limit) return null;
  const resetAt = Date.parse(limit.resetAt);
  return Number.isFinite(resetAt) && resetAt > now ? limit : null;
}

export function useCountdownNow(resetAt: string | null | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!resetAt) return;
    const target = Date.parse(resetAt);
    if (!Number.isFinite(target)) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      const current = Date.now();
      setNow(current);
      const remaining = target - current;
      if (remaining <= 0) return;
      timer = setTimeout(schedule, remaining <= 60_000 ? 1000 : Math.min(30_000, remaining - 59_000));
    };
    schedule();
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [resetAt]);
  return now;
}
