import { useQuery } from "@tanstack/react-query";
import { isUuidLike, type HeartbeatRun } from "@paperclipai/shared";
import { heartbeatsApi } from "@/api/heartbeats";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";

export function DuetReplacementLink({ run, runs, agentRouteId, successorId }: {
  run: HeartbeatRun;
  runs: HeartbeatRun[];
  agentRouteId: string;
  successorId: string;
}) {
  const listed = runs.find(candidate => candidate.id === successorId);
  const matches = (candidate: HeartbeatRun) => candidate.id === successorId && !candidate.redacted
    && candidate.companyId === run.companyId && candidate.agentId === run.agentId;
  const check = useQuery({
    queryKey: [...queryKeys.runDetail(successorId), "duet-replacement", run.companyId, run.agentId],
    queryFn: async ({ signal }) => isUuidLike(successorId) && matches(await heartbeatsApi.get(successorId, { signal })),
    enabled: !listed,
  });
  if (!listed && check.isPending) return null;
  if (listed ? !matches(listed) : check.isError || !check.data) {
    return <>The replacement run is unavailable for this agent.{" "}</>;
  }
  return (
    <>
      <Link className="underline" to={`/agents/${encodeURIComponent(agentRouteId)}/runs/${encodeURIComponent(successorId)}`}>
        View the replacement run
      </Link>{" "}
      for its current status and any pickup instructions.{" "}
    </>
  );
}
