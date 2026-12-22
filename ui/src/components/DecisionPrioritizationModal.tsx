import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, ExternalLink, Loader2, Play } from "lucide-react";
import type { DecisionPrioritizationRunEntry } from "@paperclipai/shared";
import { attentionApi } from "@/api/attention";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Link } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

interface DiffLine {
  kind: "added" | "removed" | "context";
  text: string;
}

export function computeGuidanceDiff(
  previousText: string | null | undefined,
  nextText: string | null | undefined,
): DiffLine[] {
  const prevLines = (previousText ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const nextLines = (nextText ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  if (prevLines.length === 0 && nextLines.length === 0) return [];
  if (prevLines.length === 0) {
    return nextLines.map((text) => ({ kind: "added", text }));
  }

  const prevSet = new Set(prevLines);
  const nextSet = new Set(nextLines);
  const lines: DiffLine[] = [];

  for (const line of prevLines) {
    if (!nextSet.has(line)) {
      lines.push({ kind: "removed", text: line });
    }
  }
  for (const line of nextLines) {
    lines.push({
      kind: prevSet.has(line) ? "context" : "added",
      text: line,
    });
  }
  return lines;
}

export function DecisionPrioritizationModal({
  companyId,
  open,
  onOpenChange,
  initialTab = "guidance",
}: {
  companyId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: "guidance" | "runs";
}) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<"guidance" | "runs">(initialTab);
  const [draft, setDraft] = useState("");
  const [syncedText, setSyncedText] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);

  const guidanceQuery = useQuery({
    queryKey: queryKeys.attentionPrioritizationGuidance(companyId),
    queryFn: () => attentionApi.prioritizationGuidance(companyId),
    enabled: open && Boolean(companyId),
  });

  const runsQuery = useQuery({
    queryKey: queryKeys.attentionPrioritizationRuns(companyId),
    queryFn: () => attentionApi.prioritizationRuns(companyId),
    enabled: open && tab === "runs" && Boolean(companyId),
  });

  useEffect(() => {
    if (!open) {
      setSyncedText(null);
      setJustSaved(false);
      return;
    }
    if (guidanceQuery.data && syncedText === null) {
      setDraft(guidanceQuery.data.profileText);
      setSyncedText(guidanceQuery.data.profileText);
    }
  }, [open, guidanceQuery.data, syncedText]);

  const isDirty = syncedText !== null && draft !== syncedText;

  const saveMutation = useMutation({
    mutationFn: (profileText: string) =>
      attentionApi.updatePrioritizationGuidance(companyId, profileText),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.attentionPrioritizationGuidance(companyId), updated);
      setDraft(updated.profileText);
      setSyncedText(updated.profileText);
      setJustSaved(true);
      setTimeout(() => setJustSaved(false), 1800);
    },
  });

  const runNowMutation = useMutation({
    mutationFn: () => attentionApi.triggerPrioritizationRun(companyId),
    onSuccess: (created) => {
      queryClient.setQueryData<DecisionPrioritizationRunEntry[]>(
        queryKeys.attentionPrioritizationRuns(companyId),
        (prev) => (prev ? [created, ...prev.filter((r) => r.id !== created.id)] : [created]),
      );
      void queryClient.invalidateQueries({
        queryKey: queryKeys.attentionPrioritizationGuidance(companyId),
      });
      if (created.profileText !== null) {
        setDraft(created.profileText);
        setSyncedText(created.profileText);
      }
      setExpandedRunId(created.id);
    },
  });

  const runs = runsQuery.data ?? [];
  const guidance = guidanceQuery.data;

  const handleSave = () => {
    if (!isDirty || saveMutation.isPending) return;
    saveMutation.mutate(draft);
  };

  const unconfigured = Boolean(guidance && !guidance.decisionModelReady);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="p-0 gap-0 sm:max-w-2xl h-[620px] max-h-[85vh] overflow-hidden flex flex-col">
        <div className="flex shrink-0 items-center justify-between px-4 py-3 border-b border-border pr-10">
          <DialogTitle className="text-sm font-medium">Decision prioritization</DialogTitle>
        </div>

        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as "guidance" | "runs")}
          className="flex min-h-0 flex-1 flex-col gap-0"
        >
          <div className="shrink-0 border-b border-border px-4">
            <TabsList variant="line">
              <TabsTrigger value="guidance">Guidance</TabsTrigger>
              <TabsTrigger value="runs">Runs</TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="guidance" className="mt-0 flex min-h-0 flex-1 flex-col">
            {guidanceQuery.isPending ? (
              <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
                <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />
                Loading guidance…
              </div>
            ) : guidanceQuery.error ? (
              <div className="p-5 space-y-2">
                <p className="text-sm text-destructive">Could not load decision guidance.</p>
                <Button type="button" size="sm" variant="outline" onClick={() => void guidanceQuery.refetch()}>
                  Try again
                </Button>
              </div>
            ) : unconfigured ? (
              <div className="p-5 space-y-3">
                <p className="text-sm text-foreground">
                  Background runs are turned off for your company Decision Model.
                </p>
                <p className="text-xs text-muted-foreground">
                  Enable <strong>Allow background</strong> in Settings → Connections to start learning guidance and scoring decisions.
                </p>
                <div>
                  <Button asChild type="button" size="sm" variant="outline">
                    <Link to="/company/settings/connections" onClick={() => onOpenChange(false)}>
                      Open Connections
                    </Link>
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <div className="flex min-h-0 flex-1 flex-col p-4">
                  <div className="resize-y overflow-y-auto min-h-[200px] h-full max-h-full rounded-md border border-border bg-background px-3 py-2">
                    <MarkdownEditor
                      value={draft}
                      onChange={setDraft}
                      ariaLabel="Decision prioritization guidance"
                      placeholder="Write priority guidance for your decisions..."
                      bordered={false}
                      contentClassName="text-sm min-h-[180px]"
                      onSubmit={isDirty ? handleSave : undefined}
                    />
                  </div>
                </div>

                <div className="flex shrink-0 items-center justify-end gap-3 border-t border-border px-4 py-3">
                  {saveMutation.error ? (
                    <span className="text-xs text-destructive">Could not save guidance.</span>
                  ) : justSaved ? (
                    <span className="text-xs text-muted-foreground">Saved</span>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    onClick={handleSave}
                    disabled={!isDirty || saveMutation.isPending}
                  >
                    {saveMutation.isPending ? "Saving…" : "Save"}
                  </Button>
                </div>
              </>
            )}
          </TabsContent>

          <TabsContent value="runs" className="mt-0 flex min-h-0 flex-1 flex-col">
            <div className="flex shrink-0 items-center justify-end gap-3 border-b border-border px-4 py-2.5">
              {runNowMutation.error ? (
                <span className="text-xs text-destructive">
                  {runNowMutation.error instanceof Error
                    ? runNowMutation.error.message
                    : "Could not trigger run."}
                </span>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1.5 text-xs"
                onClick={() => runNowMutation.mutate()}
                disabled={runNowMutation.isPending || unconfigured}
              >
                {runNowMutation.isPending ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Play className="h-3 w-3" />
                )}
                {runNowMutation.isPending ? "Running…" : "Run now"}
              </Button>
            </div>

            {runsQuery.isPending ? (
              <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
                <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />
                Loading runs…
              </div>
            ) : runsQuery.error ? (
              <div className="p-5 space-y-2">
                <p className="text-sm text-destructive">Could not load runs.</p>
                <Button type="button" size="sm" variant="outline" onClick={() => void runsQuery.refetch()}>
                  Try again
                </Button>
              </div>
            ) : runs.length === 0 ? (
              <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
                No prioritization runs yet.
              </div>
            ) : (
              <div className="flex-1 overflow-y-auto divide-y divide-border">
                {runs.map((run) => (
                  <PrioritizationRunRow
                    key={run.id}
                    run={run}
                    open={expandedRunId === run.id}
                    onToggle={() => setExpandedRunId(expandedRunId === run.id ? null : run.id)}
                    onCloseModal={() => onOpenChange(false)}
                  />
                ))}
              </div>
            )}
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

function PrioritizationRunRow({
  run,
  open,
  onToggle,
  onCloseModal,
}: {
  run: DecisionPrioritizationRunEntry;
  open: boolean;
  onToggle: () => void;
  onCloseModal: () => void;
}) {
  const diffLines = useMemo(
    () => (run.kind === "mining" ? computeGuidanceDiff(run.previousProfileText, run.profileText) : []),
    [run.kind, run.previousProfileText, run.profileText],
  );

  const viewHref = run.decisionInvocationId
    ? `/costs?tab=decisions`
    : run.issueIdentifier
      ? `/issues/${run.issueIdentifier}`
      : `/costs?tab=decisions`;

  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-accent/40"
      >
        <div className="flex min-w-0 items-center gap-2">
          {run.status === "pending" && (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
          )}
          {run.status === "failed" && (
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive" />
          )}
          <span className="truncate text-sm text-foreground">{run.title}</span>
        </div>
        {open ? (
          <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
        )}
      </button>

      {open && (
        <div className="space-y-3 bg-muted/20 px-4 py-3 border-t border-border/60 text-xs">
          {run.errorCode ? (
            <p className={cn(run.status === "failed" ? "text-destructive" : "text-muted-foreground")}>
              {run.errorCode.replaceAll("_", " ")}
            </p>
          ) : null}

          {run.kind === "scoring" && run.priorityScore !== null ? (
            <p className="text-foreground">
              Priority {Math.round(run.priorityScore)}
              {run.quickUnblockProb !== null
                ? ` · ${Math.round(run.quickUnblockProb * 100)}% quick unblock`
                : ""}
            </p>
          ) : null}

          {diffLines.length > 0 ? (
            <div className="space-y-0.5 rounded-md border border-border bg-background p-2.5 font-mono text-[11px] leading-relaxed">
              {diffLines.map((line, idx) => (
                <div
                  key={idx}
                  className={cn(
                    "rounded-xs px-1.5 py-0.5",
                    line.kind === "added" && "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
                    line.kind === "removed" && "bg-destructive/10 text-destructive line-through",
                    line.kind === "context" && "text-muted-foreground",
                  )}
                >
                  <span className="mr-1.5 select-none">
                    {line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " "}
                  </span>
                  {line.text}
                </div>
              ))}
            </div>
          ) : null}

          <div className="flex justify-end">
            <Link
              to={viewHref}
              onClick={onCloseModal}
              className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
            >
              View run
              <ExternalLink className="h-3 w-3" />
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
