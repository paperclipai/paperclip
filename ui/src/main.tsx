import "./csp-bootstrap";
import { VoiceCallProvider } from "./components/voice/VoiceCallProvider";
import { useAccountIdentity } from "./api/companies-query";
import * as React from "react";
import { StrictMode, useEffect, useRef } from "react";
import * as ReactDOM from "react-dom";
import { BrowserRouter, useLocation } from "@/lib/router";
import { QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { CompanyProvider, useCompany } from "./context/CompanyContext";
import { LinkPreviewProvider } from "./context/LinkPreviewContext";
import { LiveUpdatesProvider } from "./context/LiveUpdatesProvider";
import { BreadcrumbProvider } from "./context/BreadcrumbContext";
import { PanelProvider } from "./context/PanelContext";
import { SidebarProvider } from "./context/SidebarContext";
import { DialogProvider } from "./context/DialogContext";
import { TaskCancellationProvider } from "./context/TaskCancellationContext";
import { EditorAutocompleteProvider } from "./context/EditorAutocompleteContext";
import { applyLiveEventFreeQueryDefaults } from "./lib/live-reconcile";
import { applyRootShellQueryDefaults } from "./lib/root-shell-query-defaults";
import { PrimaryAgentProvider } from "./context/PrimaryAgentProvider";
import { DesktopNotificationNavigationBinder } from "./components/DesktopNotificationsSettings";
import { ToastProvider, useToastActions, type ToastInput } from "./context/ToastContext";
import { ThemeProvider } from "./context/ThemeContext";
import { DesignSandboxProvider } from "./context/DesignSandboxContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { registerPluginBridgeHost } from "./plugins/bridge-loader";
import { PluginLauncherProvider } from "./plugins/launchers";
import { startChunkLoadRecovery } from "./lib/chunk-load-recovery";
import { startPerfMeasureReaper } from "./lib/perf-measure-reaper";
import { startTranslationDomGuard } from "./lib/translation-dom-guard";
import { getOrCreatePaperclipReactRoot } from "./lib/react-root";
import { startServiceWorkerUpdates } from "./lib/service-worker-updates";
import { connectivity } from "./lib/connectivity";
import { bindConnectivity, createAppQueryClient } from "./lib/query-client";
import { reportQueryException, startBrowserPageDiagnostics } from "./lib/browser-error-reporter";
import { startPersistedQueryCache } from "./lib/persisted-query-cache";
import { startBrowserDataOwnerGuard } from "./lib/account-browser-data";
import { adoptHardLoadChatBootstrap } from "./lib/issue-chat-bootstrap";
import { preloadRouteChunkForPathname } from "./lib/route-chunk-preload";
import { hasPendingWrites, notifyPageNavigation, subscribePageNavigation, subscribePendingWrites } from "./lib/reload-safety";
import {
  captureLocalOperatorToken,
  installLocalOperatorFetch,
  installLocalOperatorWebSocket,
  startLocalOperatorReadCookieRefresh,
} from "./lib/local-operator";
import "@mdxeditor/editor/style.css";
import "./index.css";

captureLocalOperatorToken();
installLocalOperatorFetch();
installLocalOperatorWebSocket();
startLocalOperatorReadCookieRefresh();
registerPluginBridgeHost(React, ReactDOM);

// React 19.2 emits an unbounded stream of performance.measure() entries for its
// DevTools performance tracks and never clears them; on a long-lived tab they
// accumulate into millions of native objects (GBs). Reap them periodically.
startPerfMeasureReaper();

startChunkLoadRecovery();

startTranslationDomGuard();

startBrowserPageDiagnostics();

// The global mutation error toast is raised from the MutationCache, outside
// React; the bridge below hands it the ToastProvider's pushToast.
let pushMutationErrorToast: ((input: ToastInput) => void) | null = null;

function MutationErrorToastBridge() {
  const { pushToast } = useToastActions();
  useEffect(() => {
    pushMutationErrorToast = pushToast;
    return () => {
      if (pushMutationErrorToast === pushToast) pushMutationErrorToast = null;
    };
  }, [pushToast]);
  return null;
}

// Retry, pause-on-outage, and error-reporting defaults live in
// lib/query-client.ts; app-specific cache tuning stays here.
const queryClient = createAppQueryClient(
  {
    connectivity,
    reportError: (error, queryKey) => reportQueryException(error, queryKey),
    notifyMutationError: ({ title, body }) => pushMutationErrorToast?.({ title, body, tone: "error" }),
  },
  {
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        // Explicit so cross-tab-published cache entries for resources this tab
        // isn't observing get collected promptly rather than lingering. Single
        // tuning point if we need to trim the cache footprint further.
        gcTime: 5 * 60_000,
        refetchOnWindowFocus: true,
      },
    },
  },
);
// Instance and personal preference reads have no live events; see live-reconcile.ts.
applyLiveEventFreeQueryDefaults(queryClient);
// Root-shell reads stay fresh across route transitions while remaining live-reconciled.
applyRootShellQueryDefaults(queryClient);
// Outages pause queries and replayable mutations instead of failing them, and
// live queries refresh once when the server answers again.
bindConnectivity(queryClient, connectivity);
startPersistedQueryCache(queryClient, {
  buildId: typeof __PAPERCLIP_BUILD_COMMIT__ === "string" ? __PAPERCLIP_BUILD_COMMIT__ : null,
});
// Drafts, staged files and saved pages are cleared when the server reports
// another account, or none, than the one that saved them.
startBrowserDataOwnerGuard(queryClient);
// Readers that start before the task page mounts share a hard load's bootstrap.
adoptHardLoadChatBootstrap(queryClient);
// Begin resolving the hard-loaded route chunk immediately while access checks run.
preloadRouteChunkForPathname(window.location.pathname);
window.addEventListener("load", () => {
  startServiceWorkerUpdates({
    canReload: () => connectivity.getSnapshot().status === "online"
      && connectivity.getSnapshot().pendingWrites === 0 && queryClient.isMutating() === 0 && !hasPendingWrites(),
    subscribeReloadSafety: listener => {
      const cleanups = [connectivity.subscribe(listener), queryClient.getMutationCache().subscribe(listener), subscribePendingWrites(listener)];
      return () => { for (const cleanup of cleanups) cleanup(); };
    },
    subscribeNavigation: subscribePageNavigation,
  });
});

