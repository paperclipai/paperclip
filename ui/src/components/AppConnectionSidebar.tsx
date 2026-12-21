import { ChevronLeft } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { aiConnectionRouterPluginKey, aiConnectionRouterSlug, humanizeConnectionDisplayName } from "@paperclipai/shared";
import type { ToolApplication, ToolConnection } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { toolsApi } from "@/api/tools";
import { useCompany } from "@/context/CompanyContext";
import { useSidebar } from "@/context/SidebarContext";
import { queryKeys } from "@/lib/queryKeys";
import {
  APP_TABS,
  appApplicationTabHref,
  appTabHref,
  type AppTabKey,
} from "@/pages/apps/app-tabs";
import { AppLogo } from "@/pages/apps/AppLogo";
import {
  appApplicationSourceSlug,
  appConnectionSourceSlug,
  appDefinitionDarkLogoUrl,
  appDefinitionLogoUrl,
  appDefinitionName,
  appDefinitionSlug,
  type AppGalleryDisplayEntry,
} from "@/pages/apps/app-definition-display";
import { SidebarNavItem } from "./SidebarNavItem";
import { MobileContextualNav } from "./MobileContextualNav";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

type AppDetailSidebarProps =
  | { kind: "connection"; connectionId: string }
  | { kind: "application"; applicationId: string };

