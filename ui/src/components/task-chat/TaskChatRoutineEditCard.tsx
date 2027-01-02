import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Bell,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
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
  X,
} from "lucide-react";
import { Link } from "@/lib/router";
import { buildLineDiff } from "@/lib/line-diff";
import {
  toUnifiedDiffLines,
  type RoutineFieldChangeKind,
} from "@/lib/routine-diff";
import { cn } from "@/lib/utils";
import { copyTextToClipboard } from "@/lib/clipboard";
import { routinesApi, type RestoreRoutineRevisionResponse } from "@/api/routines";
import { describeError } from "@/api/errors";
import { queryKeys } from "@/lib/queryKeys";
import { useToastActions } from "@/context/ToastContext";
import { Button } from "@/components/ui/button";
import {
  ChatRecordCardShell,
  ChatRecordSemanticChip,
} from "./ChatRecordTable";
import { useDiffLineWrap } from "@/lib/diff-line-wrap";
import {
  DiffLineWrapToggle,
  TaskChatDiffCounts,
  TaskChatDiffView,
} from "./TaskChatDiffView";
import type {
  RoutineEditDiffCardData,
  RoutineEditNoticeData,
  TaskChatRoutineEditItem,
} from "./routine-edit-items";

export type { RoutineEditDiffCardData, RoutineEditNoticeData };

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

type RestoredWebhookSecretMaterial = RestoreRoutineRevisionResponse["secretMaterials"][number];

export type RoutineEditRestoreResult =
  | number
  | {
      revisionNumber: number;
      secretMaterials?: RestoredWebhookSecretMaterial[];
    }
  | void;

