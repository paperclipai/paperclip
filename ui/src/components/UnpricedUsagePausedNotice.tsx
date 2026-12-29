import type { Agent } from "@paperclipai/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PauseCircle } from "lucide-react";
import { budgetsApi } from "@/api/budgets";
import { describeError } from "@/api/errors";
import { Link } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { InlineBanner } from "./InlineBanner";
import { Button } from "./ui/button";

export function UnpricedUsagePausedNotice({ agent }: { agent: Agent }) {
  const queryClient = useQueryClient();
  const usage = useQuery({
    queryKey: queryKeys.budgets.agentUnpricedUsage(agent.companyId, agent.id),
    queryFn: ({ signal }) => budgetsApi.agentUnpricedUsage(agent.companyId, agent.id, { signal }),
  });
  const policies = usage.data?.policies ?? [];
  const models = usage.data?.models ?? [];
  const newAgent = usage.data?.cause === "new_agent";
  const allow = useMutation({
    mutationFn: async () => {
      for (const { scopeType, scopeId, metric, windowKind } of policies) {
        await budgetsApi.upsertPolicy(agent.companyId, { scopeType, scopeId, metric, windowKind, unpricedUsagePolicy: "allow" });
      }
    },
    onSettled: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: ["budgets"] }),
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(agent.companyId) }),
    ]),
  });
  const budgets = policies.length === 1
    ? policies[0]!.scopeType === "company" ? "the company budget" : `the ${policies[0]!.scopeName} budget`
    : "the budgets that cover this agent";

  return (
    <div data-testid="issue-assignee-paused-notice" className="mb-3">
      <InlineBanner
        tone="warning"
        icon={PauseCircle}
        compact
        title={<><span className="font-medium">{agent.name}</span> is paused: {newAgent ? "another agent created it, and this budget has usage with no known price" : models.length > 0 ? `${models.join(", ")} ${models.length === 1 ? "has" : "have"} no known price` : "its model has no known price"}.</>}
        actions={
          <>
            <Button size="sm" variant="outline" asChild>
              <Link to="/activity/budgets" data-testid="unpriced-usage-review">Review budget</Link>
            </Button>
            {policies.length > 0 ? (
              <Button size="sm" disabled={allow.isPending} onClick={() => allow.mutate()} data-testid="unpriced-usage-allow">
                {allow.isPending ? "Allowing…" : "Allow unpriced usage"}
              </Button>
            ) : null}
          </>
        }
      >
        <p>
          {newAgent ? `It waits so that unknown costs can’t grow in ${budgets}.` : `Paperclip can’t count this cost toward ${budgets}.`} Your messages are saved.
          {policies.length > 0 ? " If you allow it, unknown costs no longer stop any agent under this budget." : ""}
        </p>
        {allow.error ? <p role="alert" className="mt-1 text-destructive">{describeError(allow.error).body}</p> : null}
      </InlineBanner>
    </div>
  );
}
