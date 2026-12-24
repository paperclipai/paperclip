import { useRef } from "react";
import type { PluginOnboardingStepBannerProps } from "@paperclipai/plugin-sdk/ui";
import { PluginSlotMount, usePluginSlots, type ResolvedPluginSlot } from "@/plugins/slots";

function getSlotKey(slot: ResolvedPluginSlot): string {
  return `${slot.pluginId}:${slot.pluginVersion}:${slot.id}`;
}

export interface OnboardingStepBannerSlotProps {
  step: number;
  companyId: string | null;
  companyPrefix: string | null;
  isMobile: boolean;
  hasSelectedSource: boolean;
  hasSetupAgent: boolean;
  hasCreatedAgent: boolean;
  dismissed: boolean;
  onDismiss: () => void;
}

export function OnboardingStepBannerSlot({
  step,
  companyId,
  companyPrefix,
  isMobile,
  hasSelectedSource,
  hasSetupAgent,
  hasCreatedAgent,
  dismissed,
  onDismiss,
}: OnboardingStepBannerSlotProps) {
  const { slots, isLoading, hasDiscoveryFailure, errorMessage } = usePluginSlots({
    slotTypes: ["onboardingStepBanner"],
    companyId,
  });

  const sessionKey = `${companyId ?? ""}:${step}`;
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

  const slotProps: Omit<PluginOnboardingStepBannerProps, "context"> = {
    onboardingStepBanner: {
      step,
      companyId,
      isMobile,
      hasSelectedSource,
      hasSetupAgent,
      hasCreatedAgent,
      dismissed,
      onDismiss,
    },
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
            componentProps={{ ...slotProps }}
            fallback={null}
          />
        );
      })}
    </>
  );
}
