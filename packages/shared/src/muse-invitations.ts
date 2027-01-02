import { z } from "zod";
import type { AgentLifecycleState } from "./types/agent-lifecycle.js";
import { museStopBoundarySchema, type MUSE_ASSET_VERSIONS, type MuseStopBoundary } from "./muse-protocol.js";

/** Only transient pairing responses contain the ticket/setup instruction. */
export interface MuseBinding {
  id: string; generation: number; revision: number;
  status: "pairing" | "connected" | "ready" | "revoked";
  paired: boolean; receiverDetected: boolean; backgroundReplyVerified: boolean;
  pairingExpiresAt: string | null; challengeExpiresAt: string | null;
  lastReceiverContactAt: string | null; lastWorkerActivityAt: string | null; lastVerifiedReplyAt: string | null;
  credentialState: "pending" | "active" | "expired" | "revoked"; refreshExpiresAt: string | null;
  receiverContactTrust: "public_untrusted"; contactPersistenceLagMs: number; clientVersion: string | null;
  qualification: { id: string; expiresAt: string } | null;
  liveAssignments: number; uncertainOperations: number; pendingInputs: number;
  cleanup: { detectorEvidence?: MuseDetectorCleanupEvidence | null; attestationEligible?: boolean; hookScript?: string; authenticatedAfterRevocation?: boolean; pending: boolean; detectorRemovalRequested?: boolean; detectorRemoved: boolean; workerQuiescenceReported: boolean; expiresAt: string | null };
  stop: { status: "none" | "cannot_confirm" | "worker_reported" | "operator_attested"; nativeEffectsUnknown: boolean; boundary: MuseStopBoundary | null; bindingRevision: number | null };
}
export interface MuseInvitation { agent: { id: string; name: string; status: string }; approvalId: string | null; binding: MuseBinding | null }
export const museFreshSetupReviewSchema = z.object({
  id: z.uuid(), companyId: z.uuid(), companyName: z.string(), operatorId: z.string().min(1),
  agentId: z.uuid(), agentName: z.string(), origin: z.string().url(), commit: z.string().regex(/^[0-9a-f]{40}$/),
  expiresAt: z.iso.datetime(), pendingBindingId: z.uuid().nullable(), pendingRevision: z.number().int().positive().nullable(),
}).strict();
export type MuseFreshSetupReview = z.infer<typeof museFreshSetupReviewSchema>;
export const musePairingInputSchema = z.union([
  z.object({ replaceBindingId: z.uuid().optional(), expectedRevision: z.number().int().positive().optional() }).strict(),
  z.object({ freshSetup: museFreshSetupReviewSchema, confirm: z.literal(true) }).strict(),
]);
export interface MuseConnection {
  readReview?: { reviewId: string; documentReads: number; wakeCommentReads: number };
  freshSetup?: { review: MuseFreshSetupReview | null; pending: boolean; unavailable?: boolean };
  enabled: boolean; publicOrigin: string | null; agentStatus: string; agentLifecycleState: AgentLifecycleState;
  canConfigureConnection: boolean; binding: MuseBinding | null; usage: null; cost: null;
}
export interface MusePairing {
  bindingId: string; generation: number; revision: number; ticket: string; expiresAt: string;
  setupInstruction: string; assetVersion: Exclude<typeof MUSE_ASSET_VERSIONS[number], 1>;
}
export interface MuseVerifyResult { bindingId: string; generation: number; revision: number; expiresAt: string; status: "pending" }
export interface MuseInvitationInput { name: string; role: string }
export interface MusePairingInput { replaceBindingId?: string; expectedRevision?: number }
export interface MuseVerifyInput { bindingId: string; generation: number; expectedRevision: number }
export interface MuseRevokeInput extends MuseVerifyInput {}

