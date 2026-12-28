import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, CircleArrowUp, Loader2 } from "lucide-react";
import type { Agent, ModelUpgradeRecommendation } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { agentConnection, agentDefaultModel, bulkAgentHarness } from "@/lib/bulk-agent-settings";
import { queryKeys } from "@/lib/queryKeys";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

export interface AgentModelUpgradeButtonProps {
  companyId: string;
  agent: Agent;
  upgrade: ModelUpgradeRecommendation;
  onUpgraded?: (updated: Agent) => void;
  defaultOpen?: boolean;
}

export function AgentModelUpgradeButton({
  companyId,
  agent,
  upgrade,
  onUpgraded,
  defaultOpen = false,
}: AgentModelUpgradeButtonProps) {
  const client = useQueryClient();
  const [open, setOpen] = useState(defaultOpen);
  const [upgrading, setUpgrading] = useState(false);
  const [error, setError] = useState("");
  const upgradingRef = useRef(false);

  async function handleUpgrade() {
    if (upgradingRef.current) return;
    upgradingRef.current = true;
    setUpgrading(true);
    setError("");
    try {
      const updated = await agentsApi.updateRuntimeSettings(
        agent.id,
        {
          harness: bulkAgentHarness(agent),
          model: upgrade.recommendedModel,
          expected: {
            model: agentDefaultModel(agent),
            aiConnection: agentConnection(agent) ?? null,
          },
        },
        companyId,
      );
      client.setQueryData<Agent[]>(queryKeys.agents.list(companyId), (current) =>
        current?.map((entry) => (entry.id === updated.id ? updated : entry)),
      );
      void client.invalidateQueries({ queryKey: queryKeys.agents.detail(agent.id) });
      void client.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
      setOpen(false);
      onUpgraded?.(updated);
    } catch (err) {
      setError(describeError(err).body);
    } finally {
      upgradingRef.current = false;
      setUpgrading(false);
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (upgradingRef.current) return;
        setOpen(nextOpen);
        if (!nextOpen) setError("");
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-info transition-colors hover:bg-info-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={`Upgrade ${agent.name} to ${upgrade.recommendedModel}`}
          title={`${upgrade.recommendedLabel} is available`}
        >
          <CircleArrowUp className="size-3.5" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 space-y-3 p-3.5">
        <div className="space-y-1.5">
          <p className="text-sm font-medium leading-snug text-foreground">
            {upgrade.recommendedLabel} is available. Do you want to upgrade {agent.name}?
          </p>
          <div className="flex flex-wrap items-center gap-1.5 rounded-md bg-muted/60 px-2.5 py-1.5 font-mono text-xs">
            <span className="text-muted-foreground">{upgrade.currentModel}</span>
            <ArrowRight className="size-3 shrink-0 text-muted-foreground" aria-label="to" />
            <span className="font-medium text-foreground">{upgrade.recommendedModel}</span>
          </div>
          <p className="text-xs text-muted-foreground">
            {upgrade.reason === "retired_replacement"
              ? "Replaces a retired model. Applies to future runs without interrupting active work."
              : "Newer version in the same model class. Applies to future runs without interrupting active work."}
          </p>
        </div>
        {error && (
          <p role="alert" className="rounded-md bg-danger-surface px-2.5 py-1.5 text-xs text-destructive">
            {error}
          </p>
        )}
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={upgrading}
            onClick={() => setOpen(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={upgrading}
            onClick={() => void handleUpgrade()}
          >
            {upgrading && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
            {upgrading ? "Upgrading…" : "Upgrade agent"}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
