import { z } from "zod";
import type { DotBinding, DotConnection, DotInvitation } from "./dot-invitations.js";

export const DUET_OPERATION_RECOVERY =
  "Use a distinct stable requestId for each step, including the report and finish. " +
  "If you lose the response to an assignment operation with a requestId or its status is pending, reserved or admitted, " +
  "repeat only paperclip_duet_operation_status with the same assignmentId and requestId. " +
  "Wait briefly between checks. When reconnecting, use the retryAfterMs delay. Stop if you cannot identify the original request. " +
  "Only a completed finish confirms the turn ended.";

export const createDuetInvitationSchema = z.object({ name: z.string().trim().min(1).max(100) }).strict();
export const pairDuetBindingSchema = z.object({ replaceBindingId: z.uuid().optional() }).strict();
export const revokeDuetBindingSchema = z.object({ bindingId: z.uuid() }).strict();

export interface DuetBinding extends DotBinding {
  providerKind: "claude_duet";
  /** Confirming a tool call does not establish unattended delivery. */
  wakeVerified: false;
}

export interface DuetInvitation extends DotInvitation {
  binding: DuetBinding | null;
}

export interface DuetConnection extends DotConnection {
  /** The signed-in operator has permission to change this agent's configuration. */
  canManageBinding: boolean;
  binding: DuetBinding | null;
}
