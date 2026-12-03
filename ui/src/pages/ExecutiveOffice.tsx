import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import { Bot, CircleAlert, Plus, Send } from "lucide-react";
import { Link } from "@/lib/router";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useToast } from "../context/ToastContext";
import { agentsApi } from "../api/agents";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import { AgentAvatar } from "../components/AgentAvatar";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState } from "../components/QueryView";
import { FbosPageHeader } from "../components/fbos/FbosPageHeader";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { NativeSelect } from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  FBOS_EXECUTIVE_COUNCIL,
  agentRuntimeLabel,
  executiveCouncilCoverage,
  findAgentForExecutiveRole,
  type FbosExecutiveRole,
} from "../lib/fbos";
import { timeAgo } from "../lib/timeAgo";

function agentStatusVariant(status: Agent["status"]): "default" | "secondary" | "destructive" | "outline" {
  if (status === "error") return "destructive";
  if (status === "paused" || status === "pending_approval") return "secondary";
  if (status === "active" || status === "running") return "default";
  return "outline";
}

export function ExecutiveOffice() {
  const { selectedCompanyId, selectedCompany, loading } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const [assigning, setAssigning] = useState<{ role: FbosExecutiveRole; agent: Agent } | null>(null);

  useEffect(() => {
    setBreadcrumbs([{ label: "Executive Office" }]);
  }, [setBreadcrumbs]);

  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const agents = agentsQuery.data ?? [];
  const coverage = useMemo(() => executiveCouncilCoverage(agents), [agents]);
  const staffed = useMemo(
    () =>
      FBOS_EXECUTIVE_COUNCIL.map((role) => ({ role, agent: findAgentForExecutiveRole(agents, role) })).filter(
        (entry): entry is { role: FbosExecutiveRole; agent: Agent } => entry.agent !== null,
      ),
    [agents],
  );

  if (loading) return <PageSkeleton variant="dashboard" />;
  if (agentsQuery.error) {
    return (
      <QueryErrorState
        error={agentsQuery.error}
        size="page"
        action="load the executive office"
        onRetry={() => void agentsQuery.refetch()}
      />
    );
  }

  return (
    <div className="space-y-6">
      <FbosPageHeader
        eyebrow="Central AI Executive Office"
        title="Executive Council"
        description={
          selectedCompany
            ? `Executive seats for ${selectedCompany.name}. A seat is only shown as staffed when a real agent fills it; nothing here is simulated.`
            : "Executive seats for the group. A seat is only shown as staffed when a real agent fills it."
        }
        actions={
          <Button size="sm" variant="outline" asChild>
            <Link to="/agents/new">
              <Plus className="mr-1.5 h-3.5 w-3.5" />
              Create agent
            </Link>
          </Button>
        }
      />

      <div className="grid gap-3 sm:grid-cols-3">
        <Card className="px-5 py-4">
          <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Council coverage</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
            {coverage.configured}
            <span className="text-base font-normal text-muted-foreground"> / {coverage.total}</span>
          </p>
          <p className="mt-1 text-xs text-muted-foreground">Seats filled by an existing agent</p>
        </Card>
        <Card className="px-5 py-4">
          <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">AI workforce</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">{agents.length}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {agents.filter((agent) => agent.status === "running").length} running now
          </p>
        </Card>
        <Card className="px-5 py-4">
          <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">Governance</p>
          <p className="mt-1 text-sm font-medium text-foreground">Human approval required</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Executives propose; the founder decides high-impact actions in the Approval Centre.
          </p>
        </Card>
      </div>

      <section aria-label="Executive seats" className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {FBOS_EXECUTIVE_COUNCIL.map((role) => {
          const agent = findAgentForExecutiveRole(agents, role);
          return (
            <Card key={role.key} className="px-5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <span className="inline-flex items-center gap-1.5 rounded-sm border border-fbos-gold-border bg-fbos-gold-soft px-1.5 py-0.5 text-xs font-semibold text-fbos-gold-foreground">
                    {role.abbreviation}
                  </span>
                  <h2 className="mt-2 text-sm font-semibold text-foreground">{role.title}</h2>
                </div>
                {agent ? (
                  <Badge variant={agentStatusVariant(agent.status)}>{agentRuntimeLabel(agent)}</Badge>
                ) : (
                  <Badge variant="outline">Configuration required</Badge>
                )}
              </div>

              <p className="mt-2 text-sm text-muted-foreground">{role.mandate}</p>

              {agent ? (
                <div className="mt-4 space-y-3">
                  <div className="flex items-center gap-2.5">
                    <AgentAvatar agent={agent} size={32} />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground">{agent.name}</p>
                      <p className="truncate text-xs text-muted-foreground">
                        {agent.adapterType}
                        {agent.lastHeartbeatAt ? ` · last active ${timeAgo(agent.lastHeartbeatAt)}` : " · no runs yet"}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" onClick={() => setAssigning({ role, agent })}>
                      <Send className="mr-1.5 h-3.5 w-3.5" />
                      Assign work
                    </Button>
                    <Button size="sm" variant="outline" asChild>
                      <Link to={`/agents/${agent.id}`}>Open agent</Link>
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="mt-4 space-y-3">
                  <ul className="space-y-1 text-xs text-muted-foreground">
                    {role.responsibilities.map((item) => (
                      <li key={item} className="flex gap-1.5">
                        <span aria-hidden="true" className="mt-1 size-1 shrink-0 rounded-full bg-fbos-gold" />
                        {item}
                      </li>
                    ))}
                  </ul>
                  <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-2.5">
                    <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <p className="text-xs text-muted-foreground">
                      No agent holds this seat. Create one with the title “{role.title}” and it will appear here.
                    </p>
                  </div>
                  <Button size="sm" variant="outline" asChild>
                    <Link to="/agents/new">
                      <Plus className="mr-1.5 h-3.5 w-3.5" />
                      Create {role.abbreviation}
                    </Link>
                  </Button>
                </div>
              )}
            </Card>
          );
        })}
      </section>

      <Card className="px-6">
        <h2 className="text-sm font-semibold text-foreground">How an executive proposal moves</h2>
        <ol className="mt-3 grid gap-3 text-sm text-muted-foreground md:grid-cols-4">
          <li className="rounded-md border border-border p-3">
            <span className="text-xs font-semibold uppercase tracking-wider text-fbos-accent">1 · Brief</span>
            <p className="mt-1">You assign the request to an executive as a real task in its company.</p>
          </li>
          <li className="rounded-md border border-border p-3">
            <span className="text-xs font-semibold uppercase tracking-wider text-fbos-accent">2 · Execute</span>
            <p className="mt-1">The agent runs through the configured adapter and records its work and spend.</p>
          </li>
          <li className="rounded-md border border-border p-3">
            <span className="text-xs font-semibold uppercase tracking-wider text-fbos-accent">3 · Review</span>
            <p className="mt-1">High-impact actions raise an approval instead of executing directly.</p>
          </li>
          <li className="rounded-md border border-border p-3">
            <span className="text-xs font-semibold uppercase tracking-wider text-fbos-accent">4 · Decide</span>
            <p className="mt-1">You approve, reject or request changes; the decision is written to the audit trail.</p>
          </li>
        </ol>
        {staffed.length === 0 ? (
          <p className="mt-4 flex items-center gap-2 text-xs text-muted-foreground">
            <Bot className="h-3.5 w-3.5" />
            No executive agents exist in this company yet, so the council cannot run.
          </p>
        ) : null}
      </Card>

      {assigning ? (
        <AssignWorkDialog
          open={!!assigning}
          onOpenChange={(open) => {
            if (!open) setAssigning(null);
          }}
          role={assigning.role}
          agent={assigning.agent}
          companyId={assigning.agent.companyId}
        />
      ) : null}
    </div>
  );
}

