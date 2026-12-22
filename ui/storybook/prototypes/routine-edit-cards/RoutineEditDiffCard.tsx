import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Bell,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronUp,
  FileText,
  FolderKanban,
  History,
  KeyRound,
  Lock,
  Pencil,
  Plus,
  Repeat,
  RotateCcw,
  SlidersHorizontal,
  UserRound,
} from "lucide-react";
import { Link } from "@/lib/router";
import { buildLineDiff, type DiffRow } from "@/lib/line-diff";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  ChatRecordCardShell,
  ChatRecordSemanticChip,
} from "@/components/task-chat/ChatRecordTable";
import {
  TaskChatDiffCounts,
  TaskChatDiffView,
} from "@/components/task-chat/TaskChatDiffView";
import type { TaskChatDiffLine } from "@/components/task-chat/task-chat-model";

export type RoutineEditKind = "created" | "updated" | "restored";

export type RoutineFieldChangeKind =
  | "schedule"
  | "status"
  | "assignee"
  | "project"
  | "priority"
  | "triggers"
  | "variables"
  | "secrets"
  | "title";

export interface RoutineFieldChange {
  key: string;
  label: string;
  kind: RoutineFieldChangeKind;
  before?: string | null;
  after?: string | null;
  mono?: boolean;
  detail?: string;
}

export interface RoutineEditDiffCardData {
  id: string;
  kind: RoutineEditKind;
  routineId: string;
  routineTitle: string;
  routineHref: string;
  historyHref: string;
  cadenceSummary?: string | null;
  statusLabel?: string | null;
  fromRevisionNumber: number | null;
  toRevisionNumber: number;
  restoredFromRevisionNumber?: number | null;
  editCount?: number;
  actorName: string;
  timestamp: string;
  changeSummary?: string | null;
  fieldChanges: RoutineFieldChange[];
  beforeInstructions?: string | null;
  afterInstructions?: string | null;
  supersededByRevisionNumber?: number | null;
  canRestore?: boolean;
  restoreWarnings?: string[];
}

export interface RoutineEditNoticeData {
  kind: "deleted" | "restricted";
  routineTitle?: string | null;
  revisionNumber?: number | null;
  message: string;
}

function fieldIcon(kind: RoutineFieldChangeKind) {
  switch (kind) {
    case "schedule":
      return <CalendarClock className="size-3.5 shrink-0" aria-hidden="true" />;
    case "status":
      return <SlidersHorizontal className="size-3.5 shrink-0" aria-hidden="true" />;
    case "assignee":
      return <UserRound className="size-3.5 shrink-0" aria-hidden="true" />;
    case "project":
      return <FolderKanban className="size-3.5 shrink-0" aria-hidden="true" />;
    case "triggers":
      return <Bell className="size-3.5 shrink-0" aria-hidden="true" />;
    case "secrets":
      return <KeyRound className="size-3.5 shrink-0" aria-hidden="true" />;
    case "variables":
    case "priority":
    case "title":
    default:
      return <Pencil className="size-3.5 shrink-0" aria-hidden="true" />;
  }
}

