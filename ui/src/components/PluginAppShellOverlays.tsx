import { useContext, useLayoutEffect, useRef } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { UNSAFE_LocationContext } from "react-router-dom";
import { useAccountIdentity } from "@/api/companies-query";
import { useCompany } from "@/context/CompanyContext";
import { useDialogState } from "@/context/DialogContext";
import { useChatInitialLoadSettled } from "@/hooks/useChatInitialLoadSettled";
import {
  installPageReadinessBridge,
  type PaperclipPageReadinessBridgeHandle,
  type PaperclipRouterNavigationType,
} from "@/lib/browser-tracing/page-readiness-bridge";
import { useLocation } from "@/lib/router";
import { isOnboardingPath } from "@/lib/onboarding-route";
import type { PluginHostContext } from "@/plugins/bridge";
import { PluginSlotMount, usePluginSlots, type PluginSlotContext } from "@/plugins/slots";

function AppShellEntries({
  context,
  scope,
}: {
  context: PluginSlotContext;
  scope: "shell" | "session";
}) {
  const { slots, errorMessage } = usePluginSlots({
    slotTypes: ["appShellOverlay"],
    companyId: context.companyId,
  });
  const matchingSlots = slots.filter((slot) =>
    scope === "session" ? slot.mountScope === "session" : slot.mountScope !== "session",
  );
  // Optional extensions must not replace the application's normal error UI.
  if (errorMessage || matchingSlots.length === 0) return null;
  if (scope === "session") {
    return (
      <div className="plugin-app-session-overlays" style={{ display: "contents" }}>
        {matchingSlots.map((slot) => (
          <PluginSlotMount
            key={`${slot.pluginId}:${slot.pluginVersion}:${slot.id}`}
            slot={slot}
            context={context}
            className="plugin-app-shell-overlay"
          />
        ))}
      </div>
    );
  }
  return (
    <aside className="plugin-app-shell-overlays" aria-label="Application extensions">
      {matchingSlots.map((slot) => (
        <PluginSlotMount
          key={`${slot.pluginId}:${slot.pluginVersion}:${slot.id}`}
          slot={slot}
          context={context}
          className="plugin-app-shell-overlay"
        />
      ))}
    </aside>
  );
}

/**
 * Persistent mount for `appShellOverlay` plugin slots.
 * - `scope="shell"` (default): mounted in each application shell; navigation
 *   preserves the plugin tree, while changing account/company, signing out, or
 *   entering onboarding disposes it.
 * - `scope="session"`: mounted once at the signed-in app root for slots that
 *   declare `mountScope: "session"`; survives route navigation, onboarding,
 *   and company switches, and disposes on account change or sign-out.
 * Plugins must cancel their requests/subscriptions on disposal.
 * Host context is display context, never proof of server authorization.
 */
export function PluginAppShellOverlays({
  localTrusted = false,
  scope = "shell",
}: {
  localTrusted?: boolean;
  scope?: "shell" | "session";
}) {
  const queryClient = useContext(QueryClientContext);
  const locationContext = useContext(UNSAFE_LocationContext);
  const { userId, settled } = useAccountIdentity();
  const { selectedCompanyId, selectedCompany, loading } = useCompany();
  const { onboardingOpen, onboardingRouteDismissed } = useDialogState();
  const location = useLocation();
  const pathname = location.pathname;
  const search = location.search ?? locationContext?.location?.search ?? "";
  const locationKey = location.key ?? locationContext?.location?.key ?? "";
  const rawNavigationType = locationContext?.navigationType;
  const navigationType: PaperclipRouterNavigationType =
    rawNavigationType === "PUSH" || rawNavigationType === "REPLACE"
      ? rawNavigationType
      : "POP";
  const bridgeHandleRef = useRef<PaperclipPageReadinessBridgeHandle | null>(null);
  const previousRouteRef = useRef<{
    pathname: string;
    search: string;
    navigationType: PaperclipRouterNavigationType;
    locationKey: string;
  } | null>(null);
  useLayoutEffect(() => {
    if (!queryClient) return;
    const handle = installPageReadinessBridge(queryClient);
    bridgeHandleRef.current = handle;
    return () => {
      bridgeHandleRef.current = null;
      handle.uninstall();
    };
  }, [queryClient]);
  useLayoutEffect(() => {
    const previous = previousRouteRef.current;
    const next = { pathname, search, navigationType, locationKey };
    previousRouteRef.current = next;
    if (!previous) return;
    if (
      previous.pathname === next.pathname &&
      previous.search === next.search &&
      previous.navigationType === next.navigationType &&
      previous.locationKey === next.locationKey
    ) {
      return;
    }
    const dedupeToken = `${locationKey}:${pathname}:${search}:${navigationType}`;
    bridgeHandleRef.current?.notifyNavigation(
      { pathname, search, navigationType },
      dedupeToken,
    );
  }, [pathname, search, navigationType, locationKey]);
  const chatChromeReady = useChatInitialLoadSettled();
  if (!chatChromeReady) return null;
  // Local-trusted instances intentionally have no login requirement. Still
  // prefer any real account and wait for identity resolution so account changes
  // cannot reuse the prior account's in-memory plugin state.
  const identity = settled ? userId ?? (localTrusted ? "local-board" : null) : null;
  if (!identity) return null;
  if (scope === "session") {
    if (pathname === "/auth" || pathname.startsWith("/auth/")) return null;
    const context: PluginSlotContext & PluginHostContext = {
      companyId: selectedCompanyId,
      companyPrefix: selectedCompany?.issuePrefix ?? null,
      projectId: null, entityId: null, entityType: null, parentEntityId: null,
      userId,
    };
    return (
      <AppShellEntries
        key={identity}
        context={context}
        scope="session"
      />
    );
  }
  const onboardingVisible = onboardingOpen || (!onboardingRouteDismissed && isOnboardingPath(pathname));
  if (loading || onboardingVisible) return null;
  const context: PluginSlotContext & PluginHostContext = {
    companyId: selectedCompanyId,
    companyPrefix: selectedCompany?.issuePrefix ?? null,
    projectId: null, entityId: null, entityType: null, parentEntityId: null,
    userId,
  };
  return (
    <AppShellEntries
      key={JSON.stringify([identity, selectedCompanyId])}
      context={context}
      scope="shell"
    />
  );
}
