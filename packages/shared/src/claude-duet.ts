import { z } from "zod";
import type { DotBinding, DotConnection, DotInvitation } from "./dot-invitations.js";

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
