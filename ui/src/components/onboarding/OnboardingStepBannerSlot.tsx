import { useRef, type ReactNode } from "react";
import type { PluginOnboardingStepBannerProps } from "@paperclipai/plugin-sdk/ui";
import { PluginSlotMount, usePluginSlots, type ResolvedPluginSlot } from "@/plugins/slots";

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
  fallback?: ReactNode;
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
  fallback = null,
}: OnboardingStepBannerSlotProps) {
  const { slots, isLoading, hasDiscoveryFailure, errorMessage } = usePluginSlots({
    slotTypes: ["onboardingStepBanner"],
    companyId,
  });

  const sessionKey = `${companyId ?? ""}:${step}`;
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

  if (isDiscoverySuccess) {
    if (slots.length === 0) {
      latchedRef.current = { sessionKey, mode: "legacy" };
    } else {
      latchedRef.current = { sessionKey, mode: "plugin", slots };
    }
  } else if (!latchedRef.current) {
    if (isLoading && !hasDiscoveryError) {
      return null;
    }
    latchedRef.current = { sessionKey, mode: "legacy" };
  }

  if (latchedRef.current.mode === "legacy") {
    return <>{fallback}</>;
  }

  const activeSlots = latchedRef.current.slots ?? [];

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
      {activeSlots.map((slot, index) => (
        <PluginSlotMount
          key={`${slot.pluginId}:${slot.pluginVersion}:${slot.id}`}
          slot={slot}
          context={{ companyId, companyPrefix }}
          componentProps={{ ...slotProps }}
          fallback={index === 0 ? fallback : null}
        />
      ))}
    </>
  );
}
