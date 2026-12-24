import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { PluginTrialGateOverlayProps } from "@paperclipai/plugin-sdk/ui";
import { useCompany } from "@/context/CompanyContext";
import { useCloudTrialStatus } from "@/hooks/useCloudTrialStatus";
import {
  getCloudTrialGateReason,
  subscribeCloudTrialConnectModal,
  type CloudTrialInferenceStatusCompat,
} from "@/lib/cloud-trial-gate";
import { PluginSlotMount, usePluginSlots, type ResolvedPluginSlot } from "@/plugins/slots";

const CloudTrialExhaustedModal = lazy(() =>
  import("@/components/CloudTrialExhaustedModal").then((module) => ({
    default: module.CloudTrialExhaustedModal,
  })),
);

const EMPTY_FAILED_SLOT_KEYS: ReadonlySet<string> = new Set();

function getSlotKey(slot: ResolvedPluginSlot): string {
  return `${slot.pluginId}:${slot.pluginVersion}:${slot.id}`;
}

function SlotFailureReporter({
  slotKey,
  scopeKey,
  onFail,
  onRecover,
}: {
  slotKey: string;
  scopeKey: string;
  onFail: (scopeKey: string, slotKey: string) => void;
  onRecover: (scopeKey: string, slotKey: string) => void;
}) {
  useEffect(() => {
    onFail(scopeKey, slotKey);
    return () => {
      onRecover(scopeKey, slotKey);
    };
  }, [scopeKey, slotKey, onFail, onRecover]);
  return null;
}

/**
 * Global shell controller that watches the selected company's Cloud starter
 * inference status and surfaces the connect-a-model overlay whenever a trial
 * gate activates (`exhausted` or `work_requires_model`) or the user clicks a
 * "Connect a model" CTA after dismissing it.
 *
 * When a plugin registers a `trialGateOverlay` UI slot, mounts it inside
 * `PluginSlotMount`'s ErrorBoundary (suppressing the legacy modal while
 * retaining `<CloudTrialExhaustedModal />` as fallback if discovery fails,
 * none is registered, or every registered plugin slot throws).
 */
export function CloudTrialGate() {
  const { selectedCompanyId, selectedCompany } = useCompany();
  // Dismissible modal: users may close it, leaving LLM actions blocked until
  // they connect a model provider. Clicking "Connect a model" or triggering a
  // new gate condition (e.g., creating another held task) re-opens it.
  const [modalOpen, setModalOpen] = useState(false);
  // Keep the modal mounted on its confirmation screen after migration flips
  // `status` to "migrated" and empties `trialAgentIds`, until the user clicks
  // "Continue to workspace".
  const [holdingMigrationSuccess, setHoldingMigrationSuccess] = useState(false);
  const [lastGatedStatus, setLastGatedStatus] = useState<CloudTrialInferenceStatusCompat | null>(null);
  const lastTriggerKeyRef = useRef<string | null>(null);

  const { status, gateReason, heldIssueIds, llmBlocked } = useCloudTrialStatus(selectedCompanyId);
  const { slots, isLoading, hasDiscoveryFailure, errorMessage } = usePluginSlots({
    slotTypes: ["trialGateOverlay"],
    companyId: selectedCompanyId,
    enabled: Boolean(selectedCompanyId),
  });

  const [failedState, setFailedState] = useState<{
    scopeKey: string;
    keys: ReadonlySet<string>;
  }>(() => ({
    scopeKey: "",
    keys: EMPTY_FAILED_SLOT_KEYS,
  }));

  const handleSlotFail = useCallback((scopeKey: string, slotKey: string) => {
    setFailedState((prev) => {
      const base = prev.scopeKey === scopeKey ? prev.keys : EMPTY_FAILED_SLOT_KEYS;
      if (base.has(slotKey)) return prev;
      const next = new Set(base);
      next.add(slotKey);
      return { scopeKey, keys: next };
    });
  }, []);

  const handleSlotRecover = useCallback((scopeKey: string, slotKey: string) => {
    setFailedState((prev) => {
      if (prev.scopeKey !== scopeKey || !prev.keys.has(slotKey)) return prev;
      const next = new Set(prev.keys);
      next.delete(slotKey);
      return { scopeKey, keys: next };
    });
  }, []);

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
    mode: "legacy" | "plugin";
    slots?: ResolvedPluginSlot[];
  } | null>(null);
  if (latchedRef.current && latchedRef.current.sessionKey !== sessionKey) {
    latchedRef.current = null;
  }

  const hasDiscoveryError = Boolean(errorMessage || hasDiscoveryFailure);
  const isDiscoverySuccess = !isLoading && !hasDiscoveryError;

  if (selectedCompanyId) {
    if (isDiscoverySuccess) {
      if (slots.length === 0) {
        latchedRef.current = { sessionKey, mode: "legacy" };
      } else {
        latchedRef.current = { sessionKey, mode: "plugin", slots };
      }
    } else if (!latchedRef.current && (!isLoading || hasDiscoveryError)) {
      latchedRef.current = { sessionKey, mode: "legacy" };
    }
  }

  const modalStatus = isGated ? status : lastGatedStatus ?? status;
  const shouldShowModal =
    Boolean(selectedCompanyId) &&
    Boolean(modalStatus) &&
    (modalOpen || holdingMigrationSuccess);

  if (!selectedCompanyId || !modalStatus || !shouldShowModal) {
    return null;
  }

  if (!latchedRef.current) {
    // Plugin discovery is still loading — defer legacy modal to avoid flashing.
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

  const legacyModal = (
    <Suspense fallback={null}>
      <CloudTrialExhaustedModal
        open={shouldShowModal}
        companyId={selectedCompanyId}
        status={modalStatus}
        required={false}
        onOpenChange={(open) => {
          if (!open) {
            handleClose();
          }
        }}
        onMigrationStart={handleMigrationStart}
        onMigrated={handleMigrated}
      />
    </Suspense>
  );

  if (latchedRef.current.mode === "legacy") {
    return legacyModal;
  }

  const activeSlots = latchedRef.current.slots ?? [];
  const activeSlotKeys = activeSlots.map(getSlotKey);
  const scopeKey = `${sessionKey}\0${activeSlotKeys.join("\0")}`;
  const failedKeys = failedState.scopeKey === scopeKey ? failedState.keys : EMPTY_FAILED_SLOT_KEYS;
  const allSlotsFailed = activeSlotKeys.length > 0 && activeSlotKeys.every((key) => failedKeys.has(key));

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
      {activeSlots.map((slot, index) => {
        const slotKey = activeSlotKeys[index]!;
        return (
          <PluginSlotMount
            key={slotKey}
            slot={slot}
            context={{
              companyId: selectedCompanyId,
              companyPrefix: selectedCompany?.issuePrefix ?? null,
            }}
            componentProps={{ trialGateOverlay }}
            fallback={
              <SlotFailureReporter
                slotKey={slotKey}
                scopeKey={scopeKey}
                onFail={handleSlotFail}
                onRecover={handleSlotRecover}
              />
            }
          />
        );
      })}
      {allSlotsFailed ? legacyModal : null}
    </>
  );
}
