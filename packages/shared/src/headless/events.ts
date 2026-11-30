import { z } from "zod";

export const BOARD_EVENT_TYPES = [
  "thread.posted",
  "comment.posted",
  "task.created",
  "task.ready",
  "task.claimed",
  "task.lease_renewed",
  "task.lease_released",
  "task.lease_expired_requeued",
  "task.lease_poison_blocked",
  "task.completed",
  "task.failed",
  "task.blocked",
  "task.unblocked",
  "labels.changed",
  "interaction.created",
  "interaction.resolved",
  "approval.resolved",
] as const;

export type BoardEventType = (typeof BOARD_EVENT_TYPES)[number];

export const boardEventTypeSchema = z.enum(BOARD_EVENT_TYPES);

export interface BoardEventActor {
  type: "user" | "agent" | "system";
  id?: string | null;
  name?: string | null;
  profile?: string | null;
}

export interface BoardEventView {
  cursor: string;
  seq: number;
  type: BoardEventType;
  companyId: string;
  channel: string | null;
  issueId: string | null;
  identifier: string | null;
  actor: BoardEventActor;
  payload: Record<string, unknown>;
  createdAt: string;
}

const EVENT_CURSOR_RE = /^evt_([0-9]+)$/;

export function formatEventCursor(seq: number): string {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new Error(`Invalid event sequence number: ${seq}`);
  }
  return `evt_${seq}`;
}

export function parseEventCursor(cursor: string): number | null {
  const match = EVENT_CURSOR_RE.exec(cursor.trim());
  if (!match) return null;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}
