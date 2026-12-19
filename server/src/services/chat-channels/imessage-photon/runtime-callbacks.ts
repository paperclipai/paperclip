import { checkpointAuthorityMayAdvance, recordPhotonCheckpointAuthority } from "./external-owner.js";
import { createChatSdkStatePersistence } from "../sdk-state.js";
import { notifyChatEndpointWork } from "../../chat-work-notifications.js";
import { writePhotonCheckpoint } from "../../photon/receiver.js";
import { PhotonState } from "../../photon/state.js";
import { and, eq, inArray, sql } from "drizzle-orm";
import { agentWakeupRequests, chatActions, chatConversations, chatEndpoints, heartbeatRuns, toolConnections } from "@paperclipai/db";
import type { ChatSdkRuntimeCallbacks } from "../../chat-sdk-runtime.js";
import type { PhotonFailureResponsibility } from "../../photon/receiver.js";
import type { Db } from "@paperclipai/db";
import type { RuntimeContext, EndpointRow, EndpointRecord, LiveInboundMessage } from "../runtime-types.js";
import type { createChatReceiverOwnership } from "../runtime/ownership.js";
import type { createChatMessageLifecycle } from "../inbound/lifecycle.js";
type PhotonRuntimeOptions = {
  endpointId: string; connectionId: string; companyId: string; assignedAgentId: string; context: RuntimeContext; lineId: string;
  runtimeCallbackRecord: (endpointId: string, context: RuntimeContext, statuses: EndpointRow["status"][]) => Promise<EndpointRecord | null>;
  runtimeCallbackEndpoint: Parameters<typeof createChatMessageLifecycle>[1]["runtimeCallbackEndpoint"];
  renewDiscordGatewayOwnershipForMessageAdmission: ReturnType<typeof createChatReceiverOwnership>["renewDiscordGatewayOwnershipForMessageAdmission"];
  failureOwners: {
    retireClosedLocal: () => Promise<PhotonFailureResponsibility>;
    recordFailure: (error: unknown) => Promise<void | PhotonFailureResponsibility>;
    retainCleanup: () => Promise<PhotonFailureResponsibility>;
  };
};
export function createPhotonRuntimeCallbacks(db: Db, options: PhotonRuntimeOptions): Pick<ChatSdkRuntimeCallbacks, "onPhotonAssertOwned" | "onPhotonCheckpoint" | "onPhotonFailure"> {
  const { endpointId, connectionId, companyId, assignedAgentId, context, lineId, runtimeCallbackRecord, runtimeCallbackEndpoint, renewDiscordGatewayOwnershipForMessageAdmission } = options;
  return {
    onPhotonFailure: async (error, cleanup) => {
      if (cleanup?.localClosed) {
        const retired = await options.failureOwners.retireClosedLocal();
        if (retired.kind === "retired-local") return retired;
      }
      const result = await options.failureOwners.recordFailure(error);
      return result?.kind === "recorded" ? result : options.failureOwners.retainCleanup();
    },
    onPhotonAssertOwned: async (activeThreadId) => {
      if (!(await runtimeCallbackRecord(endpointId, context, ["verifying", "active", "attention"]))) throw new Error("Photon receiver ownership changed");
      if (activeThreadId) {
        const hasWork = await hasActivePhotonConversationWork(db, {
          companyId,
          endpointId,
          assignedAgentId,
          externalThreadId: activeThreadId,
        });
        if (!hasWork) throw new Error("Photon conversation has no active agent work");
      }
      await db.transaction(async (tx) => {
        const current = await runtimeCallbackEndpoint(tx, endpointId, context, ["attention"]);
        if (!current) return;
        const connection = await tx.select().from(toolConnections).where(eq(toolConnections.id, current.connectionId)).then((rows) => rows[0]);
        if (!connection?.enabled || connection.healthStatus === "failed") throw new Error("Photon endpoint requires operator recovery");
        await notifyChatEndpointWork(tx, connectionId, companyId);
        await tx.update(chatEndpoints).set({ status: current.setup.step === "complete" ? "active" : "verifying", healthMessage: "Photon receiver connected", lastError: null, updatedAt: new Date() }).where(eq(chatEndpoints.id, endpointId));
      });
    },
    onPhotonCheckpoint: (sequence) => db.transaction(async (tx) => {
      if (!(await runtimeCallbackEndpoint(tx, endpointId, context, ["verifying", "active"]))) throw new Error("Photon receiver is no longer current");
      if ((await renewDiscordGatewayOwnershipForMessageAdmission(tx, endpointId, context)).kind !== "owned") throw new Error("Photon receiver lease was replaced");
      const state = new PhotonState({ companyId, endpointId }, createChatSdkStatePersistence(tx));
      const identity = { companyId, endpointId, connectionId, runtimeGeneration: context.generation,
        credentialReferences: context.credentialFingerprint, subject: "checkpoint-only" };
      const provenance = await checkpointAuthorityMayAdvance(state, identity);
      await writePhotonCheckpoint(state, lineId, sequence);
      if (provenance) await recordPhotonCheckpointAuthority(state, identity, sequence);
    })
  };
}

