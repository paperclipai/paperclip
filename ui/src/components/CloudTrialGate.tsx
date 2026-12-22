import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useCompany } from "@/context/CompanyContext";
import { useCloudTrialStatus } from "@/hooks/useCloudTrialStatus";
import {
  subscribeCloudTrialConnectModal,
  type CloudTrialInferenceStatusCompat,
} from "@/lib/cloud-trial-gate";

const CloudTrialExhaustedModal = lazy(() =>
  import("@/components/CloudTrialExhaustedModal").then((module) => ({
    default: module.CloudTrialExhaustedModal,
  })),
);

/**
 * Global shell controller that watches the selected company's Cloud starter
 * inference status and surfaces the connect-a-model modal whenever a trial
 * gate activates (`exhausted` or `work_requires_model`) or the user clicks a
 * "Connect a model" CTA after dismissing it.
 */
export function CloudTrialGate() {
  const { selectedCompanyId } = useCompany();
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

  const isGated = Boolean(selectedCompanyId) && llmBlocked && Boolean(status);
  const triggerKey = isGated
    ? `${gateReason ?? "exhausted"}:${heldIssueIds.join(",")}:${status?.blockedRun?.runId ?? ""}`
    : null;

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

  useEffect(() => {
    setModalOpen(false);
    setHoldingMigrationSuccess(false);
    setLastGatedStatus(null);
    lastTriggerKeyRef.current = null;
  }, [selectedCompanyId]);

  const modalStatus = isGated ? status : lastGatedStatus ?? status;
  const shouldShowModal =
    Boolean(selectedCompanyId) &&
    Boolean(modalStatus) &&
    (modalOpen || holdingMigrationSuccess);

  if (!selectedCompanyId || !modalStatus || !shouldShowModal) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <CloudTrialExhaustedModal
        open={shouldShowModal}
        companyId={selectedCompanyId}
        status={modalStatus}
        required={false}
        onOpenChange={(open) => {
          if (!open) {
            setHoldingMigrationSuccess(false);
            setModalOpen(false);
          }
        }}
        onMigrationStart={() => {
          // Lock the modal open BEFORE POST /migrate fires so the server's
          // WebSocket `cloud_trial.status.updated` event cannot unmount the
          // dialog before the confirmation screen renders.
          setHoldingMigrationSuccess(true);
        }}
        onMigrated={() => {
          setHoldingMigrationSuccess(true);
        }}
      />
    </Suspense>
  );
}
