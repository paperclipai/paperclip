import { uiRefresh, uiStyle } from "@/lib/ui-refresh";
import { CoordinatorPresentation } from "./coordinator/CoordinatorPresentation";
import { CoordinatorChatReferencesProvider } from "./coordinator/CoordinatorChatReferences";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { useBrowserTimeZoneSync } from "@/hooks/useBrowserTimeZoneSync";
import { useReportPresence } from "@/hooks/useReportPresence";
import { useDesignSandbox } from "@/context/DesignSandboxContext";
import { BoardDialogs } from "./BoardDialogs";
import { CloudTrialGate } from "./CloudTrialGate";
import { AiProviderConnectHostDialog } from "./ai-connections/AiProviderConnectHostDialog";
import { ChatSetupSidebarProvider } from "@/context/ChatSetupSidebarContext";
import { MinichatProvider, useOptionalMinichat } from "@/context/MinichatContext";
import { useExperimentalMinichat } from "@/lib/experimental-minichat";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { Outlet, useLocation, useNavigate, useNavigationType, useParams } from "@/lib/router";
import { Sidebar } from "./Sidebar";
import { appsRouteHasMobileNav, appsRouteHasRail, hasAppsDeveloperTabs } from "../pages/apps/apps-rail";
import { BreadcrumbBar } from "./BreadcrumbBar";
import { PropertiesPanel } from "./PropertiesPanel";
import { DeferredCommandPalette } from "./DeferredCommandPalette";
import { ToastViewport } from "./ToastViewport";
import { AnnouncementWell } from "./AnnouncementWell";
import { PluginAppShellOverlays } from "./PluginAppShellOverlays";
import { MobileBottomNav } from "./MobileBottomNav";
import { WorktreeBanner } from "./WorktreeBanner";
import { DevRestartBanner } from "./DevRestartBanner";
import { StandaloneBrowserControls } from "./StandaloneBrowserControls";
import { RouteErrorBoundary } from "./RouteErrorBoundary";
import { AgentConversationsSidebar } from "./AgentConversationsSidebar";
import { useAgentChatEnabled } from "../hooks/useAgentChatEnabled";
import { useExperimentalDecChatLayout } from "@/lib/experimental-dec-chat-layout";
import { useExperimentalProjectBasedChats } from "@/lib/experimental-project-based-chats";
import { SidebarShell } from "./SidebarShell";
import { SecondarySidebar } from "./SecondarySidebar";
import { OverlayVisibilityProvider } from "./ui/overlay-visibility";
import { ContextualSidebarFrame } from "./ContextualSidebarFrame";
import { SidebarAccountMenu } from "./SidebarAccountMenu";
import { SidebarConnectApps } from "./SidebarConnectApps";
import { useDialogActions } from "../context/DialogContext";
import { usePanel } from "../context/PanelContext";
import { useCompany } from "../context/CompanyContext";
import { useSidebar } from "../context/SidebarContext";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { useStreamlinedUiEnabled } from "../hooks/useStreamlinedUiEnabled";
import { useCompanyPageMemory } from "../hooks/useCompanyPageMemory";
import { useMobileNavVisibility } from "../hooks/useMobileNavVisibility";
import { useMobileVisualViewport } from "../hooks/useMobileVisualViewport";
import { useMobileDrawerFocusAndEscape } from "../hooks/useMobileDrawerFocusAndEscape";
import { healthApi } from "../api/health";
import { healthQueryRefetchInterval, healthQueryStaleTime } from "../lib/root-shell-query-defaults";
import { resolveArchivedCompanyBounce, shouldSyncCompanySelectionFromRoute } from "../lib/company-selection";
import { useOptionalToastActions } from "../context/ToastContext";
import {
  applyMainContentScrollTop,
  NavigationScrollMemory,
  resetNavigationScroll,
  shouldResetScrollOnNavigation,
} from "../lib/navigation-scroll";
import { queryKeys } from "../lib/queryKeys";
import { scheduleMainContentFocus } from "../lib/main-content-focus";
import { pinDocumentScrollToZero } from "../lib/pin-document-scroll";
import {
  classifyShellRoute,
  getCompanyPathSegments,
  hasProjectChatParam,
  isProjectChatShellRoute,
  rememberContextualSidebarOrigin,
  type ContextualSidebarSurface,
} from "../lib/shell-navigation";
import { cn } from "../lib/utils";
import { COMPOSER_DROP_PANE_ATTRIBUTE } from "../lib/file-drop-target";
import { NotFoundPage } from "../pages/NotFound";
import { PluginSlotMount, resolveRouteSidebarSlot, usePluginSlots } from "../plugins/slots";
import { DEVICE_STORAGE_KEYS } from "@/lib/device-storage";