export const PHOTON_MESSAGE_INGRESS_ONLY = true;

export function discardPhotonInboundMessages(
  liveInboundMessages: Map<string, LiveInboundMessage>,
  getCurrentRuntime: () => RuntimeContext["endpointRuntime"] | null,
): void {
  for (const [deliveryId, live] of liveInboundMessages) {
    if (live.runtimeContext?.endpointRuntime === getCurrentRuntime() && live.thread.id.startsWith("imessage-photon:")) liveInboundMessages.delete(deliveryId);
  }
}

export async function hasActivePhotonConversationWork(
  db: Db,
  input: {
    companyId: string;
    endpointId: string;
    assignedAgentId: string;
    externalThreadId: string;
  },
): Promise<boolean> {
  const { companyId, endpointId, assignedAgentId, externalThreadId } = input;
  const activeRun = await db
    .select({ id: heartbeatRuns.id })
    .from(chatConversations)
    .innerJoin(
      heartbeatRuns,
      and(
        eq(heartbeatRuns.companyId, chatConversations.companyId),
        eq(heartbeatRuns.agentId, assignedAgentId),
        eq(
          sql<string>`${heartbeatRuns.contextSnapshot}->>'issueId'`,
          sql<string>`${chatConversations.issueId}::text`,
        ),
        inArray(heartbeatRuns.status, ["queued", "running"]),
      ),
    )
    .where(
      and(
        eq(chatConversations.companyId, companyId),
        eq(chatConversations.endpointId, endpointId),
        eq(chatConversations.externalThreadId, externalThreadId),
        inArray(chatConversations.state, ["active", "waiting"]),
      ),
    )
    .limit(1);
  if (activeRun.length > 0) return true;

  const activeWakeup = await db
    .select({ id: agentWakeupRequests.id })
    .from(chatConversations)
    .innerJoin(
      agentWakeupRequests,
      and(
        eq(agentWakeupRequests.companyId, chatConversations.companyId),
        eq(agentWakeupRequests.agentId, assignedAgentId),
        eq(
          sql<string>`${agentWakeupRequests.payload}->>'issueId'`,
          sql<string>`${chatConversations.issueId}::text`,
        ),
        inArray(agentWakeupRequests.status, ["queued", "claimed"]),
      ),
    )
    .where(
      and(
        eq(chatConversations.companyId, companyId),
        eq(chatConversations.endpointId, endpointId),
        eq(chatConversations.externalThreadId, externalThreadId),
        inArray(chatConversations.state, ["active", "waiting"]),
      ),
    )
    .limit(1);
  if (activeWakeup.length > 0) return true;

  const pendingInboundWake = await db
    .select({ id: chatActions.id })
    .from(chatConversations)
    .innerJoin(
      chatActions,
      and(
        eq(chatActions.companyId, chatConversations.companyId),
        eq(chatActions.endpointId, chatConversations.endpointId),
        eq(chatActions.conversationId, chatConversations.id),
        eq(chatActions.kind, "inbound_wakeup"),
        inArray(chatActions.status, ["preparing", "issued", "processing"]),
      ),
    )
    .where(
      and(
        eq(chatConversations.companyId, companyId),
        eq(chatConversations.endpointId, endpointId),
        eq(chatConversations.externalThreadId, externalThreadId),
        inArray(chatConversations.state, ["active", "waiting"]),
      ),
    )
    .limit(1);
  return pendingInboundWake.length > 0;
}

export function photonRuntimeStatusMayAdvance(
  initial: Pick<EndpointRow, "status">,
  latest: Pick<EndpointRow, "status">,
): boolean {
  return initial.status === "attention" && ["active", "verifying"].includes(latest.status);
}
