import type { AgentLifecycleState } from "./types/agent-lifecycle.js";

/** JSON responses for the operator-owned Dot invitation flow. Pairing capabilities are transient. */
export interface DotBinding {
  id: string;
  companyId?: string;
  agentId?: string;
  generation?: number;
  status: string;
  connected: boolean;
  subscriptionVerified: boolean;
  /** Only visible to the eligible operator who created the pending pairing. */
  pairingOperatorId?: string;
  setupVerification?: "available" | "operator_required" | "reconnect";
  subscriptionExpired?: boolean;
  subscriptionRenewalOperatorId?: string;
  subscriptionExpiresInMs?: number | null;
  assignment?: { status: string; attentionRequired: boolean } | null;
  /** Returned only to the pairing operator on a ready, idle Dot connection. */
  chatOperatorId?: string;
  pickupOffer?: { assignmentId: string; runId: string; operatorId: string; expiresInMs: number };
  hasPendingChallenge: boolean;
  pairingExpiresAt: string | null;
  challengeExpiresAt: string | null;
}
export interface DotInvitation {
  agent: { id: string; name: string; status: string };
  approvalId: string | null;
  binding: DotBinding | null;
}
export interface DotConnection {
  enabled: boolean;
  resourceUrl: string | null;
  agentStatus: string;
  agentLifecycleState: AgentLifecycleState;
  canConfigureConnection: boolean;
  binding: DotBinding | null;
}
export interface DotPairing { bindingId: string; pairingCode: string; expiresAt: string }
