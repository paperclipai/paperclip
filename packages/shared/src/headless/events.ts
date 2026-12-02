import { z } from "zod";
import { formatEventCursor, parseEventCursor } from "./pure.js";

export { formatEventCursor, parseEventCursor };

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
  "task.assigned",
  "task.handed_off",
  "task.cancelled",
  "task.reopened",
  "task.dependencies_changed",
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
