import { useEffect, useRef } from "react";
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
  onActiveChange?: (active: boolean) => void;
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
  onActiveChange,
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
  }

  const onActiveChangeRef = useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;

  const activeBySlotRef = useRef(new Map<string, boolean>());
  const slotActiveHandlersRef = useRef(new Map<string, (active: boolean) => void>());
  const slotErrorHandlersRef = useRef(new Map<string, () => void>());
  const hasReportedRef = useRef(false);
  const lastEmittedRef = useRef<boolean | null>(null);

  const emitAggregateActive = () => {
    if (!hasReportedRef.current) return;
    const nextActive = Array.from(activeBySlotRef.current.values()).some(Boolean);
    if (lastEmittedRef.current !== nextActive) {
      lastEmittedRef.current = nextActive;
      onActiveChangeRef.current?.(nextActive);
    }
  };

  const getSlotActiveHandler = (slotKey: string) => {
    let handler = slotActiveHandlersRef.current.get(slotKey);
    if (!handler) {
      handler = (active: boolean) => {
        hasReportedRef.current = true;
        activeBySlotRef.current.set(slotKey, active);
        emitAggregateActive();
      };
      slotActiveHandlersRef.current.set(slotKey, handler);
    }
    return handler;
  };

  const getSlotErrorHandler = (slotKey: string) => {
    let handler = slotErrorHandlersRef.current.get(slotKey);
    if (!handler) {
      handler = () => {
        if (activeBySlotRef.current.delete(slotKey)) {
          emitAggregateActive();
        }
      };
      slotErrorHandlersRef.current.set(slotKey, handler);
    }
    return handler;
  };

  const activeSlots = latchedRef.current?.slots ?? [];
  const activeSlotKeysSignature = activeSlots.map(getSlotKey).join("\0");

  useEffect(() => {
    const validKeys = new Set(activeSlots.map(getSlotKey));
    let removed = false;
    for (const key of activeBySlotRef.current.keys()) {
      if (!validKeys.has(key)) {
        activeBySlotRef.current.delete(key);
        removed = true;
      }
    }
    for (const key of slotActiveHandlersRef.current.keys()) {
      if (!validKeys.has(key)) {
        slotActiveHandlersRef.current.delete(key);
      }
    }
    for (const key of slotErrorHandlersRef.current.keys()) {
      if (!validKeys.has(key)) {
        slotErrorHandlersRef.current.delete(key);
      }
    }
    if (removed) {
      emitAggregateActive();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey, activeSlotKeysSignature]);

  useEffect(() => {
    return () => {
      activeBySlotRef.current.clear();
      slotActiveHandlersRef.current.clear();
      slotErrorHandlersRef.current.clear();
      if (lastEmittedRef.current === true) {
        lastEmittedRef.current = false;
        onActiveChangeRef.current?.(false);
      }
    };
  }, []);

  if (!latchedRef.current || activeSlots.length === 0) {
    return null;
  }

  const baseBannerProps = {
    step,
    companyId,
    isMobile,
    hasSelectedSource,
    hasSetupAgent,
    hasCreatedAgent,
    dismissed,
    onDismiss,
  };

  return (
    <>
      {activeSlots.map((slot) => {
        const slotKey = getSlotKey(slot);
        const slotProps: Omit<PluginOnboardingStepBannerProps, "context"> = {
          onboardingStepBanner: {
            ...baseBannerProps,
            onActiveChange: getSlotActiveHandler(slotKey),
          },
        };
        return (
          <PluginSlotMount
            key={slotKey}
            slot={slot}
            context={{ companyId, companyPrefix }}
            componentProps={slotProps}
            fallback={null}
            onError={getSlotErrorHandler(slotKey)}
          />
        );
      })}
    </>
  );
}
