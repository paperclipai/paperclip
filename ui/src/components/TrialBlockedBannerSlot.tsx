import { useCallback, useEffect, useRef, useState } from "react";
import type { PluginTrialBlockedBannerProps } from "@paperclipai/plugin-sdk/ui";
import { CloudTrialBlockedBanner } from "@/components/CloudTrialBlockedBanner";
import type {
  CloudTrialGateReason,
  CloudTrialHeldIssueSummaryCompat,
} from "@/lib/cloud-trial-gate";
import { PluginSlotMount, usePluginSlots, type ResolvedPluginSlot } from "@/plugins/slots";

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
 * Generic `trialBlockedBanner` plugin UI slot mount with legacy
 * `<CloudTrialBlockedBanner />` fallback.
 *
 * Defers the legacy banner while plugin discovery is loading so a registered
 * plugin banner does not flash behind the legacy UI, and falls back to
 * `<CloudTrialBlockedBanner />` if no plugin registers the slot, discovery
 * fails, or every registered plugin slot throws inside its ErrorBoundary.
 */
export function TrialBlockedBannerSlot({
  companyId,
  companyPrefix = null,
  gateReason,
  heldIssues = [],
  canMigrate = true,
  onConnect,
  className,
}: TrialBlockedBannerSlotProps) {
  const { slots, isLoading, hasDiscoveryFailure, errorMessage } = usePluginSlots({
    slotTypes: ["trialBlockedBanner"],
    companyId,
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

  const sessionKey = companyId;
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

  const legacyFallback = (
    <CloudTrialBlockedBanner
      gateReason={gateReason}
      heldIssues={heldIssues}
      canMigrate={canMigrate}
      onConnect={onConnect}
      className={className}
    />
  );

  if (latchedRef.current.mode === "legacy") {
    return legacyFallback;
  }

  const activeSlots = latchedRef.current.slots ?? [];
  const activeSlotKeys = activeSlots.map(getSlotKey);
  const scopeKey = `${sessionKey}\0${activeSlotKeys.join("\0")}`;
  const failedKeys = failedState.scopeKey === scopeKey ? failedState.keys : EMPTY_FAILED_SLOT_KEYS;
  const allSlotsFailed = activeSlotKeys.length > 0 && activeSlotKeys.every((key) => failedKeys.has(key));

  const trialBlockedBanner: PluginTrialBlockedBannerProps = {
    companyId,
    reason: gateReason ?? "exhausted",
    canMigrate,
    onConnectModel: onConnect,
    ...(className !== undefined ? { className } : {}),
  };

  return (
    <>
      {activeSlots.map((slot, index) => {
        const slotKey = activeSlotKeys[index]!;
        return (
          <PluginSlotMount
            key={slotKey}
            slot={slot}
            context={{ companyId, companyPrefix }}
            componentProps={{ trialBlockedBanner }}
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
      {allSlotsFailed ? legacyFallback : null}
    </>
  );
}