const DesignSandboxSidebar = lazy(() =>
  import("./DesignSandboxSidebar").then((module) => ({ default: module.DesignSandboxSidebar })),
);
const KeyboardShortcutsCheatsheet = lazy(() =>
  import("./KeyboardShortcutsCheatsheet").then((module) => ({ default: module.KeyboardShortcutsCheatsheet })),
);
const AppDetailSidebar = lazy(() =>
  import("./AppConnectionSidebar").then((module) => ({ default: module.AppDetailSidebar })),
);
const AppDetailMobileNav = lazy(() =>
  import("./AppConnectionSidebar").then((module) => ({ default: module.AppDetailMobileNav })),
);
const CompanySettingsSidebar = lazy(() =>
  import("./CompanySettingsSidebar").then((module) => ({ default: module.CompanySettingsSidebar })),
);
const CompanySettingsNav = lazy(() =>
  import("./access/CompanySettingsNav").then((module) => ({ default: module.CompanySettingsNav })),
);
const AppsSidebar = lazy(() =>
  import("./AppsSidebar").then((module) => ({ default: module.AppsSidebar })),
);
const AppsMobileNav = lazy(() =>
  import("./AppsSidebar").then((module) => ({ default: module.AppsMobileNav })),
);
const AgentContextualSidebar = lazy(() =>
  import("./AgentContextualSidebar").then((module) => ({ default: module.AgentContextualSidebar })),
);
const AgentContextualMobileNav = lazy(() =>
  import("./AgentContextualSidebar").then((module) => ({ default: module.AgentContextualMobileNav })),
);
const ProjectSettingsSidebar = lazy(() =>
  import("./ProjectSettingsSidebar").then((module) => ({ default: module.ProjectSettingsSidebar })),
);
const ProjectSettingsMobileNav = lazy(() =>
  import("./ProjectSettingsSidebar").then((module) => ({ default: module.ProjectSettingsMobileNav })),
);
const SkillsContextualSidebar = lazy(() =>
  import("./SkillsContextualSidebar").then((module) => ({ default: module.SkillsContextualSidebar })),
);
const MinichatHost = lazy(() =>
  import("./minichat/MinichatHost").then((module) => ({ default: module.MinichatHost })),
);

function MinichatHostSlot() {
  const enabled = useExperimentalMinichat();
  const minichat = useOptionalMinichat();
  if (!enabled || !minichat?.open) return null;
  return (
    <Suspense fallback={null}>
      <MinichatHost />
    </Suspense>
  );
}

function getCompanyRouteSegment(pathname: string, companyPrefix: string | undefined): string | null {
  return getCompanyPathSegments(pathname, companyPrefix)[0]?.toLowerCase() ?? null;
}

function PrimarySidebarSlot({
  showContextual,
  secondarySidebar,
  visibleClassName,
  children,
}: {
  showContextual: boolean;
  secondarySidebar: ReactNode;
  visibleClassName: string;
  children: ReactNode;
}) {
  return (
    <>
      {showContextual ? (
        <SecondarySidebar>{secondarySidebar}</SecondarySidebar>
      ) : null}
      <div
        className={showContextual ? "hidden" : visibleClassName}
        inert={showContextual}
        aria-hidden={showContextual || undefined}
      >
        <OverlayVisibilityProvider visible={!showContextual}>
          {children}
        </OverlayVisibilityProvider>
      </div>
    </>
  );
}

const RESERVED_APP_SUBPATHS = new Set([
  "plugin",
  "category",
  "browse",
  "connections",
  "assistant-connection",
  "connect",
  "chat",
  "vercel-connect",
  "review",
  "attention",
  "gateways",
  "advanced",
  "app",
]);