export function RoutineEditDiffCard({
  data,
  defaultConfirmUndo = false,
  onRestore,
}: {
  data: RoutineEditDiffCardData;
  defaultConfirmUndo?: boolean;
  onRestore?: (
    targetRevisionId: string,
    targetRevisionNumber: number,
  ) => Promise<RoutineEditRestoreResult> | RoutineEditRestoreResult;
}) {
  const [showFullDiff, setShowFullDiff] = useState(false);
  const [instructionsExpanded, setInstructionsExpanded] = useState(true);
  const { wrapLines, toggleWrapLines } = useDiffLineWrap();
  const [confirmingUndo, setConfirmingUndo] = useState(defaultConfirmUndo);
  const [restoredAsRevision, setRestoredAsRevision] = useState<number | null>(null);
  const [restoredSecretMaterials, setRestoredSecretMaterials] = useState<
    RestoredWebhookSecretMaterial[]
  >([]);
  const [copiedCredentialKey, setCopiedCredentialKey] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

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
  const undoTargetRevisionId = data.fromRevisionId;
  const showUndoButton =
    Boolean(data.canRestore) &&
    undoTargetRevision != null &&
    undoTargetRevisionId != null &&
    !isSuperseded &&
    restoredAsRevision == null;

  useEffect(() => {
    if (isSuperseded && confirmingUndo) {
      setConfirmingUndo(false);
      setRestoreError(null);
    }
  }, [isSuperseded, confirmingUndo]);

  const handleCopyCredential = async (key: string, value: string) => {
    setCopyError(null);
    try {
      await copyTextToClipboard(value);
      setCopiedCredentialKey(key);
      window.setTimeout(() => {
        setCopiedCredentialKey((prev) => (prev === key ? null : prev));
      }, 2000);
    } catch (error) {
      setCopyError(describeError(error, { action: "copy the webhook credential" }).body);
    }
  };

  const handleConfirmRestore = async () => {
    if (isSuperseded || undoTargetRevision == null || !undoTargetRevisionId || restoring) return;
    setRestoring(true);
    setRestoreError(null);
    try {
      const result = await onRestore?.(undoTargetRevisionId, undoTargetRevision);
      const nextRevisionNumber =
        typeof result === "number"
          ? result
          : result && typeof result === "object" && typeof result.revisionNumber === "number"
            ? result.revisionNumber
            : data.toRevisionNumber + 1;
      const materials =
        result && typeof result === "object" && Array.isArray(result.secretMaterials)
          ? result.secretMaterials
          : [];
      setRestoredAsRevision(nextRevisionNumber);
      setRestoredSecretMaterials(materials);
      setConfirmingUndo(false);
    } catch (error) {
      setRestoreError(describeError(error, { action: "restore the revision" }).body);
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
              <span className="rounded-full border border-border bg-muted/50 px-2 py-0.5 font-mono text-xs text-muted-foreground tabular-nums">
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
                <span className="truncate font-semibold">{change.label}</span>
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
                        "break-words font-semibold text-foreground",
                        change.mono && "font-mono",
                      )}
                    >
                      {change.after}
                    </span>
                  </>
                ) : (
                  <span
                    className={cn(
                      "break-words font-semibold text-foreground",
                      change.mono && "font-mono",
                    )}
                  >
                    {change.after ?? change.before ?? "Updated"}
                  </span>
                )}
                {change.detail ? (
                  <span className="font-mono text-xs text-muted-foreground">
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
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground hover:text-foreground/80"
              aria-expanded={instructionsExpanded}
            >
              <FileText className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <span>{data.kind === "created" ? "Instructions" : "Instructions diff"}</span>
              <TaskChatDiffCounts
                added={diffData.added}
                removed={diffData.removed}
                className="ml-1 text-xs"
              />
              {instructionsExpanded ? (
                <ChevronUp className="size-3.5 text-muted-foreground" aria-hidden="true" />
              ) : (
                <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
              )}
            </button>
            {instructionsExpanded ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <DiffLineWrapToggle wrapped={wrapLines} onToggle={toggleWrapLines} />
                {data.kind !== "created" && (diffData.hasCollapsedContext || showFullDiff) ? (
                  <div className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setShowFullDiff(false)}
                      className={cn(
                        "rounded px-1.5 py-0.5 transition-colors",
                        !showFullDiff
                          ? "bg-selected font-semibold text-foreground"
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
                          ? "bg-selected font-semibold text-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Full diff
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {instructionsExpanded ? (
            <TaskChatDiffView
              lines={diffData.lines}
              previewLines={16}
              showWrapToggle={false}
            />
          ) : null}
        </div>
      ) : null}

      {confirmingUndo && !isSuperseded && restoredAsRevision == null && undoTargetRevision != null ? (
        <div
          className="space-y-2 border-t border-border/70 bg-muted/30 px-3 py-2.5 text-xs sm:px-4"
          data-testid="routine-edit-undo-confirm"
        >
          <p className="font-semibold text-foreground">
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
          {restoreError ? (
            <p className="text-destructive" role="alert">
              {restoreError}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={restoring}
              onClick={() => {
                setConfirmingUndo(false);
                setRestoreError(null);
              }}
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

      {restoredSecretMaterials.length > 0 ? (
        <div
          className="space-y-2 border-t border-border/70 bg-muted/30 px-3 py-2.5 text-xs sm:px-4"
          data-testid="routine-edit-restored-webhook-secrets"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-1.5 text-warning">
              <KeyRound className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <div className="space-y-0.5">
                <p className="font-semibold text-foreground">
                  Recreated webhook credentials (shown once)
                </p>
                <p className="text-muted-foreground">
                  Copy these values now. They will not be displayed again after you dismiss this notice.
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 px-1.5 text-xs text-muted-foreground hover:text-foreground"
              aria-label="Dismiss webhook credentials"
              onClick={() => {
                setRestoredSecretMaterials([]);
                setCopyError(null);
              }}
            >
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          </div>
          {copyError ? (
            <p className="text-destructive" role="alert">
              {copyError}
            </p>
          ) : null}
          <div className="space-y-2">
            {restoredSecretMaterials.map((material) => {
              const urlKey = `url:${material.triggerId}`;
              const secretKey = `secret:${material.triggerId}`;
              return (
                <div
                  key={material.triggerId}
                  className="space-y-1.5 rounded-md border border-border bg-background/80 p-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-xs text-muted-foreground">
                      URL: <span className="text-foreground">{material.webhookUrl}</span>
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-6 shrink-0 px-2 text-xs"
                      onClick={() => handleCopyCredential(urlKey, material.webhookUrl)}
                    >
                      {copiedCredentialKey === urlKey ? (
                        <Check className="size-3" aria-hidden="true" />
                      ) : (
                        <Copy className="size-3" aria-hidden="true" />
                      )}
                      {copiedCredentialKey === urlKey ? "Copied" : "Copy URL"}
                    </Button>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-xs text-muted-foreground">
                      Secret: <span className="text-foreground">{material.webhookSecret}</span>
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-6 shrink-0 px-2 text-xs"
                      onClick={() => handleCopyCredential(secretKey, material.webhookSecret)}
                    >
                      {copiedCredentialKey === secretKey ? (
                        <Check className="size-3" aria-hidden="true" />
                      ) : (
                        <Copy className="size-3" aria-hidden="true" />
                      )}
                      {copiedCredentialKey === secretKey ? "Copied" : "Copy secret"}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/20 px-3 py-2 text-xs text-muted-foreground sm:px-4">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="truncate font-semibold text-foreground/85">{data.actorName}</span>
          <span aria-hidden="true">·</span>
          <span className="font-mono text-xs">{data.timestamp}</span>
          {restoredAsRevision != null ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 font-semibold text-success">
                <Check className="size-3" aria-hidden="true" />
                Restored rev {undoTargetRevision} as rev {restoredAsRevision}
              </span>
            </>
          ) : isSuperseded ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-xs">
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
  const isLoadFailure = notice.kind === "error";
  return (
    <ChatRecordCardShell
      testId="chat-routine-edit-notice"
      ariaLabel={notice.routineTitle ? `Routine update unavailable: ${notice.routineTitle}` : "Routine update unavailable"}
    >
      <div className="flex items-start justify-between gap-2.5 px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        <div className="flex min-w-0 items-start gap-2.5">
          {isLoadFailure ? (
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
          ) : (
            <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          )}
          <div className="min-w-0 space-y-0.5">
            <p className="font-semibold text-foreground">
              {notice.routineTitle ?? "Routine edit"}
              {notice.revisionNumber != null ? (
                <span className="ml-1.5 font-mono text-xs text-muted-foreground">
                  rev {notice.revisionNumber}
                </span>
              ) : null}
            </p>
            <p>{notice.message}</p>
          </div>
        </div>
        {isLoadFailure && notice.onRetry ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 shrink-0 px-2.5 text-xs"
            onClick={notice.onRetry}
          >
            Retry
          </Button>
        ) : null}
      </div>
    </ChatRecordCardShell>
  );
}

export function TaskChatRoutineEditCard({
  item,
  companyId,
}: {
  item: TaskChatRoutineEditItem;
  companyId?: string | null;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();

  if (item.presentation.variant === "notice") {
    return <RoutineEditNoticeCard notice={item.presentation.notice} />;
  }

  const { card } = item.presentation;

  const handleRestore = async (targetRevisionId: string, targetRevisionNumber: number) => {
    const response = await routinesApi.restoreRevision(card.routineId, targetRevisionId, {
      changeSummary: `Restored revision ${targetRevisionNumber} from chat`,
      expectedLatestRevisionId: card.toRevisionId,
    });
    pushToast({
      title: `Restored revision ${response.restoredFromRevisionNumber} as revision ${response.revision.revisionNumber}`,
      body:
        response.secretMaterials.length > 0
          ? "Webhook triggers were recreated with new credentials shown in the card below."
          : "Previous run history is preserved.",
      tone: "success",
    });
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.routines.detail(card.routineId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.routines.revisions(card.routineId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.routines.revisionDiffPrefix(card.routineId) }),
      ...(companyId
        ? [queryClient.invalidateQueries({ queryKey: queryKeys.routines.list(companyId) })]
        : []),
    ]);
    return {
      revisionNumber: response.revision.revisionNumber,
      secretMaterials: response.secretMaterials,
    };
  };

  return <RoutineEditDiffCard data={card} onRestore={handleRestore} />;
}