export const musePickupTargetSchema = z.object({ issueId: z.uuid(), runId: z.uuid() }).strict();
const taskPickup = musePickupTargetSchema.extend({
  bindingId: z.uuid(),
  generation: z.number().int().positive(),
  expectedRevision: z.number().int().positive(),
  expectedIssueUpdatedAt: z.iso.datetime(),
  expectedRunUpdatedAt: z.iso.datetime(),
  confirm: z.literal(true),
});
const messagePickup = taskPickup.extend({
  kind: z.literal("message"),
  expectedChat: z.object({ commentId: z.uuid(), digest: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
});
const taskSelection = taskPickup.omit({ confirm: true });
const messageSelection = messagePickup.omit({ confirm: true });
export const musePickupSelectionSchema = z.union([taskSelection, messageSelection]);
export const musePickupSchema = z.union([taskPickup, messagePickup]);
type TaskSelection = z.infer<typeof taskSelection> & { kind?: never; expectedChat?: never };
type MessageSelection = z.infer<typeof messageSelection>;
export type MusePickupSelection = TaskSelection | MessageSelection;
export type MusePickupInput = MusePickupSelection & { confirm: true };
export type MusePickupEligibility =
  | { selection: null }
  | ({ taskTitle: string; taskIdentifier: string | null } & (
    | { selection: TaskSelection; chatMessage?: never }
    | { selection: MessageSelection; chatMessage: string }
  ));
export type MusePickupReceipt = { runId: string; status: "submitted" };

/** Muse may copy a registered wrapper to a numbered sibling. Match the client's exact filename rules. */
export function isMuseDetectorHookScript(bindingId: string, value: unknown): value is string {
  const prefix = `~/hooks/scripts/paperclip-muse-${bindingId}`;
  return typeof value === "string" && value.startsWith(prefix) && /^(?:-[1-9][0-9]{0,8})?\.sh$/.test(value.slice(prefix.length));
}

export const museDetectorCleanupAttestationSchema = z.object({
  bindingId: z.uuid(), generation: z.number().int().positive(), expectedRevision: z.number().int().positive(),
  qualificationId: z.uuid().nullable(), hookScript: z.string().min(1).max(160), detectorRemoved: z.literal(true),
  observation: z.object({ method: z.literal("hooks.list"), includeDisabled: z.literal(true), hookId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/), outcome: z.literal("exact_hook_absent"),
    observedAt: z.iso.datetime(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
}).strict();
export type MuseDetectorCleanupAttestationInput = z.infer<typeof museDetectorCleanupAttestationSchema>;
export interface MuseDetectorCleanupEvidence {
  bindingId: string; generation: number; qualificationId: string | null; hookScript: string;
  source: "authenticated_worker_report" | "operator_runtime_attestation";
  recordedAt: string; observedAt: string; operatorId: string | null; hookId: string | null;
}
export interface MuseAttestStopInput { boundary: MuseStopBoundary; expectedRevision: number; workerStopped: true }
export const museReconcileReadsSchema = z.object({
  boundary: museStopBoundarySchema, expectedRevision: z.number().int().positive(),
  reviewId: z.string().regex(/^sha256:[0-9a-f]{64}$/), confirm: z.literal(true),
}).strict();
export type MuseReconcileReadsInput = z.infer<typeof museReconcileReadsSchema>;

export interface MuseQualificationBeginResult { qualificationId: string; startedAt: string; expiresAt: string; revision: number }
export interface MuseQualificationEvidence {
  qualificationId: string; startedAt: string; expiresAt: string; stoppedAt: string | null; deadlineEnforcedAt: string | null;
  detectorCleanup?: MuseDetectorCleanupEvidence | null;
  authorityRevoked: boolean; persistenceLagMs: number; cadenceEvidenceComplete: boolean;
  contacts: Array<{ trust: "public_untrusted"; replicaId: string; bucketAt: string; firstAt: string; lastAt: string; contacts: number; gapsAtMostSevenSeconds: number; maxGapMs: number; timestamps: string[]; incomplete: boolean }>;
  assignments: Array<{ id: string; runId: string; issueId: string | null; status: string; interventionObserved: boolean; offeredAt: string; claimedAt: string | null; nativeAcceptedAt: string | null; acceptedResultAt: string | null; finalizedAt: string | null }>;
  idleWindows: Array<{ startedAt: string; endedAt: string }>;
}
