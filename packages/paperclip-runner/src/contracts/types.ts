export interface NativeRunIdentity {
  runId: string;
  sessionId: string;
  companyId: string;
  issueId: string;
  agentId: string;
}

export type NativeRunEventType = "run.started" | "run.completed";

export interface NativeRunEvent {
  eventId: string;
  runId: string;
  sequence: number;
  type: NativeRunEventType;
}

export type NativeRunStatus = "succeeded" | "failed" | "cancelled";

export interface NativeRunResult {
  runId: string;
  status: NativeRunStatus;
  summary: string;
}

export interface NativeToolCatalog {
  readonly maxOperations?: number;
  readonly maxBytes?: number;
  readonly appToolDelivery?: "deferred";
  readonly bridge?: {
    readonly maxBytes: number;
    readonly perToolOverheadBytes: number;
    readonly extraServerReserveBytes: number;
    readonly minBytes: number;
  };
}

export interface NativeSessionCapabilities {
  resume: boolean;
  typedEvents: boolean;
  typedEventFamilies?: TypedEventFamilyCapability[];
  steering: boolean;
  queuedFollowUp?: boolean;
  interruption: boolean;
  structuredResult: boolean;
  /** Defaults to existing provider terminal guarantees when omitted. */
  completionBoundary?: "provider_termination" | "paperclip_work_session";
  /** External work-session completion does not prove a remote process exited. */
  providerTermination?: "confirmed" | "unavailable";
  providerTranscriptStreaming?: boolean;
  read?: boolean;
  reconciliation?: boolean;
  usage?: boolean;
  dynamicTools?: boolean;
  /** Can replace the authorized tool declarations while recovering the same provider session. */
  toolRefreshOnResume?: boolean;
  toolCatalog?: NativeToolCatalog;
  runtimeRequestResolution?: boolean;
  runtimeRequestHandoff?: boolean;
  goals?: boolean;
  threadLineage?: boolean;
  /** Can select reasoning for one turn without changing subsequent turns. */
  perTurnReasoning?: boolean;
  collaborationModes?: Array<"default" | "plan">;
  unsupported?: string[];
}

export interface NativeUserMessage {
  role: "user";
  text: string;
}
import type { TypedEventFamilyCapability } from "../provider-events.js";

/** Live provider handshake; queued follow-up is distinct from active steering. */
export interface NativeTurnControlCapabilities {
  steering: boolean;
  queuedFollowUp: boolean;
}
