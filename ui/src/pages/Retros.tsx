import { useCallback, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RetroDecision, RetroDetail, RetroState, RetroSuggestion } from "@paperclipai/shared";
import { retrosApi, retroKeys } from "../api/retros";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Textarea } from "../components/ui/textarea";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState } from "../components/QueryView";
import { Link } from "../lib/router";
import { cn } from "../lib/utils";

const FILTERS = [
  { value: "pending", label: "Pending" },
  { value: "accepted", label: "Accepted" },
  { value: "rejected", label: "Rejected" },
  { value: "all", label: "All" },
] as const;
type Filter = typeof FILTERS[number]["value"];
const EMPTY_COPY: Record<Filter, [string, string]> = {
  all: ["No suggestions", "This retro has no suggestions to show."],
  pending: ["No pending suggestions", "Every available suggestion in this retro has been reviewed."],
  accepted: ["No accepted suggestions", "Accept a pending suggestion to include it in a change batch."],
  rejected: ["No rejected suggestions", "Suggestions you reject will appear here."],
};
const statusClass: Record<RetroState, string> = {
  running: "bg-(--rf-live-bg) text-(--rf-live)",
  completed: "bg-(--rf-done-bg) text-(--rf-done)",
  failed: "bg-(--rf-failed-bg) text-(--rf-failed)",
};
const dateLabel = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function Status({ status }: { status: RetroState }) {
  return <Badge className={statusClass[status]}>{status}</Badge>;
}

function UnifiedDiff({ diff }: { diff: string }) {
  return (
    <pre aria-label="Proposed unified diff" className="overflow-auto rounded-md border border-border bg-background p-2 font-mono text-xs">
      <code>{diff.split("\n").map((line, index) => {
        const tone = line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")
          ? "text-muted-foreground"
          : line.startsWith("+") ? "bg-(--rf-done-bg) text-(--rf-done)"
            : line.startsWith("-") ? "bg-(--rf-failed-bg) text-(--rf-failed)" : "";
        return <span key={index} className={cn("block min-w-max whitespace-pre", tone)}>{line || " "}</span>;
      })}</code>
    </pre>
  );
}

function SuggestionCard({ suggestion, name, busy, decide }: {
  suggestion: RetroSuggestion;
  name: string;
  busy: boolean;
  decide: (id: string, decision: RetroDecision) => void;
}) {
  const { id, title, targetPath, kind, severity, occurrences, diff, why, baseRef, decision, batchId } = suggestion;
  return (
    <article className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-background p-3">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <h4 className="text-sm font-semibold">{title}</h4>
          <span className="break-all text-xs text-muted-foreground" title={targetPath}>{kind === "prompt" ? `${name} → Instructions` : targetPath}</span>
        </div>
        <div className="flex flex-wrap gap-1">
          <Badge>{kind}</Badge>
          <Badge className={severity === "high" ? statusClass.failed : "bg-(--rf-held-bg) text-(--rf-held)"}>{severity}</Badge>
          <Badge variant="outline">{occurrences} occurrence{occurrences === 1 ? "" : "s"}</Badge>
        </div>
      </header>
      <UnifiedDiff diff={diff} />
      <details className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">Why this change?</summary>
        <p className="pt-2">{why}</p>
      </details>
      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
        <span title={baseRef} className="font-mono text-xs text-muted-foreground">Base {baseRef === "new file" ? baseRef : baseRef.slice(0, 8)}</span>
        <div className="flex items-center gap-2">
          {decision === "pending" ? (
            <>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => decide(id, "rejected")}>Reject</Button>
              <Button size="sm" disabled={busy} onClick={() => decide(id, "accepted")}>Accept</Button>
            </>
          ) : (
            <>
              <Badge className={decision === "accepted" ? statusClass.completed : ""}>{decision === "accepted" ? "Accepted" : "Rejected"}</Badge>
              {!batchId && <Button variant="ghost" size="sm" disabled={busy} aria-label={`Undo ${decision} decision`} onClick={() => decide(id, "pending")}>Undo</Button>}
            </>
          )}
        </div>
      </footer>
    </article>
  );
}

