import type {
  ActivityEvent,
  RoutineRevisionDiffResponse,
} from "@paperclipai/shared";
import {
  collectRoutineRestoreWarnings,
  computeRoutineFieldChanges,
  formatRoutineStatusLabel,
  summarizeRoutineCadence,
  type RoutineFieldChange,
} from "@/lib/routine-diff";
import { formatShortTimestamp } from "./record-activity-format";

export type RoutineEditKind = "created" | "updated" | "restored";

export interface RoutineEditDiffCardData {
  id: string;
  kind: RoutineEditKind;
  routineId: string;
  routineTitle: string;
  routineHref: string;
  historyHref: string;
  cadenceSummary?: string | null;
  statusLabel?: string | null;
  fromRevisionId: string | null;
  fromRevisionNumber: number | null;
  toRevisionId: string;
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
  kind: "deleted" | "restricted" | "error";
  routineTitle?: string | null;
  revisionNumber?: number | null;
  message: string;
  onRetry?: () => void;
}

export type TaskChatRoutineEditPresentation =
  | {
      variant: "diff";
      card: RoutineEditDiffCardData;
    }
  | {
      variant: "notice";
      notice: RoutineEditNoticeData;
    };

export interface TaskChatRoutineEditItem {
  id: string;
  kind: "routine_edit";
  timestamp: string;
  routineId: string;
  presentation: TaskChatRoutineEditPresentation;
}

export interface RoutineEditReceipt {
  eventId: string;
  routineId: string;
  action: "routine.revision_created" | "routine.revision_restored";
  revisionId: string;
  revisionNumber: number;
  previousRevisionId: string | null;
  previousRevisionNumber: number | null;
  restoredFromRevisionNumber: number | null;
  routineTitle: string | null;
  changeSummary: string | null;
  actorName: string;
  runId: string | null;
  timestamp: string;
  timestampMs: number;
}

export interface CoalescedRoutineEditGroup {
  id: string;
  routineId: string;
  kind: RoutineEditKind;
  fromRevisionId: string | null;
  fromRevisionNumber: number | null;
  toRevisionId: string;
  toRevisionNumber: number;
  restoredFromRevisionNumber: number | null;
  routineTitle: string | null;
  changeSummary: string | null;
  actorName: string;
  runId: string | null;
  editCount: number;
  timestamp: string;
  timestampMs: number;
}

export const ROUTINE_EDIT_ACTIONS = new Set([
  "routine.revision_created",
  "routine.revision_restored",
]);

const BURST_WINDOW_MS = 60_000;

