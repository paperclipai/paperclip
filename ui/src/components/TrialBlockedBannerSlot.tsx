import { useRef } from "react";
import type { PluginTrialBlockedBannerProps } from "@paperclipai/plugin-sdk/ui";
import type {
  CloudTrialGateReason,
  CloudTrialHeldIssueSummaryCompat,
} from "@/lib/cloud-trial-gate";
import { PluginSlotMount, usePluginSlots, type ResolvedPluginSlot } from "@/plugins/slots";

function getSlotKey(slot: ResolvedPluginSlot): string {
  return `${slot.pluginId}:${slot.pluginVersion}:${slot.id}`;
}

export interface TrialBlockedBannerSlotProps {
  companyId: string;
  companyPrefix?: string | null;
  gateReason: CloudTrialGateReason | null;
  heldIssues?: CloudTrialHeldIssueSummaryCompat[];
  canMigrate?: boolean;
  onConnect: () => void;
  className?: string;
}

/**
 * Generic `trialBlockedBanner` plugin UI slot mount.
 *
 * Mounts registered plugin slots behind `PluginSlotMount`'s ErrorBoundary with
 * `fallback={null}`, rendering nothing when no plugin registers the slot,
 * discovery fails, or a slot throws.
 */
export function TrialBlockedBannerSlot({
  companyId,
  companyPrefix = null,
  gateReason,
  canMigrate = true,
  onConnect,
  className,
}: TrialBlockedBannerSlotProps) {
  const { slots, isLoading, hasDiscoveryFailure, errorMessage } = usePluginSlots({
    slotTypes: ["trialBlockedBanner"],
    companyId,
  });

  const sessionKey = companyId;
  const latchedRef = useRef<{
    sessionKey: string;
    slots: ResolvedPluginSlot[];
  } | null>(null);
  if (latchedRef.current && latchedRef.current.sessionKey !== sessionKey) {
    latchedRef.current = null;
  }

  const hasDiscoveryError = Boolean(errorMessage || hasDiscoveryFailure);
  const isDiscoverySuccess = !isLoading && !hasDiscoveryError;

  if (isDiscoverySuccess) {
    latchedRef.current = { sessionKey, slots };
  } else if (!latchedRef.current) {
    return null;
  }

  const activeSlots = latchedRef.current.slots;
  if (activeSlots.length === 0) {
    return null;
  }

  const trialBlockedBanner: PluginTrialBlockedBannerProps = {
    companyId,
    reason: gateReason ?? "exhausted",
    canMigrate,
    onConnectModel: onConnect,
    ...(className !== undefined ? { className } : {}),
  };

  return (
    <>
      {activeSlots.map((slot) => {
        const slotKey = getSlotKey(slot);
        return (
          <PluginSlotMount
            key={slotKey}
            slot={slot}
            context={{ companyId, companyPrefix }}
            componentProps={{ trialBlockedBanner }}
            fallback={null}
          />
        );
      })}
    </>
  );
}