function PageNavigationSignal() {
  const { pathname } = useLocation();
  const shown = useRef(pathname);
  useEffect(() => {
    if (shown.current === pathname) return;
    shown.current = pathname;
    notifyPageNavigation();
  }, [pathname]);
  return null;
}

function CompanyAwareBreadcrumbProvider({ children }: { children: React.ReactNode }) {
  const { selectedCompany } = useCompany();
  return <BreadcrumbProvider companyName={selectedCompany?.name ?? null}>{children}</BreadcrumbProvider>;
}

function CompanyVoiceCalls({ children }: { children: React.ReactNode }) {
  const { selectedCompanyId } = useCompany();
  const { userId } = useAccountIdentity();
  return <VoiceCallProvider companyId={selectedCompanyId} userId={userId}>{children}</VoiceCallProvider>;
}

function CompanyLinkPreviews({ children }: { children: React.ReactNode }) {
  const { selectedCompanyId } = useCompany();
  const { userId, settled } = useAccountIdentity();
  return <LinkPreviewProvider companyId={settled ? selectedCompanyId : null} userId={userId}>{children}</LinkPreviewProvider>;
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("Paperclip root element is missing");

getOrCreatePaperclipReactRoot(window, rootElement).render(
  <StrictMode>
    <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <BrowserRouter>
            <PageNavigationSignal />
            <CompanyProvider>
              <EditorAutocompleteProvider>
                <ToastProvider>
                  <DesktopNotificationNavigationBinder />
                  <MutationErrorToastBridge />
                  <PrimaryAgentProvider>
                  <DialogProvider>
                  <LiveUpdatesProvider>
                    <TooltipProvider>
                      <CompanyAwareBreadcrumbProvider>
                        <SidebarProvider>
                          <PanelProvider>
                            <PluginLauncherProvider>
                              <TaskCancellationProvider>
                              <DesignSandboxProvider><CompanyVoiceCalls><CompanyLinkPreviews><App /></CompanyLinkPreviews></CompanyVoiceCalls></DesignSandboxProvider>
                              </TaskCancellationProvider>
                            </PluginLauncherProvider>
                          </PanelProvider>
                        </SidebarProvider>
                      </CompanyAwareBreadcrumbProvider>
                    </TooltipProvider>
                  </LiveUpdatesProvider>
                  </DialogProvider>
                  </PrimaryAgentProvider>
                </ToastProvider>
              </EditorAutocompleteProvider>
            </CompanyProvider>
          </BrowserRouter>
        </ThemeProvider>
      </QueryClientProvider>
    </AppErrorBoundary>
  </StrictMode>
);
