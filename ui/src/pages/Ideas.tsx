import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { IDEA_KIND_LABELS, ideaTaskDescription, type Idea, type IdeaKind } from "@paperclipai/shared";
import { Lightbulb, Pencil, RotateCcw } from "lucide-react";
import { Link } from "@/lib/router";
import { ideasApi } from "../api/ideas";
import { issuesApi } from "../api/issues";
import { agentsApi } from "../api/agents";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useToastActions } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

type IdeaTab = "all" | "work" | "agent" | "workflow";

const TABS: { value: IdeaTab; label: string }[] = [
  { value: "all", label: "All" },
  { value: "work", label: "Work" },
  { value: "agent", label: "Agents" },
  { value: "workflow", label: "Workflow" },
];

function matchesTab(idea: Idea, tab: IdeaTab) {
  return tab === "all" || idea.kind === tab;
}

export function Ideas() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const [tab, setTab] = useState<IdeaTab>("all");
  const [showHandled, setShowHandled] = useState(false);

  useEffect(() => {
    setBreadcrumbs([{ label: "Ideas" }]);
  }, [setBreadcrumbs]);

  const ideasQuery = useQuery({
    queryKey: queryKeys.ideas.list(selectedCompanyId!),
    queryFn: () => ideasApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const ideasView = useQueryView(ideasQuery);

  const agentNames = useMemo(
    () => new Map((agentsQuery.data ?? []).map((agent) => [agent.id, agent.name])),
    [agentsQuery.data],
  );
  const ideas = ideasQuery.data ?? [];
  const open = ideas.filter((idea) => idea.status === "open");
  const handled = ideas.filter((idea) => idea.status !== "open");
  const visibleOpen = open.filter((idea) => matchesTab(idea, tab));
  const visibleHandled = handled.filter((idea) => matchesTab(idea, tab));
  const counts = Object.fromEntries(
    TABS.map(({ value }) => [value, open.filter((idea) => matchesTab(idea, value)).length]),
  ) as Record<IdeaTab, number>;

  if (!selectedCompanyId) {
    return <EmptyState placement="upper" icon={Lightbulb} message="Select an organization to see ideas." />;
  }
  if (ideasQuery.isLoading || ideasView.kind === "reconnecting") {
    return <PageSkeleton variant="list" />;
  }
  if (ideasView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={ideasView.error}
        action="load ideas"
        onRetry={ideasView.retry}
        retrying={ideasView.isFetching}
      />
    );
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h1 className="text-lg font-semibold text-foreground">Ideas</h1>
        <p className="text-sm text-muted-foreground">
          Ways your agents suggest to make the company better, biggest effect first. Open one to add comments.
        </p>
      </div>

      <GuidanceCard companyId={selectedCompanyId} />

      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2 border-b border-border">
          <Tabs value={tab} onValueChange={(value) => setTab(value as IdeaTab)}>
            <TabsList variant="line" className="p-0">
              {TABS.map(({ value, label }) => (
                <TabsTrigger key={value} value={value} className="px-3">
                  <span>{label}</span>
                  <span className="ml-1.5 text-(length:--text-micro) text-muted-foreground">{counts[value]}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>

        {visibleOpen.length === 0 ? (
          <EmptyState
            placement="upper"
            icon={Lightbulb}
            message={
              open.length === 0
                ? "No ideas yet. Agents suggest them as they work, using the guidance above."
                : "No open ideas of this kind."
            }
          />
        ) : (
          <ul className="divide-y divide-border rounded-md border border-border">
            {visibleOpen.map((idea) => (
              <IdeaRow
                key={idea.id}
                idea={idea}
                companyId={selectedCompanyId}
                authorName={idea.authorAgentId ? agentNames.get(idea.authorAgentId) ?? null : null}
              />
            ))}
          </ul>
        )}
      </div>

      {visibleHandled.length > 0 ? (
        <div className="space-y-2">
          <Button size="xs" variant="ghost" onClick={() => setShowHandled((value) => !value)}>
            {showHandled ? "Hide" : "Show"} handled ideas ({visibleHandled.length})
          </Button>
          {showHandled ? (
            <ul className="divide-y divide-border rounded-md border border-border">
              {visibleHandled.map((idea) => (
                <HandledRow key={idea.id} idea={idea} companyId={selectedCompanyId} />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function useInvalidateIdeas(companyId: string) {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: queryKeys.ideas.list(companyId) });
}

function IdeaRow({ idea, companyId, authorName }: { idea: Idea; companyId: string; authorName: string | null }) {
  const [expanded, setExpanded] = useState(false);
  const [comment, setComment] = useState("");
  const { pushToast } = useToastActions();
  const invalidate = useInvalidateIdeas(companyId);

  const accept = useMutation({
    mutationFn: async () => {
      const issue = await issuesApi.create(companyId, {
        title: idea.title,
        description: ideaTaskDescription(idea, comment),
      });
      await ideasApi.accept(idea.id, issue.id, comment);
      return issue;
    },
    onSuccess: (issue) => {
      void invalidate();
      pushToast({
        title: "Task made from the idea",
        body: idea.title,
        tone: "success",
        action: { label: "Open task", href: `/issues/${issue.identifier ?? issue.id}` },
      });
    },
    onError: (error) => {
      pushToast({ title: "Couldn't make the task", body: error instanceof Error ? error.message : undefined, tone: "error" });
    },
  });

  const dismiss = useMutation({
    mutationFn: () => ideasApi.dismiss(idea.id, comment),
    onSuccess: () => {
      void invalidate();
      pushToast({
        title: "Idea dismissed",
        body: idea.title,
        action: {
          label: "Undo",
          onClick: () => {
            void ideasApi.reopen(idea.id).then(() => invalidate());
          },
        },
      });
    },
    onError: (error) => {
      pushToast({ title: "Couldn't dismiss the idea", body: error instanceof Error ? error.message : undefined, tone: "error" });
    },
  });

  const busy = accept.isPending || dismiss.isPending;

  return (
    <li className="space-y-3 px-4 py-3">
      <div className="flex items-start gap-3">
        <Badge variant="outline" className="shrink-0">
          {IDEA_KIND_LABELS[idea.kind as IdeaKind] ?? idea.kind}
        </Badge>
        <button
          type="button"
          className="min-w-0 flex-1 space-y-1 text-left"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <div className="text-sm font-medium text-foreground">{idea.title}</div>
          <div className={expanded ? "text-sm text-muted-foreground whitespace-pre-wrap" : "text-sm text-muted-foreground line-clamp-2"}>
            {idea.why}
          </div>
          <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
            {idea.impact ? <span className="text-foreground">{idea.impact}</span> : null}
            {authorName ? <span>From {authorName}</span> : null}
          </div>
        </button>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="sm" onClick={() => accept.mutate()} disabled={busy}>
            {accept.isPending ? "Working…" : "Make it a task"}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => dismiss.mutate()} disabled={busy}>
            Dismiss
          </Button>
        </div>
      </div>
      {expanded ? (
        <Textarea
          value={comment}
          onChange={(event) => setComment(event.target.value)}
          placeholder="Add comments to send with it (optional)"
          maxLength={2000}
        />
      ) : null}
    </li>
  );
}

function HandledRow({ idea, companyId }: { idea: Idea; companyId: string }) {
  const invalidate = useInvalidateIdeas(companyId);
  const reopen = useMutation({
    mutationFn: () => ideasApi.reopen(idea.id),
    onSuccess: () => void invalidate(),
  });

  return (
    <li className="flex items-center gap-3 px-4 py-2">
      <Badge variant="secondary" className="shrink-0">
        {idea.status === "accepted" ? "Made a task" : "Dismissed"}
      </Badge>
      <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{idea.title}</span>
      {idea.status === "accepted" && idea.issueId ? (
        <Link to={`/issues/${idea.issueId}`} className="text-xs text-primary hover:underline">
          Open task
        </Link>
      ) : null}
      {idea.status === "dismissed" ? (
        <Button size="xs" variant="ghost" onClick={() => reopen.mutate()} disabled={reopen.isPending}>
          <RotateCcw />
          Undo
        </Button>
      ) : null}
    </li>
  );
}

function GuidanceCard({ companyId }: { companyId: string }) {
  const { pushToast } = useToastActions();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");

  const guidanceQuery = useQuery({
    queryKey: queryKeys.ideas.guidance(companyId),
    queryFn: () => ideasApi.getGuidance(companyId),
  });
  const guidance = guidanceQuery.data;

  const save = useMutation({
    mutationFn: (prompt: string) => ideasApi.setGuidance(companyId, prompt),
    onSuccess: (saved) => {
      queryClient.setQueryData(queryKeys.ideas.guidance(companyId), saved);
      setEditing(false);
      pushToast({ title: saved.isDefault ? "Guidance restored to the default" : "Guidance saved", tone: "success" });
    },
    onError: (error) => {
      pushToast({ title: "Couldn't save the guidance", body: error instanceof Error ? error.message : undefined, tone: "error" });
    },
  });

  return (
    <section className="space-y-3 rounded-md border border-border bg-card px-4 py-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <h2 className="text-sm font-medium text-foreground">What agents look for</h2>
          <p className="text-xs text-muted-foreground">
            Every agent reads this before it suggests an idea. Give them pointers on what matters to you.
          </p>
        </div>
        {!editing && guidance ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              setDraft(guidance.prompt);
              setEditing(true);
            }}
          >
            <Pencil />
            Edit
          </Button>
        ) : null}
      </div>

      {editing ? (
        <div className="space-y-2">
          <Textarea value={draft} onChange={(event) => setDraft(event.target.value)} maxLength={8000} autoFocus />
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={() => save.mutate(draft)} disabled={save.isPending}>
              {save.isPending ? "Saving…" : "Save"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)} disabled={save.isPending}>
              Cancel
            </Button>
            {guidance && !guidance.isDefault ? (
              <Button size="sm" variant="ghost" onClick={() => save.mutate("")} disabled={save.isPending}>
                Restore default
              </Button>
            ) : null}
          </div>
        </div>
      ) : guidance ? (
        <p className="text-sm text-foreground whitespace-pre-wrap">{guidance.prompt}</p>
      ) : (
        <p className="text-sm text-muted-foreground">Loading…</p>
      )}
    </section>
  );
}