function PromptEditor({ saved, busy, save }: { saved: string; busy: boolean; save: (text: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? saved;
  return (
    <details className="rounded-lg border border-border bg-card p-3">
      <summary className="cursor-pointer text-sm font-medium">The prompt the retro agent runs with</summary>
      <div className="flex flex-col gap-3 pt-3">
        <Textarea aria-label="Retro prompt" rows={6} maxLength={12_000} value={text} onChange={(event) => setDraft(event.target.value)} className="font-mono" />
        <p className="text-xs text-muted-foreground">Paperclip adds the week's runs, the patterns it found and the answer format after this.</p>
        <div className="flex items-center justify-between gap-2">
          <Button variant="ghost" size="sm" disabled={busy || text === saved} onClick={() => setDraft(null)}>Undo changes</Button>
          <Button size="sm" disabled={busy || !text.trim() || text.trim() === saved} onClick={() => {
            save(text.trim());
            setDraft(text.trim());
          }}>Save prompt</Button>
        </div>
      </div>
    </details>
  );
}

export function RetroReview({ detail, busy, decide, apply }: {
  detail: RetroDetail;
  busy: boolean;
  decide: (id: string, decision: RetroDecision) => void;
  apply: () => void;
}) {
  const [filter, setFilter] = useState<Filter>("pending");
  const { agents, suggestions, batches } = detail;
  const pending = suggestions.filter(item => item.decision === "pending").length;
  const accepted = suggestions.filter(item => item.decision === "accepted");
  const rejected = suggestions.length - pending - accepted.length;
  const filtered = suggestions.filter(item => filter === "all" || item.decision === filter);
  const applicable = accepted.filter(item => !item.batchId || batches.some(batch => batch.id === item.batchId && batch.status === "running"));
  const promptCount = applicable.filter(item => item.kind === "prompt").length;
  const skillCount = applicable.length - promptCount;
  const [emptyTitle, emptyText] = EMPTY_COPY[filter];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-1">
          <strong className="text-sm">{suggestions.length - pending} of {suggestions.length} reviewed</strong>
          <span className="text-xs text-muted-foreground">{accepted.length} accepted · {rejected} rejected</span>
        </div>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filter suggestions">
          {FILTERS.map(({ value, label }) => <Button key={value} size="sm" variant={filter === value ? "secondary" : "ghost"}
            aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</Button>)}
        </div>
      </div>
      {filtered.length === 0 ? (
        <div className="flex flex-col gap-1 rounded-md border border-border p-3">
          <strong className="text-sm">{emptyTitle}</strong>
          <p className="text-sm text-muted-foreground">{emptyText}</p>
        </div>
      ) : agents.map(agent => {
        const items = filtered.filter(item => item.agentId === agent.agentId);
        if (!items.length) return null;
        return (
          <section className="flex min-w-0 flex-col gap-2" key={agent.agentId}>
            <header className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">{agent.name}</h3>
              <span className="font-mono text-xs text-muted-foreground">{agent.runs} runs · {agent.failures} failures · {agent.retries} retries</span>
            </header>
            {items.map(item => <SuggestionCard key={item.id} suggestion={item} name={agent.name} busy={busy} decide={decide} />)}
          </section>
        );
      })}
      {applicable.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          <span className="text-xs text-muted-foreground">
            {skillCount ? `${skillCount} skill change${skillCount === 1 ? " becomes a task" : "s become tasks"}` : `${promptCount} accepted change${promptCount === 1 ? "" : "s"}`}
          </span>
          <Button disabled={busy} onClick={apply}>
            {promptCount ? `Apply to agent instructions (${promptCount})` : `Create implementation tasks (${skillCount})`}
          </Button>
        </div>
      )}
      {batches.length > 0 && (
        <section className="flex flex-col gap-2 border-t border-border pt-3">
          <h3 className="text-sm font-semibold">Change batches</h3>
          {batches.map(batch => (
            <div className="flex min-w-0 flex-col gap-2 rounded-md border border-border p-3" key={batch.id}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <strong className="text-sm">{batch.title}</strong>
                <Status status={batch.status} />
              </div>
              {batch.error && <p className="text-sm text-destructive">{batch.error}</p>}
              {batch.issueId ? <Link className="text-sm text-primary underline" to={`/issues/${batch.issueId}`}>View implementation task</Link> :
                <details className="min-w-0 text-sm"><summary className="cursor-pointer text-muted-foreground">View diff</summary><UnifiedDiff diff={batch.diff} /></details>}
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

function CompanyRetros({ companyId }: { companyId: string }) {
  const client = useQueryClient();
  const { setBreadcrumbToolbar, setMobileToolbar } = useBreadcrumbs();
  const [openId, setOpenId] = useState<string>();
  const [confirmDelete, setConfirmDelete] = useState<string>();
  const index = useQuery({
    queryKey: retroKeys.index(companyId),
    queryFn: () => retrosApi.list(companyId),
    refetchInterval: ({ state }) => state.data?.retros.some(retro => retro.status === "running") ? 2_000 : false,
  });
  const rows = index.data?.retros ?? [];
  const active = rows.find(row => row.status === "running");
  const selected = rows.find(row => row.id === openId) ?? rows[0];
  const selectedId = selected?.id;
  const detail = useQuery({
    queryKey: retroKeys.detail(companyId, selectedId),
    queryFn: () => retrosApi.detail(companyId, selectedId!),
    enabled: Boolean(selectedId) && selected.status === "completed",
  });
  const action = useMutation({
    mutationFn: (run: () => Promise<unknown>) => run(),
    onSettled: () => client.invalidateQueries({ queryKey: retroKeys.company(companyId) }),
  });
  const { mutate, isPending } = action;
  const [starting, setStarting] = useState(false);

  const generate = useCallback(() => {
    setStarting(true);
    mutate(async () => {
      const result = await retrosApi.generate(companyId);
      setOpenId(result.id);
    }, { onSettled: () => setStarting(false) });
  }, [companyId, mutate]);
  const remove = useCallback(() => {
    if (!selectedId) return;
    if (confirmDelete !== selectedId) {
      setConfirmDelete(selectedId);
      return;
    }
    setConfirmDelete(undefined);
    mutate(async () => {
      await retrosApi.remove(companyId, selectedId);
      setOpenId(undefined);
    });
  }, [companyId, confirmDelete, mutate, selectedId]);

  useEffect(() => {
    if (!confirmDelete) return;
    const timer = window.setTimeout(() => setConfirmDelete(undefined), 4_000);
    return () => window.clearTimeout(timer);
  }, [confirmDelete]);

  const generating = starting || Boolean(active);
  const runningBatch = detail.data?.batches.some(batch => batch.status === "running");
  const toolbar = useMemo(() => (
    <div className="flex flex-wrap items-center gap-2">
      {selectedId && <Button size="sm" variant="destructive" disabled={isPending || generating || runningBatch} onClick={remove}>
        {confirmDelete === selectedId ? "Confirm delete" : "Delete retro"}
      </Button>}
      <Button size="sm" disabled={isPending || generating || index.isPending || index.isError} onClick={generate}>
        {generating ? "Generating..." : "Generate retro"}
      </Button>
    </div>
  ), [confirmDelete, generate, generating, index.isError, index.isPending, isPending, remove, runningBatch, selectedId]);
  useEffect(() => {
    setBreadcrumbToolbar(toolbar);
    setMobileToolbar(toolbar);
    return () => {
      setBreadcrumbToolbar(null);
      setMobileToolbar(null);
    };
  }, [setBreadcrumbToolbar, setMobileToolbar, toolbar]);

  if (index.isPending) return <PageSkeleton variant="list" />;
  if (index.isError) return <QueryErrorState size="page" error={index.error} action="load retros" onRetry={() => void index.refetch()} retrying={index.isFetching} />;

  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">Retros</h1>
        <p className="text-sm text-muted-foreground">An agent reads the week's runs with the prompt below and suggests changes to what your agents are told. Without an agent it falls back to built-in rules.</p>
      </header>
      <PromptEditor saved={index.data.prompt} busy={isPending} save={prompt => mutate(() => retrosApi.savePrompt(companyId, prompt))} />
      {generating && <div className="flex flex-wrap gap-2 rounded-md bg-(--rf-live-bg) p-3 text-sm text-(--rf-live)" role="status">
        <strong>Retro running</strong><span>Analyzing recent runs...</span>
      </div>}
      {selected?.status === "failed" && <div className="flex flex-wrap gap-2 rounded-md bg-(--rf-failed-bg) p-3 text-sm text-(--rf-failed)" role="alert">
        <strong>Retro failed</strong><span>{selected.error}</span>
      </div>}
      {action.error && <p role="alert" className="text-sm text-destructive">{action.error instanceof Error ? action.error.message : "The action failed."}</p>}
      <div className="grid items-start gap-4 xl:grid-cols-3">
        <section className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-card p-3">
          <h2 className="font-semibold">Retro history</h2>
          {!rows.length ? <div className="flex flex-col gap-2 text-sm">
            <strong>No retros yet</strong>
            <p className="text-muted-foreground">Generate the first retro to review the past week's runs.</p>
            <Button className="self-start" size="sm" variant="outline" disabled={isPending || generating} onClick={generate}>Generate retro</Button>
          </div> : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-muted-foreground">
                  <tr>
                    <th scope="col" className="p-2 font-medium">Window</th>
                    <th scope="col" className="p-2 font-medium">Status</th>
                    <th scope="col" className="p-2 font-medium">Runs</th>
                    <th scope="col" className="p-2 font-medium">Issues</th>
                  </tr>
                </thead>
                <tbody>{rows.map(row => (
                  <tr key={row.id} data-state={row.id === selectedId ? "selected" : undefined} onClick={() => {
                    setOpenId(row.id);
                    setConfirmDelete(undefined);
                  }} className="cursor-pointer border-t border-border hover:bg-accent data-[state=selected]:bg-accent">
                    <td className="p-2"><Button size="sm" variant="ghost" className="h-auto whitespace-normal px-0 text-left font-mono text-xs"
                      aria-pressed={row.id === selectedId}>
                      {dateLabel.formatRange(new Date(row.sinceAt), new Date(row.untilAt))}
                    </Button></td>
                    <td className="p-2"><Status status={row.status} /></td>
                    <td className="p-2 font-mono">{row.runCount}</td>
                    <td className="p-2 font-mono">{row.issueCount}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </section>
        <section className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-card p-3 xl:col-span-2">
          <h2 className="font-semibold">Review suggestions</h2>
          {selected?.status !== "completed" ? <p className="text-sm text-muted-foreground">Generate or select a completed retro to review suggestions.</p> :
            detail.isError ? <QueryErrorState size="inline" error={detail.error} action="load suggestions" onRetry={() => void detail.refetch()} retrying={detail.isFetching} /> :
            !detail.data ? <p role="status" className="text-sm text-muted-foreground">Loading suggestions...</p> :
            selected.runCount === 0 ? <p className="text-sm text-muted-foreground">No runs in this window</p> :
            <RetroReview key={selected.id} detail={detail.data} busy={isPending}
              decide={(suggestionId, decision) => mutate(() => retrosApi.decide(companyId, selected.id, suggestionId, decision))}
              apply={() => mutate(() => retrosApi.apply(companyId, selected.id))} />}
        </section>
      </div>
    </div>
  );
}

export function Retros() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => setBreadcrumbs([{ label: "Retros" }]), [setBreadcrumbs]);
  return selectedCompanyId ? <CompanyRetros key={selectedCompanyId} companyId={selectedCompanyId} /> : null;
}