function useAppDetailNavigation(props: AppDetailSidebarProps) {
  const { selectedCompanyId } = useCompany();

  const connectionQuery = useQuery({
    queryKey: queryKeys.tools.connection(props.kind === "connection" ? props.connectionId : "__none__"),
    queryFn: () => toolsApi.getConnection(props.kind === "connection" ? props.connectionId : ""),
    enabled: props.kind === "connection" && !!props.connectionId,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const applicationsQuery = useQuery({
    queryKey: queryKeys.tools.applications(selectedCompanyId ?? "__none__"),
    queryFn: () => toolsApi.listApplications(selectedCompanyId!),
    enabled: !!selectedCompanyId,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const connectionsQuery = useQuery({
    queryKey: queryKeys.tools.connections(selectedCompanyId ?? "__none__"),
    queryFn: () => toolsApi.listConnections(selectedCompanyId!),
    enabled: props.kind === "application" && !!selectedCompanyId,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const galleryQuery = useQuery({
    queryKey: queryKeys.apps.gallery(selectedCompanyId ?? "__none__"),
    queryFn: () => toolsApi.listGallery(selectedCompanyId!),
    enabled: !!selectedCompanyId,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const connection = connectionQuery.data;
  const poolPluginKey = connection && aiConnectionRouterPluginKey(connection);
  const applicationId = props.kind === "application" ? props.applicationId : connection?.applicationId;
  const application = (applicationsQuery.data?.applications ?? []).find((app) => app.id === applicationId) ?? null;
  const appConnections = props.kind === "application"
    ? (connectionsQuery.data?.connections ?? []).filter((candidate) => candidate.applicationId === props.applicationId)
    : [];
  const previousConnection = latestArchivedConnection(appConnections);
  const appName = connection ? humanizeConnectionDisplayName(connection) : application?.name ?? "App";
  const logoEntry = galleryEntryFor(
    (galleryQuery.data?.apps ?? []) as AppGalleryDisplayEntry[],
    connection,
    application ?? undefined,
  );
  const brandKey = appApplicationSourceSlug(application)
    ?? appConnectionSourceSlug(connection)
    ?? (logoEntry ? appDefinitionSlug(logoEntry) : null);
  const reviewConnectionId = connection?.id ?? previousConnection?.id ?? null;
  const reviewCountsQuery = useQuery({
    queryKey: queryKeys.apps.connectionReviewCounts(selectedCompanyId ?? "__none__", reviewConnectionId ?? "__none__"),
    queryFn: () => toolsApi.getConnectionReviewCounts(reviewConnectionId!),
    enabled: !!selectedCompanyId && !!reviewConnectionId,
    refetchInterval: 30_000,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });
  const reviewCount =
    (reviewCountsQuery.data?.pendingActionRequestCount ?? 0) +
    ((reviewCountsQuery.data?.quarantinedCatalogEntryCount ?? 0) > 0 ? 1 : 0);

  const visibleTabs = APP_TABS
    .filter((tab) => !poolPluginKey || tab.key === "permissions")
    .map((tab) => ({
      key: tab.key,
      to: tabHref(props, tab.key),
      label: poolPluginKey ? "Settings" : tab.label,
      icon: tab.icon,
      end: true,
      badge: tab.key === "review" && reviewCount > 0 ? reviewCount : undefined,
      badgeTone: "danger" as const,
      badgeLabel: "needing review",
    }));

  return {
    appName,
    brandKey,
    logoEntry,
    applicationsPending: applicationsQuery.isPending,
    visibleTabs,
  };
}

export function AppDetailSidebar(props: AppDetailSidebarProps) {
  const { isMobile, setSidebarOpen } = useSidebar();
  const { appName, brandKey, logoEntry, applicationsPending, visibleTabs } = useAppDetailNavigation(props);

  return (
    <aside className="flex h-full min-h-0 w-full flex-col border-r border-border bg-background">
      <div className="flex shrink-0 flex-col gap-3 px-3 py-3">
        <Link
          to="/apps"
          onClick={() => {
            if (isMobile) setSidebarOpen(false);
          }}
          className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
        >
          <ChevronLeft className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">All connectors</span>
        </Link>
        <div className="flex min-w-0 items-center gap-2 px-2 py-1">
          <AppLogo
            name={appName}
            brandKey={brandKey}
            logoUrl={appDefinitionLogoUrl(logoEntry)}
            allowRemoteFallback={!applicationsPending}
            darkLogoUrl={appDefinitionDarkLogoUrl(logoEntry)}
            size={28}
          />
          <span className={cn("flex-1 truncate text-sm font-bold text-foreground", ANALYTICS_MASK_CLASS)}>{appName}</span>
        </div>
      </div>

      <nav className="scrollbar-auto-hide min-h-0 flex-1 overflow-y-auto px-3 py-2">
        <div className="flex flex-col gap-0.5">
          {visibleTabs.map((tab) => (
            <SidebarNavItem
              key={tab.key}
              to={tab.to}
              label={tab.label}
              icon={tab.icon}
              end={tab.end}
              badge={tab.badge}
              badgeTone={tab.badgeTone}
              badgeLabel={tab.badgeLabel}
            />
          ))}
        </div>
      </nav>
    </aside>
  );
}

export function AppDetailMobileNav(props: AppDetailSidebarProps) {
  const { appName, visibleTabs } = useAppDetailNavigation(props);
  if (visibleTabs.length <= 1) return null;

  return (
    <MobileContextualNav
      surface="app-detail"
      ariaLabel={`${appName} navigation`}
      groups={[{ key: "tabs", items: visibleTabs }]}
    />
  );
}

function tabHref(props: AppDetailSidebarProps, tab: AppTabKey): string {
  return props.kind === "connection"
    ? appTabHref(props.connectionId, tab)
    : appApplicationTabHref(props.applicationId, tab);
}

function galleryEntryFor(
  apps: AppGalleryDisplayEntry[],
  connection: ToolConnection | undefined,
  application: ToolApplication | undefined,
): AppGalleryDisplayEntry | null {
  const router = connection && aiConnectionRouterPluginKey(connection);
  if (router) return apps.find(app => appDefinitionSlug(app) === aiConnectionRouterSlug(router)) ?? null;
  const sourceSlug = appApplicationSourceSlug(application) ?? appConnectionSourceSlug(connection);
  if (sourceSlug) {
    const keyed = apps.find((app) => appDefinitionSlug(app) === sourceSlug);
    if (keyed) return keyed;
  }
  const name = (connection?.name ?? application?.name)?.toLowerCase();
  if (!name) return null;
  return apps.find((app) => appDefinitionName(app).toLowerCase() === name) ??
    apps.find((app) => appDefinitionSlug(app) === name) ??
    null;
}

function latestArchivedConnection(connections: ToolConnection[]): ToolConnection | null {
  const archived = connections.filter((connection) => connection.status === "archived");
  if (archived.length === 0) return null;
  return archived.reduce((latest, connection) => {
    const latestTime = new Date(latest.updatedAt ?? latest.createdAt ?? 0).getTime();
    const connectionTime = new Date(connection.updatedAt ?? connection.createdAt ?? 0).getTime();
    return connectionTime > latestTime ? connection : latest;
  });
}