export function Layout({ sidebarSections }: { sidebarSections?: ReactNode }) {
  const designSandbox = useDesignSandbox();
  const {
    sidebarOpen,
    setSidebarOpen,
    toggleSidebar,
    isMobile,
  } = useSidebar();
  const { openNewIssue, openOnboarding } = useDialogActions();
  const {
    panelContent,
    panelVisible,
    panelShowsArtifact,
    togglePanelVisible,
    setPanelVisible,
    resetCoordinatorPanel,
  } = usePanel();
  // Optional: Layout also renders in harnesses without a ToastProvider.
  const pushToast = useOptionalToastActions()?.pushToast ?? null;
  const {
    companies,
    loading: companiesLoading,
    selectedCompany,
    selectedCompanyId,
    selectionSource,
    setSelectedCompanyId,
  } = useCompany();
  const {
    companyPrefix,
    pluginRoutePath: matchedPluginRoutePath,
    agentId,
    projectId,
  } = useParams<{
    companyPrefix: string;
    pluginRoutePath?: string;
    agentId?: string;
    projectId?: string;
  }>();
  const navigate = useNavigate();
  const location = useLocation();
  const navigationType = useNavigationType();
  const { enabled: classicStreamlinedUiEnabled } = useStreamlinedUiEnabled();
  const { enabled: coordinatorWorkspaceEnabled, userId: workspacePreferenceUserId } = useCoordinatorWorkspaceEnabled();
  useBrowserTimeZoneSync(selectedCompanyId, workspacePreferenceUserId);
  useReportPresence(selectedCompanyId, workspacePreferenceUserId);
  const streamlinedUiEnabled = classicStreamlinedUiEnabled || coordinatorWorkspaceEnabled;
  const shellRoute = classifyShellRoute(location.pathname, companyPrefix, location.search);
  const isCompanySettingsRoute = shellRoute.builtInContextualSurface === "settings";
  const companyPathSegments = shellRoute.companySegments;
  const isTaskDetailRoute = shellRoute.isTaskDetail;
  const projectSettingsRef =
    shellRoute.builtInContextualSurface === "project-settings"
      ? (projectId ?? companyPathSegments[1] ?? null)
      : null;
  const { enabled: agentChatEnabled } = useAgentChatEnabled();
  const experimentalDecChatLayout = useExperimentalDecChatLayout();
  const experimentalProjectBasedChats = useExperimentalProjectBasedChats();
  const isAgentChatRoute = agentChatEnabled && companyPathSegments[0]?.toLowerCase() === "chats";
  const isProjectChatRoute =
    (experimentalProjectBasedChats || hasProjectChatParam(location.search)) &&
    agentChatEnabled &&
    isProjectChatShellRoute(companyPathSegments, location.search);
  useLayoutEffect(() => {
    if (!coordinatorWorkspaceEnabled) return;
    if (resetCoordinatorPanel) resetCoordinatorPanel();
    else if (!isAgentChatRoute && !isProjectChatRoute) setPanelVisible(false);
  }, [coordinatorWorkspaceEnabled, isAgentChatRoute, isProjectChatRoute, location.pathname, resetCoordinatorPanel, setPanelVisible]);
  const desktopAgentChat = !isMobile && isAgentChatRoute;
  const useDecChatTopNav = desktopAgentChat && experimentalDecChatLayout;
  const showDesktopAgentChatSidebar = desktopAgentChat && !experimentalDecChatLayout;
  const measureChatSpace = showDesktopAgentChatSidebar && panelVisible && panelContent != null && panelShowsArtifact;
  const chatAreaRef = useRef<HTMLDivElement>(null);
  const [chatListTooWide, setChatListTooWide] = useState(false);
  const chatListCollapsed = measureChatSpace && chatListTooWide;

  useLayoutEffect(() => {
    const area = chatAreaRef.current;
    if (!measureChatSpace || !area) return;
    const tokens = getComputedStyle(document.documentElement);
    const listWidth = Number.parseFloat(tokens.getPropertyValue("--sz-280px"));
    const conversationMinWidth = Number.parseFloat(tokens.getPropertyValue("--sz-420px"));
    const measure = () => setChatListTooWide(area.clientWidth < listWidth + conversationMinWidth);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(area);
    return () => observer?.disconnect();
  }, [measureChatSpace]);

  // Desktop task detail, agent chat, and project chat keep their header inside
  // the left column so the right-pane tab strip aligns at the very top of the viewport.
  const useStreamlinedTaskDetailShell = streamlinedUiEnabled && (isTaskDetailRoute || isAgentChatRoute || isProjectChatRoute);
  const useInsetTaskDetailHeader = !isMobile && useStreamlinedTaskDetailShell;
  const isToolsRoute = companyPathSegments[0]?.toLowerCase() === "tools";
  const isAppsRoute = companyPathSegments[0]?.toLowerCase() === "apps";
  const showAppsDeveloperTabs = hasAppsDeveloperTabs();
  const appDetailApplicationId =
    isAppsRoute && companyPathSegments[1]?.toLowerCase() === "app" && companyPathSegments[2]
      ? companyPathSegments[2]
      : null;
  const onboardingTriggered = useRef(false);
  const previousPathname = useRef<string | null>(null);
  const mainContentRef = useRef<HTMLElement | null>(null);
  const scrollMemory = useRef(new NavigationScrollMemory());
  const activeScrollKey = useRef<string>(location.key);
  const mobileNavVisible = useMobileNavVisibility(isMobile, location.pathname);
  const mobileViewportRef = useMobileVisualViewport(true);
  const mobileDrawerRef = useRef<HTMLDivElement | null>(null);
  useMobileDrawerFocusAndEscape({
    isMobile,
    sidebarOpen,
    setSidebarOpen,
    drawerRef: mobileDrawerRef,
    shellRef: mobileViewportRef,
    pathname: location.pathname,
  });
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const matchedCompany = useMemo(() => {
    if (!companyPrefix) return null;
    const requestedPrefix = companyPrefix.toUpperCase();
    return companies.find((company) => company.issuePrefix.toUpperCase() === requestedPrefix) ?? null;
  }, [companies, companyPrefix]);
  const hasUnknownCompanyPrefix =
    Boolean(companyPrefix) && !companiesLoading && companies.length > 0 && !matchedCompany;
  const pluginRoutePath = useMemo(
    () => matchedPluginRoutePath?.toLowerCase() ?? getCompanyRouteSegment(location.pathname, companyPrefix),
    [companyPrefix, location.pathname, matchedPluginRoutePath],
  );
  const routeSidebarCompanyId = matchedCompany?.id ?? null;
  const routeSidebarCompanyPrefix = matchedCompany?.issuePrefix ?? null;
  const { slots: routeSidebarSlots } = usePluginSlots({
    slotTypes: ["page", "routeSidebar"],
    companyId: routeSidebarCompanyId,
    enabled: Boolean(routeSidebarCompanyId && pluginRoutePath),
  });
  const routeSidebarSlot = useMemo(
    () => resolveRouteSidebarSlot(routeSidebarSlots, pluginRoutePath),
    [pluginRoutePath, routeSidebarSlots],
  );
  const sidebarContext = useMemo(
    () => ({
      companyId: routeSidebarCompanyId,
      companyPrefix: routeSidebarCompanyPrefix,
    }),
    [routeSidebarCompanyId, routeSidebarCompanyPrefix],
  );
  // Most contextual routes replace the global navigation inside the same
  // sidebar shell. Apps, Agent details, and Routine details are the
  // exceptions in Streamlined UI: their local navigation is a second rail
  // beside the persistent company nav.
  const sharedSecondarySidebar = isCompanySettingsRoute ? (
    <Suspense fallback={null}>
      <CompanySettingsSidebar />
    </Suspense>
  ) : !streamlinedUiEnabled && shellRoute.builtInContextualSurface === "skills" ? (
    <Suspense fallback={null}>
      <SkillsContextualSidebar />
    </Suspense>
  ) : appDetailApplicationId ? (
    <Suspense fallback={null}>
      <AppDetailSidebar kind="application" applicationId={appDetailApplicationId} />
    </Suspense>
  ) : appsRouteHasRail(companyPathSegments, showAppsDeveloperTabs) ? (
    <Suspense fallback={null}>
      <AppsSidebar />
    </Suspense>
  ) : routeSidebarSlot ? (
    streamlinedUiEnabled ? (
      <ContextualSidebarFrame
        surface={`plugin:${routeSidebarSlot.id}`}
        title={routeSidebarSlot.displayName}
      >
        <PluginSlotMount
          slot={routeSidebarSlot}
          context={sidebarContext}
          className="min-h-0 flex-1"
          missingBehavior="placeholder"
        />
      </ContextualSidebarFrame>
    ) : (
      <PluginSlotMount
        slot={routeSidebarSlot}
        context={sidebarContext}
        className="h-full w-full"
        missingBehavior="placeholder"
      />
    )
  ) : null;
  const secondarySidebar = isAgentChatRoute && !useDecChatTopNav ? <AgentConversationsSidebar /> : shellRoute.builtInContextualSurface === "agent" && agentId ? (
    <Suspense fallback={null}>
      <AgentContextualSidebar agentRef={agentId} />
    </Suspense>
  ) : projectSettingsRef ? (
    <Suspense fallback={null}>
      <ProjectSettingsSidebar projectRef={projectSettingsRef} />
    </Suspense>
  ) : sharedSecondarySidebar;
  const hasSecondarySidebar = secondarySidebar != null;
  const mobileContextualNav = !isMobile ? null : isCompanySettingsRoute ? (
    <div className="border-b border-border px-4 pb-3">
      <Suspense fallback={<div aria-hidden="true" data-testid="mobile-contextual-nav-skeleton" className="h-9" />}>
        <CompanySettingsNav />
      </Suspense>
    </div>
  ) : isAgentChatRoute ? (
    <AgentConversationsSidebar mobileSwitcher />
  ) : shellRoute.builtInContextualSurface === "agent" && agentId ? (
    <Suspense fallback={<div aria-hidden="true" data-testid="mobile-contextual-nav-skeleton" className="h-11 border-b border-border bg-background" />}>
      <AgentContextualMobileNav agentRef={agentId} />
    </Suspense>
  ) : projectSettingsRef ? (
    <Suspense fallback={<div aria-hidden="true" data-testid="mobile-contextual-nav-skeleton" className="h-11 border-b border-border bg-background" />}>
      <ProjectSettingsMobileNav projectRef={projectSettingsRef} />
    </Suspense>
  ) : appDetailApplicationId ? (
    <Suspense fallback={<div aria-hidden="true" data-testid="mobile-contextual-nav-skeleton" className="h-11 border-b border-border bg-background" />}>
      <AppDetailMobileNav kind="application" applicationId={appDetailApplicationId} />
    </Suspense>
  ) : appsRouteHasRail(companyPathSegments, showAppsDeveloperTabs)
    && appsRouteHasMobileNav(location.pathname, showAppsDeveloperTabs) ? (
    <Suspense fallback={<div aria-hidden="true" data-testid="mobile-contextual-nav-skeleton" className="h-11 border-b border-border bg-background" />}>
      <AppsMobileNav />
    </Suspense>
  ) : null;
  const mobileDrawerContextualLabel = isAgentChatRoute
    ? "Chats"
    : shellRoute.builtInContextualSurface === "agent"
      ? "Agent"
      : projectSettingsRef
        ? "Project"
        : isCompanySettingsRoute
          ? "Settings"
          : appDetailApplicationId || isAppsRoute || isToolsRoute
            ? "Apps"
            : shellRoute.builtInContextualSurface === "skills"
              ? "Skills"
              : routeSidebarSlot?.displayName ?? "Section";
  const defaultMobileDrawerPane: "workspace" | "contextual" =
    hasSecondarySidebar && mobileContextualNav == null ? "contextual" : "workspace";
  const [mobileDrawerPane, setMobileDrawerPane] = useState<"workspace" | "contextual">(defaultMobileDrawerPane);
  const showMobileContextualSidebar = hasSecondarySidebar && mobileDrawerPane === "contextual";
  const keepsPrimarySidebar = streamlinedUiEnabled && hasSecondarySidebar && (
    isAgentChatRoute
    || shellRoute.builtInContextualSurface === "agent"
    || shellRoute.builtInContextualSurface === "project-settings"
    || isAppsRoute
    || isToolsRoute
  );
  const replacesPrimarySidebar = streamlinedUiEnabled && hasSecondarySidebar && !keepsPrimarySidebar;
  const showsAdjacentSecondarySidebar = hasSecondarySidebar && (!streamlinedUiEnabled || keepsPrimarySidebar);
  const contextualSurface: ContextualSidebarSurface | null = !streamlinedUiEnabled || !hasSecondarySidebar
    ? null
    : routeSidebarSlot && !shellRoute.builtInContextualSurface
      ? `plugin:${routeSidebarSlot.id}`
      : shellRoute.builtInContextualSurface;
  useEffect(() => {
    setMobileDrawerPane(defaultMobileDrawerPane);
  }, [contextualSurface, defaultMobileDrawerPane]);
  useEffect(() => {
    if (!sidebarOpen) {
      setMobileDrawerPane(defaultMobileDrawerPane);
    }
  }, [sidebarOpen, defaultMobileDrawerPane]);
  const previousShellRoute = useRef<{
    pathname: string;
    surface: ContextualSidebarSurface | null;
  } | null>(null);
  const { data: health } = useQuery({
    queryKey: queryKeys.health,
    queryFn: () => healthApi.get(),
    staleTime: healthQueryStaleTime,
    refetchInterval: healthQueryRefetchInterval,
    refetchIntervalInBackground: false,
  });

  useEffect(() => {
    const previous = previousShellRoute.current;
    if (
      contextualSurface
      && companyPrefix
      && previous
      && previous.surface !== contextualSurface
      && previous.pathname !== location.pathname
    ) {
      rememberContextualSidebarOrigin({
        surface: contextualSurface,
        companyPrefix,
        previousPathname: previous.pathname,
      });
    }
    previousShellRoute.current = { pathname: location.pathname, surface: contextualSurface };
  }, [companyPrefix, contextualSurface, location.pathname]);

  const companyCreationLocalDisabled =
    (health?.features?.companyCreation?.mode ?? "local") !== "local";
  useEffect(() => {
    if (companiesLoading || onboardingTriggered.current) return;
    if (health?.deploymentMode === "authenticated") return;
    // Hosts that own company creation forbid POST /companies here — auto-opening
    // the local wizard could only dead-end.
    if (companyCreationLocalDisabled) return;
    if (companies.length === 0) {
      onboardingTriggered.current = true;
      openOnboarding();
    }
  }, [companies, companiesLoading, openOnboarding, companyCreationLocalDisabled, health?.deploymentMode]);

  useEffect(() => {
    if (!companyPrefix || companiesLoading || companies.length === 0) return;

    if (!matchedCompany) {
      const fallback = (selectedCompanyId ? companies.find((company) => company.id === selectedCompanyId) : null)
        ?? companies[0]
        ?? null;
      if (fallback && selectedCompanyId !== fallback.id) {
        setSelectedCompanyId(fallback.id, { source: "route_sync" });
      }
      return;
    }

    if (companyPrefix !== matchedCompany.issuePrefix) {
      const suffix = location.pathname.replace(/^\/[^/]+/, "");
      navigate(`/${matchedCompany.issuePrefix}${suffix}${location.search}`, { replace: true });
      return;
    }

    // Stale state (remembered paths, history, bookmarks, restored tabs)
    // deposits users into archived companies long after archiving; a cold
    // arrival bounces to an active company instead of dwelling there.
    // Deliberate visits (the company is already the selection) stay put.
    const bounce = resolveArchivedCompanyBounce({
      matchedCompany,
      selectedCompanyId,
      companies,
    });
    if (bounce) {
      pushToast?.({
        title: `${matchedCompany.name} is archived`,
        body: `Switched to ${bounce.name}.`,
        tone: "info",
        dedupeKey: `archived-company-bounce:${matchedCompany.id}`,
      });
      setSelectedCompanyId(bounce.id, { source: "route_sync" });
      navigate(`/${bounce.issuePrefix}/dashboard`, { replace: true });
      return;
    }

    if (
      shouldSyncCompanySelectionFromRoute({
        selectionSource,
        selectedCompanyId,
        routeCompanyId: matchedCompany.id,
      })
    ) {
      setSelectedCompanyId(matchedCompany.id, { source: "route_sync" });
    }
  }, [
    companyPrefix,
    companies,
    companiesLoading,
    matchedCompany,
    location.pathname,
    location.search,
    navigate,
    pushToast,
    selectionSource,
    selectedCompanyId,
    setSelectedCompanyId,
  ]);

  const togglePanel = togglePanelVisible;
  const openSearch = useCallback(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", {
      key: "k",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    }));
  }, []);

  useCompanyPageMemory();

  useKeyboardShortcuts({
    onNewIssue: () => openNewIssue(),
    onSearch: openSearch,
    onToggleSidebar: toggleSidebar,
    onTogglePanel: togglePanel,
    onShowShortcuts: () => setShortcutsOpen(true),
    onGoToInbox: () => navigate("/inbox"),
  });

  // Swipe gesture to close sidebar on mobile.
  // Left-edge swipe-right is intentionally not intercepted because mobile
  // browsers use it for back navigation.
  useEffect(() => {
    if (!isMobile || !sidebarOpen) return;

    const MIN_DISTANCE = 50; // minimum horizontal swipe distance
    const MAX_VERTICAL = 75; // max vertical drift before we ignore

    let startX = 0;
    let startY = 0;
    let tracking = false;

    const onTouchStart = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!t) return;
      startX = t.clientX;
      startY = t.clientY;
      tracking = true;
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (!tracking) return;
      tracking = false;
      const t = e.changedTouches[0];
      if (!t) return;
      const dx = t.clientX - startX;
      const dy = Math.abs(t.clientY - startY);

      if (dy > MAX_VERTICAL) return; // vertical scroll, ignore

      // Swipe left when open → close
      if (dx < -MIN_DISTANCE) {
        setSidebarOpen(false);
      }
    };

    const onTouchCancel = () => {
      tracking = false;
    };

    document.addEventListener("touchstart", onTouchStart, { passive: true });
    document.addEventListener("touchend", onTouchEnd, { passive: true });
    document.addEventListener("touchcancel", onTouchCancel, { passive: true });

    return () => {
      document.removeEventListener("touchstart", onTouchStart);
      document.removeEventListener("touchend", onTouchEnd);
      document.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [isMobile, sidebarOpen, setSidebarOpen]);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;

    document.body.style.overflow = isMobile ? "visible" : "clip";

    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [isMobile]);

  // `scrollIntoView` walks every ancestor scroll container. On a long thread
  // the post-submit `scrollIntoView` on the new comment reaches `<html>` and
  // animates `documentElement.scrollTop` via the browser's internal scroll
  // algorithm, which bypasses the CSS `overflow` on the root element and
  // visually shifts the entire shell (sidebar included) off-screen. Pin
  // both roots to scrollTop=0 on every scroll tick.
  useEffect(() => {
    if (isMobile) return;
    return pinDocumentScrollToZero();
  }, [isMobile]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const mainContent = mainContentRef.current;
    return scheduleMainContentFocus(mainContent);
  }, [location.pathname]);

  // Continuously record the scroll offset of the active history entry so a
  // later back/forward navigation can restore it (see NavigationScrollMemory).
  useEffect(() => {
    const main = mainContentRef.current;
    if (!main) return;
    const recordScroll = () => {
      scrollMemory.current.remember(activeScrollKey.current, main.scrollTop);
    };
    main.addEventListener("scroll", recordScroll, { passive: true });
    return () => main.removeEventListener("scroll", recordScroll);
  }, []);

  const taskPage = !isMobile && uiRefresh && streamlinedUiEnabled && companyPathSegments[0] === "issues"
    ? (isTaskDetailRoute ? "detail" : "list")
    : null;
  const previousTaskPage = useRef(taskPage);
  useLayoutEffect(() => {
    const previous = previousTaskPage.current;
    previousTaskPage.current = taskPage;
    const main = mainContentRef.current;
    if (!main || !previous || !taskPage || previous === taskPage) return;
    main.dataset.taskTransition = taskPage === "detail" ? "open" : "return";
    return () => { delete main.dataset.taskTransition; };
  }, [taskPage, location.pathname]);

  useLayoutEffect(() => {
    const main = mainContentRef.current;
    const shouldResetScroll = shouldResetScrollOnNavigation({
      previousPathname: previousPathname.current,
      pathname: location.pathname,
      navigationType,
      state: location.state,
    });

    previousPathname.current = location.pathname;

    const isHistoryPop = navigationType === "POP";
    const restoredScrollTop = isHistoryPop ? scrollMemory.current.recall(location.key) : 0;
    activeScrollKey.current = location.key;

    if (isHistoryPop) {
      applyMainContentScrollTop(main, restoredScrollTop);
      // Cached page content can finish laying out a frame after commit; re-apply
      // once it has so the restored offset isn't clamped to a shorter interim height.
      const raf = requestAnimationFrame(() => applyMainContentScrollTop(main, restoredScrollTop));
      return () => cancelAnimationFrame(raf);
    }

    if (shouldResetScroll) {
      resetNavigationScroll(main);
    }
  }, [location.key, location.pathname, location.state, navigationType]);

  return (
    <CoordinatorPresentation.Provider value={coordinatorWorkspaceEnabled}>
    <CoordinatorChatReferencesProvider enabled={coordinatorWorkspaceEnabled}>
    <ChatSetupSidebarProvider>
    <MinichatProvider>
      <div
      ref={mobileViewportRef}
      data-mobile={isMobile ? "true" : undefined}
      className={cn(
        "paperclip-app-shell bg-background text-foreground pt-(--sz-safe-top)",
        coordinatorWorkspaceEnabled && "coordinator-workspace",
        // overflow-x-clip on mobile keeps a stray wide descendant from making the
        // whole viewport scroll horizontally. clip (not hidden) leaves overflow-y
        // computed as visible, so native body scroll + the sticky breadcrumb keep
        // working.
        isMobile ? "min-h-dvh overflow-x-clip" : "flex h-dvh flex-col overflow-clip",
      )}
      >
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-(--z-200) focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:shadow-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        Skip to Main Content
      </a>
      <WorktreeBanner />
      <DevRestartBanner devServer={health?.devServer} />
      <div className={cn("app-main-row min-h-0 flex-1", isMobile ? "w-full" : "flex overflow-clip")}>
        {!isMobile ? (
          <SidebarShell
            open={sidebarOpen}
            resizable
            storageKey={designSandbox ? DEVICE_STORAGE_KEYS.designSandboxSidebarWidth : coordinatorWorkspaceEnabled ? DEVICE_STORAGE_KEYS.coordinatorSidebarWidth : undefined}
          >
            {designSandbox ? <Suspense fallback={null}><DesignSandboxSidebar /></Suspense> : <>
              <div className="flex flex-1 min-h-0 min-w-0">
                <PrimarySidebarSlot
                  showContextual={replacesPrimarySidebar}
                  secondarySidebar={secondarySidebar}
                  visibleClassName="flex flex-1 min-h-0 min-w-0"
                >
                  <Sidebar>{sidebarSections}</Sidebar>
                </PrimarySidebarSlot>
              </div>
              {sidebarOpen ? (
                <AnnouncementWell health={health} placement="sidebar" />
              ) : null}
              <SidebarConnectApps paused={!sidebarOpen} />
              <SidebarAccountMenu
                deploymentMode={health?.deploymentMode}
              />
            </>}
          </SidebarShell>
        ) : null}

        {!isMobile && !isAgentChatRoute && ((showsAdjacentSecondarySidebar && !keepsPrimarySidebar) || (designSandbox && replacesPrimarySidebar)) ? (
          <SecondarySidebar className="w-60 shrink-0">
            {secondarySidebar}
          </SecondarySidebar>
        ) : null}

        <div className={cn("app-content-column flex min-w-0 flex-col", isMobile ? "w-full" : "h-full flex-1")}>
          {useInsetTaskDetailHeader ? null : (
            <div
              className={cn(
                "app-breadcrumb",
                isMobile && "sticky top-0 z-20 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/85",
              )}
            >
              <StandaloneBrowserControls mobile={isMobile} />
              <BreadcrumbBar
                showPropertiesToggle={isAgentChatRoute || isProjectChatRoute}
                titleAddon={useDecChatTopNav ? <AgentConversationsSidebar topNavSwitcher /> : undefined}
                toolbarAction={
                  useDecChatTopNav ? (
                    <AgentConversationsSidebar topNavActions />
                  ) : chatListCollapsed ? (
                    <AgentConversationsSidebar compact />
                  ) : undefined
                }
              />
              {mobileContextualNav}
            </div>
          )}
          <div className={cn(
            "app-content-row",
            isMobile ? "block" : "flex flex-1 min-h-0",
            !isMobile && useStreamlinedTaskDetailShell && "streamlined-task-detail-surface",
          )}>
            {!isMobile && keepsPrimarySidebar && !isAgentChatRoute ? (
              <SecondarySidebar className="w-60 shrink-0 bg-background">
                {secondarySidebar}
              </SecondarySidebar>
            ) : null}
            <div
              className={cn(
                useInsetTaskDetailHeader
                  ? "flex min-w-0 flex-1 flex-col"
                  : desktopAgentChat
                    ? "flex min-w-0 flex-1"
                    : "contents",
              )}
            >
              {useInsetTaskDetailHeader ? (
                <div className="app-breadcrumb shrink-0">
                  <StandaloneBrowserControls mobile={false} />
                  <BreadcrumbBar
                    taskDetailLayout={isTaskDetailRoute && !isAgentChatRoute && !isProjectChatRoute}
                    showPropertiesToggle
                    titleAddon={useDecChatTopNav ? <AgentConversationsSidebar topNavSwitcher /> : undefined}
                    toolbarAction={
                      useDecChatTopNav ? (
                        <AgentConversationsSidebar topNavActions />
                      ) : chatListCollapsed ? (
                        <AgentConversationsSidebar compact />
                      ) : undefined
                    }
                  />
                </div>
              ) : null}
              <div
                ref={desktopAgentChat ? chatAreaRef : undefined}
                className={cn(desktopAgentChat ? "flex min-h-0 min-w-0 flex-1" : "contents")}
              >
                {showDesktopAgentChatSidebar ? (
                  <SecondarySidebar className={cn("w-(--sz-280px) shrink-0 bg-background", chatListCollapsed && "hidden")}>
                    {secondarySidebar}
                  </SecondarySidebar>
                ) : null}
                <div
                  {...(!isMobile ? { [COMPOSER_DROP_PANE_ATTRIBUTE]: "" } : {})}
                  className={cn(isMobile ? "contents" : "relative flex min-h-0 min-w-0 flex-1 flex-col")}
                >
                  <main
                id="main-content"
                ref={mainContentRef}
                data-mobile-nav={isMobile ? (mobileNavVisible ? "visible" : "hidden") : undefined}
                tabIndex={-1}
                // Publish the pinned-composer bottom offset to descendants
                // (PAP-495): while the auto-hiding mobile nav is on screen, raise
                // it to the nav height so a sticky composer clears the nav; drop
                // it back to the safe-area dock when the nav hides. Desktop leaves
                // the token at its :root default.
                style={
                  isMobile
                    ? ({
                        "--tc-composer-bottom": mobileNavVisible
                          ? "var(--tc-composer-visible-nav-offset)"
                          : "var(--tc-composer-hidden-nav-offset)",
                        "--mobile-nav-motion-duration": mobileNavVisible
                          ? "var(--motion-mobile-nav-enter)"
                          : "var(--motion-mobile-nav-exit)",
                        "--mobile-nav-motion-ease": mobileNavVisible
                          ? "var(--motion-ease-out-expo)"
                          : "var(--motion-ease-standard)",
                      } as CSSProperties)
                    : undefined
                }
                className={cn(
                  "flex-1 p-(--main-content-gutter) outline-none",
                  !isMobile && "min-h-0",
                  desktopAgentChat && "min-w-0",
                  // The task thread owns its scrollable top spacing. Leaving the
                  // page shell's top padding in place creates a stationary dark
                  // strip below the breadcrumb while messages scroll behind it.
                  !isMobile && useStreamlinedTaskDetailShell && "pt-0 md:pt-0",
                  // Reserve the scrollbar gutter on desktop so pages whose height
                  // changes (e.g. switching skill-detail tabs) don't widen/shift
                  // when the vertical scrollbar appears or disappears (PAP-10907).
                  isMobile
                    ? isTaskDetailRoute
                      ? "overflow-visible pb-(--tc-composer-visible-nav-offset)"
                      : "overflow-visible pb-(--sz-calc-14)"
                    : "overflow-auto [scrollbar-gutter:stable]",
                )}
              >
                {hasUnknownCompanyPrefix ? (
                  <NotFoundPage
                    scope="invalid_company_prefix"
                    requestedPrefix={companyPrefix ?? selectedCompany?.issuePrefix}
                  />
                ) : (
                  <RouteErrorBoundary>
                    <Outlet />
                  </RouteErrorBoundary>
                )}
                  </main>
                </div>
              </div>
            </div>
            <PropertiesPanel taskDetailLayout={!isMobile && (useStreamlinedTaskDetailShell || (coordinatorWorkspaceEnabled && companyPathSegments[0]?.toLowerCase() === "decisions"))} />
          </div>
        </div>
      </div>
      {isMobile && <MobileBottomNav visible={mobileNavVisible && !sidebarOpen} />}
      {isMobile && sidebarOpen && (
        <button
          type="button"
          data-slot="mobile-drawer-backdrop"
          className={uiStyle("fixed inset-0 z-40 bg-black/50", "fixed inset-0 z-40 bg-scrim")}
          onClick={() => setSidebarOpen(false)}
          aria-label="Close sidebar"
        />
      )}
      {isMobile ? (
        <div
          ref={mobileDrawerRef}
          data-mobile-drawer="true"
          inert={!sidebarOpen}
          className={cn(
            "fixed inset-y-0 left-0 z-50 flex flex-col overflow-hidden bg-background pt-(--sz-safe-top) transition-transform duration-100 ease-out",
            sidebarOpen ? "translate-x-0" : "-translate-x-full",
          )}
        >
          {hasSecondarySidebar ? (
            <div
              data-slot="mobile-drawer-switcher"
              className="flex w-60 shrink-0 items-center gap-1 border-b border-r border-border bg-muted p-2"
            >
              <button
                type="button"
                aria-pressed={mobileDrawerPane === "workspace"}
                onClick={() => setMobileDrawerPane("workspace")}
                className={cn(
                  "flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  mobileDrawerPane === "workspace"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:bg-background/60 hover:text-foreground",
                )}
              >
                {mobileDrawerPane === "contextual" ? (
                  <ArrowLeft className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                ) : null}
                <span className="truncate">Workspace</span>
              </button>
              <button
                type="button"
                aria-pressed={mobileDrawerPane === "contextual"}
                onClick={() => setMobileDrawerPane("contextual")}
                className={cn(
                  "flex min-w-0 flex-1 items-center justify-center rounded-md px-2 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  mobileDrawerPane === "contextual"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:bg-background/60 hover:text-foreground",
                )}
              >
                <span className="truncate">{mobileDrawerContextualLabel}</span>
              </button>
            </div>
          ) : null}
          <div className="flex flex-1 min-h-0 overflow-hidden">
            <div className="w-60 shrink-0 overflow-hidden">
              <PrimarySidebarSlot
                showContextual={showMobileContextualSidebar}
                secondarySidebar={secondarySidebar}
                visibleClassName="h-full w-full min-h-0 min-w-0"
              >
                <Sidebar>{sidebarSections}</Sidebar>
              </PrimarySidebarSlot>
            </div>
          </div>
          <SidebarConnectApps paused={!sidebarOpen} />
          <SidebarAccountMenu
            deploymentMode={health?.deploymentMode}
          />
        </div>
      ) : null}
      <DeferredCommandPalette />
      <MinichatHostSlot />
      <BoardDialogs />
      <CloudTrialGate />
      <AiProviderConnectHostDialog />
      {shortcutsOpen ? (
        <Suspense fallback={null}>
          <KeyboardShortcutsCheatsheet
            open={shortcutsOpen}
            onOpenChange={setShortcutsOpen}
            coordinatorDecisions={coordinatorWorkspaceEnabled}
          />
        </Suspense>
      ) : null}
      <ToastViewport />
      {isMobile ? <AnnouncementWell health={health} placement="floating" /> : null}
      <PluginAppShellOverlays localTrusted={health?.deploymentMode === "local_trusted"} />
      </div>
    </MinichatProvider>
    </ChatSetupSidebarProvider>
    </CoordinatorChatReferencesProvider>
    </CoordinatorPresentation.Provider>
  );
}