function toUnifiedDiffLines(
  rows: readonly DiffRow[],
  options: { collapseUnchanged: boolean; contextRadius?: number },
): { lines: TaskChatDiffLine[]; added: number; removed: number; hasCollapsedContext: boolean } {
  const contextRadius = options.contextRadius ?? 2;
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.kind === "added") added += 1;
    if (row.kind === "removed") removed += 1;
  }

  if (!options.collapseUnchanged) {
    const allLines: TaskChatDiffLine[] = rows.map((row) => ({
      kind: row.kind === "added" ? "add" : row.kind === "removed" ? "remove" : "context",
      text: row.text,
    }));
    return { lines: allLines, added, removed, hasCollapsedContext: false };
  }

  const changedIndices: number[] = [];
  rows.forEach((row, index) => {
    if (row.kind !== "context") changedIndices.push(index);
  });

  if (changedIndices.length === 0) {
    return { lines: [], added: 0, removed: 0, hasCollapsedContext: false };
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextRadius);
    const end = Math.min(rows.length - 1, idx + contextRadius);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const lines: TaskChatDiffLine[] = [];
  let hasCollapsedContext = ranges[0].start > 0 || ranges[ranges.length - 1].end < rows.length - 1;
  if (ranges.length > 1) hasCollapsedContext = true;

  for (const range of ranges) {
    const firstRow = rows[range.start];
    const lineNum = firstRow.newLineNumber ?? firstRow.oldLineNumber ?? 1;
    if (hasCollapsedContext) {
      lines.push({
        kind: "hunk",
        text: `@@ -${firstRow.oldLineNumber ?? lineNum},1 +${lineNum},1 @@`,
      });
    }
    for (let i = range.start; i <= range.end; i += 1) {
      const row = rows[i];
      lines.push({
        kind: row.kind === "added" ? "add" : row.kind === "removed" ? "remove" : "context",
        text: row.text,
      });
    }
  }

  return { lines, added, removed, hasCollapsedContext };
}

function headerChipConfig(data: RoutineEditDiffCardData) {
  if (data.kind === "created") {
    return {
      label: `Routine created · rev ${data.toRevisionNumber}`,
      cssVar: "--status-task-done",
      icon: <Plus className="size-3" aria-hidden="true" />,
    };
  }
  if (data.kind === "restored") {
    return {
      label: data.restoredFromRevisionNumber
        ? `Restored rev ${data.restoredFromRevisionNumber} → rev ${data.toRevisionNumber}`
        : `Routine restored · rev ${data.toRevisionNumber}`,
      cssVar: "--status-task-review",
      icon: <RotateCcw className="size-3" aria-hidden="true" />,
    };
  }
  const rangeLabel =
    data.fromRevisionNumber != null
      ? `rev ${data.fromRevisionNumber} → ${data.toRevisionNumber}`
      : `rev ${data.toRevisionNumber}`;
  return {
    label: `Routine updated · ${rangeLabel}`,
    cssVar: "--status-task-in_progress",
    icon: <Pencil className="size-3" aria-hidden="true" />,
  };
}

