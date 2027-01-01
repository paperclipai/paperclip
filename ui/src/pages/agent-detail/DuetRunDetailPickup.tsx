import { useLayoutEffect, useState } from "react";
import { hashKey, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { HeartbeatRun } from "@paperclipai/shared";
import { DuetRunPickup } from "@/components/DuetRunPickup";
import { InlineBanner } from "@/components/InlineBanner";
import { Button } from "@/components/ui/button";
import { queryKeys } from "@/lib/queryKeys";

export function isDuetRun(run: HeartbeatRun) {
  return run.driverKind === "claude_duet_mcp" || hasPickupInstructions(run);
}

function hasPickupInstructions(run: HeartbeatRun) {
  return run.execution?.manualPickup === "claude_duet" || run.execution?.cause === "duet_task_access"
    || run.execution?.cause === "duet_offer_expired";
}

function matchesRun(run: HeartbeatRun, expected: HeartbeatRun) {
  return !run.redacted && !run.execution?.successorRunId && run.id === expected.id &&
    run.agentId === expected.agentId && run.companyId === expected.companyId;
}

export function DuetRunDetailPickup({ initialRun, detail, stopping }: {
  initialRun: HeartbeatRun;
  detail: UseQueryResult<HeartbeatRun>;
  stopping: boolean;
}) {
  const client = useQueryClient();
  const [read, setRead] = useState<HeartbeatRun | "failed">();
  useLayoutEffect(() => {
    const cache = client.getQueryCache();
    const key = queryKeys.runDetail(initialRun.id);
    const hash = hashKey(key);
    return cache.subscribe(event => {
      if (event.type !== "updated" || event.query.queryHash !== hash) return;
      const { action } = event;
      if (action.type === "success" && !action.manual) setRead(client.getQueryData<HeartbeatRun>(key));
      if (action.type === "failed" || action.type === "error" || action.type === "pause") setRead("failed");
    });
  }, [client, initialRun.id]);

  const run = detail.data ?? initialRun;
  if (stopping || !hasPickupInstructions(run) || !matchesRun(run, initialRun)) return null;
  if (read === "failed" || detail.isError || detail.isPaused) {
    return <InlineBanner tone="warning" compact actions={
      <Button size="sm" variant="outline" disabled={detail.isFetching} onClick={() => void detail.refetch()}>
        {detail.isFetching ? "Checking…" : "Reload details"}
      </Button>
    }>
      Paperclip couldn’t refresh this run. The status may be out of date. Reload details before sending a saved pickup prompt.
    </InlineBanner>;
  }
  if (!read || !matchesRun(read, run) || read.status !== run.status || read.execution?.phase !== run.execution?.phase ||
    read.execution?.manualPickup !== run.execution?.manualPickup) return null;
  return <DuetRunPickup activeRun={read} />;
}
