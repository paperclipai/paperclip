import { useEffect, useRef, useState } from "react";
import type { PluginTrialGateOverlayProps } from "@paperclipai/plugin-sdk/ui";
import { useCompany } from "@/context/CompanyContext";
import { useCloudTrialStatus } from "@/hooks/useCloudTrialStatus";
import {
  getCloudTrialGateReason,
  subscribeCloudTrialConnectModal,
  type CloudTrialInferenceStatusCompat,
} from "@/lib/cloud-trial-gate";
import { PluginSlotMount, usePluginSlots, type ResolvedPluginSlot } from "@/plugins/slots";

function getSlotKey(slot: ResolvedPluginSlot): string {
  return `${slot.pluginId}:${slot.pluginVersion}:${slot.id}`;
}

/**
 * Global shell controller that watches the selected company's starter-trial
 * inference status and mounts registered `trialGateOverlay` plugin UI slots
 * whenever a trial gate activates (`exhausted` or `work_requires_model`) or
 * the user clicks a "Connect a model" CTA after dismissing it.
 *
 * Mounts each slot inside `PluginSlotMount`'s ErrorBoundary with
 * `fallback={null}`, rendering nothing when no plugin registers the slot,
 * discovery fails, or a slot throws.
 */
export function CloudTrialGate() {
  const { selectedCompanyId, selectedCompany } = useCompany();
  // Dismissible overlay: users may close it, leaving LLM actions blocked until
  // they connect a model provider. Clicking "Connect a model" or triggering a
  // new gate condition (e.g., creating another held task) re-opens it.
  const [modalOpen, setModalOpen] = useState(false);
  // Keep the overlay mounted on its confirmation screen after migration flips
  // `status` to "migrated" and empties `trialAgentIds`, until the user closes it.
  const [holdingMigrationSuccess, setHoldingMigrationSuccess] = useState(false);
  const [lastGatedStatus, setLastGatedStatus] = useState<CloudTrialInferenceStatusCompat | null>(null);
  const lastTriggerKeyRef = useRef<string | null>(null);

  const { status, gateReason, heldIssueIds, llmBlocked } = useCloudTrialStatus(selectedCompanyId);
  const { slots, isLoading, hasDiscoveryFailure, errorMessage } = usePluginSlots({
    slotTypes: ["trialGateOverlay"],
    companyId: selectedCompanyId,
    enabled: Boolean(selectedCompanyId),
  });

  const isGated = Boolean(selectedCompanyId) && llmBlocked && Boolean(status);
  const triggerKey = isGated
    ? `${gateReason ?? "exhausted"}:${heldIssueIds.join(",")}:${status?.blockedRun?.runId ?? ""}`
    : null;

  const prevCompanyIdRef = useRef<string | null>(selectedCompanyId);

  useEffect(() => {
    if (prevCompanyIdRef.current === selectedCompanyId) return;
    prevCompanyIdRef.current = selectedCompanyId;
    setModalOpen(false);
    setHoldingMigrationSuccess(false);
    setLastGatedStatus(null);
    lastTriggerKeyRef.current = null;
  }, [selectedCompanyId]);

  useEffect(() => {
    if (isGated && status) {
      setLastGatedStatus(status);
      if (triggerKey && triggerKey !== lastTriggerKeyRef.current) {
        lastTriggerKeyRef.current = triggerKey;
        setModalOpen(true);
      }
    } else if (!holdingMigrationSuccess) {
      lastTriggerKeyRef.current = null;
      setModalOpen(false);
    }
  }, [isGated, status, triggerKey, holdingMigrationSuccess]);

  useEffect(() => {
    return subscribeCloudTrialConnectModal(() => {
      if (status || lastGatedStatus) {
        setModalOpen(true);
      }
    });
  }, [status, lastGatedStatus]);

  const sessionKey = selectedCompanyId ?? "";
  const latchedRef = useRef<{
    sessionKey: string;
    slots: ResolvedPluginSlot[];
  } | null>(null);
  if (latchedRef.current && latchedRef.current.sessionKey !== sessionKey) {
    latchedRef.current = null;
  }

  const hasDiscoveryError = Boolean(errorMessage || hasDiscoveryFailure);
  const isDiscoverySuccess = !isLoading && !hasDiscoveryError;

  if (selectedCompanyId) {
    if (isDiscoverySuccess) {
      latchedRef.current = { sessionKey, slots };
    } else if (!latchedRef.current) {
      return null;
    }
  }

  const modalStatus = isGated ? status : lastGatedStatus ?? status;
  const shouldShowModal =
    Boolean(selectedCompanyId) &&
    Boolean(modalStatus) &&
    (modalOpen || holdingMigrationSuccess);

  if (!selectedCompanyId || !modalStatus || !shouldShowModal || !latchedRef.current) {
    return null;
  }

  const activeSlots = latchedRef.current.slots;
  if (activeSlots.length === 0) {
    return null;
  }

  const handleClose = () => {
    setHoldingMigrationSuccess(false);
    setModalOpen(false);
  };

  const handleMigrationStart = () => {
    // Lock the overlay open BEFORE POST /migrate fires so the server's
    // WebSocket `cloud_trial.status.updated` event cannot unmount the
    // dialog before the confirmation screen renders.
    setHoldingMigrationSuccess(true);
  };

  const handleMigrated = () => {
    setHoldingMigrationSuccess(true);
  };

  const trialGateOverlay: PluginTrialGateOverlayProps = {
    companyId: selectedCompanyId,
    open: shouldShowModal,
    reason: gateReason ?? getCloudTrialGateReason(modalStatus),
    canMigrate: modalStatus.canMigrate !== false,
    onClose: handleClose,
    onMigrationStart: handleMigrationStart,
    onMigrated: handleMigrated,
  };

  return (
    <>
      {activeSlots.map((slot) => {
        const slotKey = getSlotKey(slot);
        return (
          <PluginSlotMount
            key={slotKey}
            slot={slot}
            context={{
              companyId: selectedCompanyId,
              companyPrefix: selectedCompany?.issuePrefix ?? null,
            }}
            componentProps={{ trialGateOverlay }}
            fallback={null}
          />
        );
      })}
    </>
  );
}
