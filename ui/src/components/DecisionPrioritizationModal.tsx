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

export interface GuidanceDiffLine {
  kind: "added" | "removed" | "context";
  text: string;
}

function splitNonEmptyLines(value: string | null | undefined): string[] {
  if (!value) return [];
  return value.replace(/\r\n/g, "\n").split("\n").filter((line) => line.trim().length > 0);
}

const MAX_LCS_CELLS = 40_000;

/**
 * Ordered line diff that preserves exact whitespace, indentation, line order,
 * and duplicate lines. Trims identical prefix/suffix in O(n) and bounds DP
 * memory strictly so large guidance inputs never stall the browser.
 */
export function computeGuidanceDiff(
  previousText: string | null | undefined,
  nextText: string | null | undefined,
): GuidanceDiffLine[] {
  const prev = splitNonEmptyLines(previousText);
  const next = splitNonEmptyLines(nextText);

  if (prev.length === 0 && next.length === 0) return [];
  if (prev.length === 0) return next.map((text) => ({ kind: "added", text }));
  if (next.length === 0) return prev.map((text) => ({ kind: "removed", text }));

  let prefix = 0;
  while (prefix < prev.length && prefix < next.length && prev[prefix] === next[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < prev.length - prefix &&
    suffix < next.length - prefix &&
    prev[prev.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const result: GuidanceDiffLine[] = [];
  for (let idx = 0; idx < prefix; idx += 1) {
    result.push({ kind: "context", text: prev[idx]! });
  }

  const prevMid = prev.slice(prefix, prev.length - suffix);
  const nextMid = next.slice(prefix, next.length - suffix);
  const m = prevMid.length;
  const n = nextMid.length;

  if (m > 0 || n > 0) {
    if (m * n > MAX_LCS_CELLS) {
      for (const text of prevMid) result.push({ kind: "removed", text });
      for (const text of nextMid) result.push({ kind: "added", text });
    } else {
      const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
      for (let i = m - 1; i >= 0; i -= 1) {
        for (let j = n - 1; j >= 0; j -= 1) {
          dp[i]![j] =
            prevMid[i] === nextMid[j]
              ? dp[i + 1]![j + 1]! + 1
              : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
        }
      }

      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (prevMid[i] === nextMid[j]) {
          result.push({ kind: "context", text: prevMid[i]! });
          i += 1;
          j += 1;
        } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
          result.push({ kind: "removed", text: prevMid[i]! });
          i += 1;
        } else {
          result.push({ kind: "added", text: nextMid[j]! });
          j += 1;
        }
      }
      while (i < m) {
        result.push({ kind: "removed", text: prevMid[i]! });
        i += 1;
      }
      while (j < n) {
        result.push({ kind: "added", text: nextMid[j]! });
        j += 1;
      }
    }
  }

  for (let idx = prev.length - suffix; idx < prev.length; idx += 1) {
    result.push({ kind: "context", text: prev[idx]! });
  }
  return result;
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
    if (!guidanceQuery.data) return;
    const incoming = guidanceQuery.data.profileText;
    // Adopt fresh server guidance on initial load and whenever the draft has no unsaved edits.
    if (syncedText === null || draft === syncedText) {
      setDraft(incoming);
      setSyncedText(incoming);
    }
  }, [open, guidanceQuery.data, syncedText, draft]);

  const isDirty = syncedText !== null && draft !== syncedText;

  const saveMutation = useMutation({
    mutationFn: (profileText: string) =>
      attentionApi.updatePrioritizationGuidance(companyId, profileText),
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKeys.attentionPrioritizationGuidance(companyId), updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.attention(companyId) });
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
      <DialogContent className="p-0 gap-0 sm:max-w-2xl h-152 max-h-(--sz-85vh) overflow-hidden flex flex-col">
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
                  <div className="resize-y overflow-y-auto min-h-(--sz-200px) h-full max-h-full rounded-md border border-border bg-background px-3 py-2">
                    <MarkdownEditor
                      value={draft}
                      onChange={setDraft}
                      ariaLabel="Decision prioritization guidance"
                      placeholder="Write priority guidance for your decisions..."
                      bordered={false}
                      contentClassName="text-sm min-h-(--sz-180px)"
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
    () =>
      open && run.kind === "mining"
        ? computeGuidanceDiff(run.previousProfileText, run.profileText)
        : [],
    [open, run.kind, run.previousProfileText, run.profileText],
  );

  const viewTarget = run.decisionInvocationId
    ? { href: `/costs?tab=decisions&invocation=${encodeURIComponent(run.decisionInvocationId)}`, label: "View run" }
    : run.issueIdentifier
      ? { href: `/issues/${encodeURIComponent(run.issueIdentifier)}`, label: "View task" }
      : null;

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
            <div className="space-y-0.5 rounded-md border border-border bg-background p-2.5 font-mono text-xs leading-relaxed">
              {diffLines.map((line, idx) => (
                <div
                  key={idx}
                  className={cn(
                    "whitespace-pre-wrap rounded-xs px-1.5 py-0.5",
                    line.kind === "added" && "bg-(--diff-add-bg) text-(--diff-add-fg)",
                    line.kind === "removed" && "bg-(--diff-remove-bg) text-(--diff-remove-fg) line-through",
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

          {viewTarget ? (
            <div className="flex justify-end">
              <Link
                to={viewTarget.href}
                onClick={onCloseModal}
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                {viewTarget.label}
                <ExternalLink className="h-3 w-3" />
              </Link>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