function readString(details: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = details?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readNumber(details: Record<string, unknown> | null | undefined, key: string): number | null {
  const value = details?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function toMs(value: string | Date): number {
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function toIso(value: string | Date): string {
  if (value instanceof Date) return value.toISOString();
  return value;
}

function fallbackActorName(event: ActivityEvent): string {
  const named = (event as ActivityEvent & { actorName?: string | null }).actorName;
  if (typeof named === "string" && named.trim().length > 0) return named.trim();
  if (event.actorType === "agent") return "An agent";
  if (event.actorType === "user") return event.actorId === "local-board" ? "Board" : "A board member";
  return "Paperclip";
}

export function extractRoutineEditReceipts(events: readonly ActivityEvent[]): RoutineEditReceipt[] {
  const receipts: RoutineEditReceipt[] = [];
  for (const event of events) {
    if (event.entityType !== "routine" || !ROUTINE_EDIT_ACTIONS.has(event.action)) continue;
    const details = event.details ?? null;
    const revisionId = readString(details, "revisionId");
    const revisionNumber = readNumber(details, "revisionNumber");
    if (!revisionId || revisionNumber == null) continue;
    const timestamp = toIso(event.createdAt);
    receipts.push({
      eventId: event.id,
      routineId: event.entityId,
      action: event.action as RoutineEditReceipt["action"],
      revisionId,
      revisionNumber,
      previousRevisionId: readString(details, "previousRevisionId"),
      previousRevisionNumber: readNumber(details, "previousRevisionNumber"),
      restoredFromRevisionNumber: readNumber(details, "restoredFromRevisionNumber"),
      routineTitle: readString(details, "routineTitle"),
      changeSummary: readString(details, "changeSummary"),
      actorName: fallbackActorName(event),
      runId: event.runId ?? null,
      timestamp,
      timestampMs: toMs(event.createdAt),
    });
  }
  return receipts.sort(
    (a, b) => a.timestampMs - b.timestampMs || a.revisionNumber - b.revisionNumber || a.eventId.localeCompare(b.eventId),
  );
}

export function coalesceRoutineEditReceipts(
  receipts: readonly RoutineEditReceipt[],
): CoalescedRoutineEditGroup[] {
  if (receipts.length === 0) return [];
  const groups: CoalescedRoutineEditGroup[] = [];

  for (const receipt of receipts) {
    const prev = groups[groups.length - 1];
    const sameRoutine = prev && prev.routineId === receipt.routineId;
    const sameTurn =
      sameRoutine &&
      ((prev.runId !== null && prev.runId === receipt.runId) ||
        (prev.runId === null &&
          receipt.runId === null &&
          Math.abs(receipt.timestampMs - prev.timestampMs) <= BURST_WINDOW_MS));

    if (prev && sameTurn && prev.toRevisionId !== receipt.revisionId) {
      prev.toRevisionId = receipt.revisionId;
      prev.toRevisionNumber = receipt.revisionNumber;
      prev.editCount += 1;
      prev.timestamp = receipt.timestamp;
      prev.timestampMs = receipt.timestampMs;
      if (receipt.routineTitle) prev.routineTitle = receipt.routineTitle;
      if (receipt.changeSummary) prev.changeSummary = receipt.changeSummary;
      if (receipt.action === "routine.revision_restored") {
        prev.kind = "restored";
        prev.restoredFromRevisionNumber = receipt.restoredFromRevisionNumber;
      } else if (prev.kind !== "created") {
        prev.kind = "updated";
        prev.restoredFromRevisionNumber = null;
      }
      continue;
    }

    const kind: RoutineEditKind =
      receipt.action === "routine.revision_restored"
        ? "restored"
        : receipt.revisionNumber <= 1 && receipt.previousRevisionId === null
          ? "created"
          : "updated";

    groups.push({
      id: receipt.runId
        ? `routine-edit:run:${receipt.runId}:${receipt.routineId}:${receipt.eventId}`
        : `routine-edit:event:${receipt.eventId}`,
      routineId: receipt.routineId,
      kind,
      fromRevisionId: receipt.previousRevisionId,
      fromRevisionNumber: receipt.previousRevisionNumber,
      toRevisionId: receipt.revisionId,
      toRevisionNumber: receipt.revisionNumber,
      restoredFromRevisionNumber: receipt.restoredFromRevisionNumber,
      routineTitle: receipt.routineTitle,
      changeSummary: receipt.changeSummary,
      actorName: receipt.actorName,
      runId: receipt.runId,
      editCount: 1,
      timestamp: receipt.timestamp,
      timestampMs: receipt.timestampMs,
    });
  }

  return groups;
}

export function buildRoutineEditCardData(
  group: CoalescedRoutineEditGroup,
  diff: RoutineRevisionDiffResponse,
): RoutineEditDiffCardData {
  const { routine, baseRevision, targetRevision, lookups } = diff;
  const fieldChanges = baseRevision
    ? computeRoutineFieldChanges(baseRevision, targetRevision, lookups)
    : [];
  const supersededByRevisionNumber =
    routine.latestRevisionId && routine.latestRevisionId !== targetRevision.id
      ? routine.latestRevisionNumber
      : null;

  const kind: RoutineEditKind =
    group.kind === "restored" || targetRevision.restoredFromRevisionId != null
      ? "restored"
      : baseRevision === null && (group.kind === "created" || targetRevision.revisionNumber <= 1)
        ? "created"
        : "updated";

  const restoreWarnings =
    baseRevision && !supersededByRevisionNumber
      ? collectRoutineRestoreWarnings(baseRevision, targetRevision)
      : [];

  return {
    id: group.id,
    kind,
    routineId: routine.id,
    routineTitle: routine.title || group.routineTitle || targetRevision.title,
    routineHref: `/routines/${routine.id}`,
    historyHref: `/routines/${routine.id}?tab=history`,
    cadenceSummary: summarizeRoutineCadence(targetRevision.snapshot.triggers),
    statusLabel: formatRoutineStatusLabel(targetRevision.snapshot.routine.status),
    fromRevisionId: baseRevision?.id ?? group.fromRevisionId,
    fromRevisionNumber: baseRevision?.revisionNumber ?? group.fromRevisionNumber,
    toRevisionId: targetRevision.id,
    toRevisionNumber: targetRevision.revisionNumber,
    restoredFromRevisionNumber: group.restoredFromRevisionNumber,
    editCount: group.editCount,
    actorName: group.actorName,
    timestamp: formatShortTimestamp(group.timestamp) ?? "Just now",
    changeSummary: targetRevision.changeSummary ?? group.changeSummary,
    fieldChanges,
    beforeInstructions: baseRevision ? baseRevision.snapshot.routine.description : null,
    afterInstructions: targetRevision.snapshot.routine.description,
    supersededByRevisionNumber,
    canRestore: routine.canRestore && baseRevision !== null,
    restoreWarnings,
  };
}
