import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { InstanceExperimentalSettings } from "@paperclipai/shared";
import { DELIVERY_QUEUES, notifyDeliveryWork, notifyPluginAvailability } from "./delivery-work-notifications.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { registerIdleLocalWorkProbe } from "./idle-local-work.js";
import { getLiveManagedConfigGeneration, type ManagedInstanceConfig } from "./managed-config.js";
import { notifyLiveRunRecovery, notifyLiveResourceRecovery } from "./live-run-recovery-notifications.js";
import { notifyDeferredExecutionEligibility } from "./deferred-execution-notifications.js";
import { notifyRunDispatch } from "./run-dispatch-notifications.js";
import { notifyNativeEnvironmentSettlement } from "./native-environment-settlement-notifications.js";
import { notifyMuseContactVerification, notifyExternalAgentSettlement } from "../modules/external-agents/index.js";
import { notifyExternalConversationSettlement } from "./external-conversation-settlement-notifications.js";
import { notifyNativeRecoveryNotices } from "./native-recovery-notice-notifications.js";
import { notifyNativeRunProjection } from "./native-run-projection-notifications.js";
import { notifyNativeResultCommit } from "./native-result-commit-notifications.js";
import { notifyNativeWorkspaceFinalization } from "./native-workspace-finalization-notifications.js";
import { notifyCancelledWorkspacePreservation } from "./cancelled-workspace-preservation-notifications.js";
import { notifyInstructionCollection } from "./instruction-collection-notifications.js";
import { notifyDirectoryCleanup } from "./directory-cleanup-notifications.js";
import { notifyInstructionCommit } from "./instruction-commit-notifications.js";
import { notifyScheduledRetryCancellation } from "./scheduled-retry-cancellation-notifications.js";
import { notifyToolConnectionHealth } from "./tool-connection-health-notifications.js";

type InstanceSettingsTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export function hasExperimentalFlagDiff(
  before: InstanceExperimentalSettings,
  after: InstanceExperimentalSettings,
): boolean {
  const beforeRecord = before as unknown as Record<string, unknown>;
  const afterRecord = after as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(beforeRecord), ...Object.keys(afterRecord)]);
  for (const key of keys) {
    if (key === "managedKeys") continue;
    if (beforeRecord[key] !== afterRecord[key]) {
      return true;
    }
  }
  return false;
}

export function hasConnectorFlagDiff(
  before: InstanceExperimentalSettings,
  after: InstanceExperimentalSettings,
): boolean {
  return (
    before.enablePublicMcp !== after.enablePublicMcp
    || before.enableChatConnectors !== after.enableChatConnectors
    || before.enableMicrosoftTeamsBot !== after.enableMicrosoftTeamsBot
    || before.enableTelegramBot !== after.enableTelegramBot
  );
}

/**
 * Invalidates connector plugin agent runtimes in deterministic `company_id`
 * order, matching the `paperclip_connector_flags_runtime_changed()` DB trigger.
 */
export async function invalidateConnectorRuntimes(tx: InstanceSettingsTransaction): Promise<void> {
  await tx.execute(sql`
    DO $$
    DECLARE company uuid;
    BEGIN
      FOR company IN SELECT DISTINCT company_id FROM agents ORDER BY company_id LOOP
        PERFORM paperclip_invalidate_connector_company(company);
      END LOOP;
    END;
    $$
  `);
}

export async function notifyExperimentalFlagSideEffects(
  tx: InstanceSettingsTransaction,
  beforeExperimental: InstanceExperimentalSettings,
  afterExperimental: InstanceExperimentalSettings,
  options: {
    forceMcpTasks?: boolean;
    forceMuse?: boolean;
    forceWorktreeRunExecution?: boolean;
  } = {},
): Promise<void> {
  await notifyPluginAvailability(tx);
  if (options.forceMcpTasks || beforeExperimental.enableMcpTasks !== afterExperimental.enableMcpTasks) {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.mcpTasks);
  }
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.mcpIngressHandoffs);
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.mcpClientMirror);
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.mcpRevocationIndex, "*");
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.mcpEvents, "*");
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.dotEvents, "*");
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.grokDispatch);
  if (options.forceMuse || beforeExperimental.enableMuse !== afterExperimental.enableMuse) {
    await notifyMuseContactVerification(tx);
  }
  if (
    options.forceWorktreeRunExecution
    || beforeExperimental.enableWorktreeRunExecution !== afterExperimental.enableWorktreeRunExecution
  ) {
    await notifyScheduledRetryCancellation(tx);
    await notifyRunDispatch(tx);
    await notifyDeferredExecutionEligibility(tx);
    await notifyLiveRunRecovery(tx);
    await notifyLiveResourceRecovery(tx);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
    await notifyExternalAgentSettlement(tx);
    await notifyInstructionCommit(tx);
    await notifyDirectoryCleanup(tx);
    await notifyInstructionCollection(tx);
    await notifyCancelledWorkspacePreservation(tx);
    await notifyExternalConversationSettlement(tx);
    await notifyNativeRecoveryNotices(tx);
    await notifyNativeRunProjection(tx);
    await notifyNativeEnvironmentSettlement(tx);
    await notifyNativeResultCommit(tx);
    await notifyNativeWorkspaceFinalization(tx);
  }
  await notifyToolConnectionHealth(tx, "*");
}

export type ManagedStateSnapshot = {
  generation: number;
  managedConfig: ManagedInstanceConfig | null;
  hasVisibleExperimentalOverrides: boolean;
  enforcedManagedConfig: ManagedInstanceConfig | null;
};

export type PendingLiveManagedSideEffects = {
  generation: number;
  connectorInvalidation: boolean;
  experimentalChanged: boolean;
  mcpTasksChanged: boolean;
  museChanged: boolean;
  worktreeChanged: boolean;
  beforeExperimental: InstanceExperimentalSettings;
  afterExperimental: InstanceExperimentalSettings;
  beforeManagedState: ManagedStateSnapshot;
  afterManagedState: ManagedStateSnapshot;
};

let pendingLiveSideEffects: PendingLiveManagedSideEffects | null = null;
const liveManagedConfigRefreshListeners = new Set<() => void>();

export function getActivePendingLiveSideEffects(): PendingLiveManagedSideEffects | null {
  if (pendingLiveSideEffects === null) return null;
  if (pendingLiveSideEffects.generation !== getLiveManagedConfigGeneration()) {
    pendingLiveSideEffects = null;
    return null;
  }
  return pendingLiveSideEffects;
}

export function setPendingLiveSideEffects(pending: PendingLiveManagedSideEffects | null): void {
  pendingLiveSideEffects = pending;
}

export function notifyLiveManagedConfigRefreshListeners(): void {
  for (const listener of liveManagedConfigRefreshListeners) listener();
}

export function registerManagedConfigRefreshWorker(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  flushPending: () => Promise<boolean>,
  options?: { retryMs?: number },
) {
  const worker = coordinator.register(DELIVERY_QUEUES.managedConfigRefresh, {
    retryMs: options?.retryMs ?? 5_000,
    runDuringDrain: true,
    bypassConcurrencyLimit: true,
    run: async () => {
      await flushPending();
    },
    hasPending: async () => getActivePendingLiveSideEffects() !== null,
  });
  liveManagedConfigRefreshListeners.add(worker.wake);
  const unregisterIdle = registerIdleLocalWorkProbe(() =>
    getActivePendingLiveSideEffects() !== null ? "present" : "none",
  );
  return {
    ready: worker.ready,
    async stop() {
      liveManagedConfigRefreshListeners.delete(worker.wake);
      unregisterIdle();
      await worker.stop();
    },
  };
}
