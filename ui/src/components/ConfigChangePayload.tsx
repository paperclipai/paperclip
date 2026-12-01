import { useMemo } from "react";
import {
  CONFIG_CHANGE_KIND_LABELS,
  isConfigChangeApprovalPayload,
  type ConfigChangeApprovalPayload,
  type ConfigChangeDiff as ConfigChangeDiffValue,
} from "@paperclipai/shared";
import { buildLineDiff, type DiffRow } from "@/lib/line-diff";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

/**
 * A config change request (an approval of type `config_change`): what changes
 * in plain words, the before/after diff, and why. Approving applies exactly
 * this change on the server; the card never edits it.
 */

const CONTEXT_LINES = 2;

type DiffLine = DiffRow | { kind: "gap"; hidden: number };

/** Changed lines with a little context; long unchanged runs fold into one gap row. */
export function foldDiffRows(rows: DiffRow[], context = CONTEXT_LINES): DiffLine[] {
  const keep = rows.map(() => false);
  rows.forEach((row, index) => {
    if (row.kind === "context") return;
    for (let offset = -context; offset <= context; offset += 1) {
      const target = index + offset;
      if (target >= 0 && target < rows.length) keep[target] = true;
    }
  });
  const out: DiffLine[] = [];
  let hidden = 0;
  rows.forEach((row, index) => {
    if (keep[index]) {
      if (hidden) out.push({ kind: "gap", hidden });
      hidden = 0;
      out.push(row);
    } else {
      hidden += 1;
    }
  });
  if (hidden) out.push({ kind: "gap", hidden });
  return out;
}

export function ConfigChangeDiff({ diff, className }: { diff: ConfigChangeDiffValue; className?: string }) {
  const lines = useMemo(() => foldDiffRows(buildLineDiff(diff.before, diff.after)), [diff.before, diff.after]);
  const added = lines.filter((line) => line.kind === "added").length;
  const removed = lines.filter((line) => line.kind === "removed").length;
  return (
    <div className={cn("overflow-hidden rounded-md border border-border/70", className)} data-config-change-diff>
      <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="truncate font-mono">{diff.label}</span>
        <span className="shrink-0 tabular-nums">
          {added ? <span className="text-(--rf-done)">+{added}</span> : null}
          {added && removed ? " " : null}
          {removed ? <span className="text-(--rf-failed)">−{removed}</span> : null}
        </span>
      </div>
      <div className={cn("max-h-72 overflow-auto font-mono text-xs leading-5", ANALYTICS_MASK_CLASS)}>
        {lines.map((line, index) => {
          if (line.kind === "gap") {
            return (
              <div key={`gap-${index}`} className="bg-muted/30 px-3 text-muted-foreground">
                ⋯ {line.hidden} unchanged line{line.hidden === 1 ? "" : "s"}
              </div>
            );
          }
          return (
            <div
              key={`${line.kind}-${index}`}
              className={cn(
                "flex gap-2 whitespace-pre-wrap break-words px-3",
                line.kind === "added" && "bg-(--rf-done-bg) text-foreground",
                line.kind === "removed" && "bg-(--rf-failed-bg) text-foreground",
                line.kind === "context" && "text-muted-foreground",
              )}
            >
              <span aria-hidden="true" className="w-3 shrink-0 select-none text-muted-foreground">
                {line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " "}
              </span>
              <span className="sr-only">{line.kind === "added" ? "Added: " : line.kind === "removed" ? "Removed: " : ""}</span>
              <span className="min-w-0">{line.text || " "}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const OUTCOME_LABELS: Record<string, string> = {
  applied: "Applied",
  stale: "Out of date: nothing changed",
  rejected: "Rejected: nothing changed",
};

/** The request's body: summary, diff, why, and the outcome once decided. */
export function ConfigChangeRequestBody({ payload, showTitle = false }: { payload: ConfigChangeApprovalPayload; showTitle?: boolean }) {
  return (
    <div className="flex min-w-0 flex-col gap-3 text-sm" data-config-change-request>
      {showTitle ? <p className="font-medium leading-6 text-foreground">{payload.title}</p> : null}
      <div className="flex flex-col gap-1">
        <p className="text-(length:--text-micro) font-medium text-muted-foreground">
          {CONFIG_CHANGE_KIND_LABELS[payload.kind]} · {payload.target.label}
        </p>
        <p className={cn("leading-6 text-foreground", ANALYTICS_MASK_CLASS)}>{payload.summary}</p>
      </div>
      <ConfigChangeDiff diff={payload.diff} />
      <div className="flex flex-col gap-1">
        <p className="text-(length:--text-micro) font-medium text-muted-foreground">Why</p>
        <p className={cn("whitespace-pre-wrap leading-6 text-foreground/90", ANALYTICS_MASK_CLASS)}>{payload.reason}</p>
      </div>
      {payload.outcome ? (
        <div className="rounded-md border border-border/60 bg-background/60 px-3 py-2">
          <p className="text-(length:--text-micro) font-medium text-muted-foreground">{OUTCOME_LABELS[payload.outcome.state] ?? payload.outcome.state}</p>
          <p className="mt-0.5 leading-6 text-foreground">{payload.outcome.message}</p>
        </div>
      ) : (
        <p className="text-xs leading-4.5 text-muted-foreground">
          Approve applies exactly this change. If what it targets changes first, it won't apply and the agent re-proposes.
        </p>
      )}
    </div>
  );
}

export function ConfigChangeApprovalPayloadView({ payload }: { payload: Record<string, unknown> }) {
  if (!isConfigChangeApprovalPayload(payload)) {
    return (
      <pre className={cn("mt-2 max-h-48 overflow-x-auto rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground", ANALYTICS_MASK_CLASS)}>
        {JSON.stringify(payload, null, 2)}
      </pre>
    );
  }
  return <div className="mt-3"><ConfigChangeRequestBody payload={payload} /></div>;
}