function AssignWorkDialog({
  open,
  onOpenChange,
  role,
  agent,
  companyId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  role: FbosExecutiveRole;
  agent: Agent;
  companyId: string;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [title, setTitle] = useState("");
  const [brief, setBrief] = useState("");
  const [priority, setPriority] = useState("medium");

  const createTask = useMutation({
    mutationFn: () =>
      issuesApi.create(companyId, {
        title: title.trim(),
        description: brief.trim(),
        priority,
        assigneeAgentId: agent.id,
      }),
    onSuccess: (issue) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(companyId) });
      pushToast({
        title: "Work assigned",
        body: `${agent.name} was assigned “${issue.title ?? title.trim()}”.`,
        tone: "success",
        action: { label: "Open task", href: `/issues/${issue.identifier ?? issue.id}` },
      });
      setTitle("");
      setBrief("");
      onOpenChange(false);
    },
    onError: (error) => {
      pushToast({
        title: "Could not assign the work",
        body: error instanceof Error ? error.message : "The task could not be created.",
        tone: "error",
      });
    },
  });

  const canSubmit = title.trim().length > 0 && !createTask.isPending;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Assign work to the {role.abbreviation}</DialogTitle>
          <DialogDescription>
            This creates a real task assigned to {agent.name}. The agent only acts if its runtime is configured.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSubmit) createTask.mutate();
          }}
        >
          <div className="space-y-1.5">
            <label htmlFor="fbos-assign-title" className="text-sm font-medium text-foreground">
              Task title
            </label>
            <Input
              id="fbos-assign-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={`e.g. Prepare a marketing strategy for ${role.abbreviation}`}
              autoFocus
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="fbos-assign-brief" className="text-sm font-medium text-foreground">
              Brief
            </label>
            <Textarea
              id="fbos-assign-brief"
              value={brief}
              onChange={(event) => setBrief(event.target.value)}
              placeholder="What the executive should produce, the constraints, and who it is for."
              rows={5}
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="fbos-assign-priority" className="text-sm font-medium text-foreground">
              Priority
            </label>
            <NativeSelect id="fbos-assign-priority" value={priority} onChange={(event) => setPriority(event.target.value)}>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="critical">Critical</option>
            </NativeSelect>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {createTask.isPending ? "Assigning…" : "Assign task"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