export function RoutineEditDiffCard({
  data,
  defaultConfirmUndo = false,
  onRestore,
}: {
  data: RoutineEditDiffCardData;
  defaultConfirmUndo?: boolean;
  onRestore?: (targetRevisionNumber: number) => void | Promise<void>;
}) {
  const [showFullDiff, setShowFullDiff] = useState(false);
  const [instructionsExpanded, setInstructionsExpanded] = useState(true);
  const [confirmingUndo, setConfirmingUndo] = useState(defaultConfirmUndo);
  const [restoredAsRevision, setRestoredAsRevision] = useState<number | null>(null);
  const [restoring, setRestoring] = useState(false);

  const chip = headerChipConfig(data);

  const rawRows = useMemo(() => {
    if (
      data.beforeInstructions === undefined &&
      data.afterInstructions === undefined
    ) {
      return [];
    }
    const before = data.beforeInstructions ?? "";
    const after = data.afterInstructions ?? "";
    if (before === after) return [];
    return buildLineDiff(before, after);
  }, [data.beforeInstructions, data.afterInstructions]);

  const diffData = useMemo(
    () =>
      toUnifiedDiffLines(rawRows, {
        collapseUnchanged: data.kind !== "created" && !showFullDiff,
        contextRadius: 2,
      }),
    [rawRows, data.kind, showFullDiff],
  );

  const hasInstructionsDiff = diffData.added > 0 || diffData.removed > 0;
  const isSuperseded = data.supersededByRevisionNumber != null;
  const undoTargetRevision = data.fromRevisionNumber;
  const showUndoButton =
    Boolean(data.canRestore) &&
    undoTargetRevision != null &&
    !isSuperseded &&
    restoredAsRevision == null;

  const handleConfirmRestore = async () => {
    if (undoTargetRevision == null || restoring) return;
    setRestoring(true);
    try {
      await onRestore?.(undoTargetRevision);
      setRestoredAsRevision(data.toRevisionNumber + 1);
      setConfirmingUndo(false);
    } finally {
      setRestoring(false);
    }
  };

  return (
    <ChatRecordCardShell
      testId="chat-routine-edit-diff"
      ariaLabel={`Routine ${data.kind}: ${data.routineTitle}`}
    >
      <div className="flex flex-col gap-2 border-b border-border/70 px-3 py-2.5 sm:flex-row sm:items-start sm:justify-between sm:px-4 sm:py-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <ChatRecordSemanticChip
              label={chip.label}
              cssVar={chip.cssVar}
              icon={chip.icon}
            />
            {data.editCount && data.editCount > 1 ? (
              <span className="rounded-full border border-border bg-muted/50 px-2 py-0.5 font-mono text-(length:--text-micro) text-muted-foreground tabular-nums">
                {data.editCount} edits
              </span>
            ) : null}
            {data.cadenceSummary || data.statusLabel ? (
              <span className="text-xs text-muted-foreground">
                {[data.cadenceSummary, data.statusLabel].filter(Boolean).join(" · ")}
              </span>
            ) : null}
          </div>
          <div className="flex min-w-0 items-center gap-1.5">
            <Repeat
              className="size-3.5 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
            <Link
              to={data.routineHref}
              className="truncate text-sm font-semibold text-foreground underline-offset-4 hover:underline"
            >
              {data.routineTitle}
            </Link>
          </div>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="self-start sm:shrink-0"
          asChild
        >
          <Link to={data.routineHref}>
            Open routine
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      {data.fieldChanges.length > 0 ? (
        <div
          className="divide-y divide-border/70 border-b border-border/70"
          data-testid="routine-edit-field-changes"
        >
          {data.fieldChanges.map((change) => (
            <div
              key={change.key}
              className="flex flex-col gap-1 px-3 py-2 text-xs sm:flex-row sm:items-baseline sm:gap-3 sm:px-4"
            >
              <div className="flex w-full shrink-0 items-center gap-1.5 text-muted-foreground sm:w-28">
                {fieldIcon(change.kind)}
                <span className="truncate font-medium">{change.label}</span>
              </div>
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
                {change.before != null && change.after != null ? (
                  <>
                    <span
                      className={cn(
                        "break-words text-muted-foreground line-through",
                        change.mono && "font-mono",
                      )}
                    >
                      {change.before}
                    </span>
                    <ArrowRight
                      className="size-3 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span
                      className={cn(
                        "break-words font-medium text-foreground",
                        change.mono && "font-mono",
                      )}
                    >
                      {change.after}
                    </span>
                  </>
                ) : (
                  <span
                    className={cn(
                      "break-words font-medium text-foreground",
                      change.mono && "font-mono",
                    )}
                  >
                    {change.after ?? change.before ?? "Updated"}
                  </span>
                )}
                {change.detail ? (
                  <span className="font-mono text-(length:--text-micro) text-muted-foreground">
                    {change.detail}
                  </span>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {hasInstructionsDiff ? (
        <div
          className="space-y-2 px-3 py-2.5 sm:px-4 sm:py-3"
          data-testid="routine-edit-instructions-diff"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setInstructionsExpanded((prev) => !prev)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground hover:text-foreground/80"
              aria-expanded={instructionsExpanded}
            >
              <FileText className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <span>{data.kind === "created" ? "Instructions" : "Instructions diff"}</span>
              <TaskChatDiffCounts
                added={diffData.added}
                removed={diffData.removed}
                className="ml-1 text-(length:--text-micro)"
              />
              {instructionsExpanded ? (
                <ChevronUp className="size-3.5 text-muted-foreground" aria-hidden="true" />
              ) : (
                <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
              )}
            </button>
            {instructionsExpanded && data.kind !== "created" && (diffData.hasCollapsedContext || showFullDiff) ? (
              <div className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 p-0.5 text-(length:--text-micro)">
                <button
                  type="button"
                  onClick={() => setShowFullDiff(false)}
                  className={cn(
                    "rounded px-1.5 py-0.5 transition-colors",
                    !showFullDiff
                      ? "bg-selected font-medium text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  Changes
                </button>
                <button
                  type="button"
                  onClick={() => setShowFullDiff(true)}
                  className={cn(
                    "rounded px-1.5 py-0.5 transition-colors",
                    showFullDiff
                      ? "bg-selected font-medium text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  Full diff
                </button>
              </div>
            ) : null}
          </div>

          {instructionsExpanded ? (
            <TaskChatDiffView
              lines={diffData.lines}
              previewLines={16}
            />
          ) : null}
        </div>
      ) : null}

      {confirmingUndo && undoTargetRevision != null ? (
        <div
          className="space-y-2 border-t border-border/70 bg-muted/30 px-3 py-2.5 text-xs sm:px-4"
          data-testid="routine-edit-undo-confirm"
        >
          <p className="font-medium text-foreground">
            Restore revision {undoTargetRevision} as revision {data.toRevisionNumber + 1}?
          </p>
          <p className="text-muted-foreground">
            Revisions {undoTargetRevision}–{data.toRevisionNumber} stay in version history. Previous run history is preserved.
          </p>
          {data.restoreWarnings && data.restoreWarnings.length > 0 ? (
            <ul className="space-y-1 text-warning">
              {data.restoreWarnings.map((warning) => (
                <li key={warning} className="flex items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span>{warning}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={restoring}
              onClick={() => setConfirmingUndo(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={restoring}
              onClick={() => void handleConfirmRestore()}
            >
              <RotateCcw className="size-3" aria-hidden="true" />
              {restoring ? "Restoring…" : `Restore rev ${undoTargetRevision}`}
            </Button>
          </div>
        </div>
      ) : null}

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/20 px-3 py-2 text-xs text-muted-foreground sm:px-4">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="truncate font-medium text-foreground/85">{data.actorName}</span>
          <span aria-hidden="true">·</span>
          <span className="font-mono text-(length:--text-micro)">{data.timestamp}</span>
          {restoredAsRevision != null ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 font-medium text-success">
                <Check className="size-3" aria-hidden="true" />
                Restored rev {undoTargetRevision} as rev {restoredAsRevision}
              </span>
            </>
          ) : isSuperseded ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-(length:--text-micro)">
                Superseded by rev {data.supersededByRevisionNumber}
              </span>
            </>
          ) : (
            <>
              <span aria-hidden="true">·</span>
              <span>Applies starting next run</span>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Link
            to={data.historyHref}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <History className="size-3.5" aria-hidden="true" />
            History
          </Link>
          {showUndoButton && !confirmingUndo ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setConfirmingUndo(true)}
            >
              <RotateCcw className="size-3" aria-hidden="true" />
              Undo
            </Button>
          ) : null}
        </div>
      </footer>
    </ChatRecordCardShell>
  );
}

export function RoutineEditNoticeCard({ notice }: { notice: RoutineEditNoticeData }) {
  return (
    <ChatRecordCardShell
      testId="chat-routine-edit-notice"
      ariaLabel={notice.routineTitle ? `Routine update unavailable: ${notice.routineTitle}` : "Routine update unavailable"}
    >
      <div className="flex items-start gap-2.5 px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium text-foreground">
            {notice.routineTitle ?? "Routine edit"}
            {notice.revisionNumber != null ? (
              <span className="ml-1.5 font-mono text-(length:--text-micro) text-muted-foreground">
                rev {notice.revisionNumber}
              </span>
            ) : null}
          </p>
          <p>{notice.message}</p>
        </div>
      </div>
    </ChatRecordCardShell>
  );
}
