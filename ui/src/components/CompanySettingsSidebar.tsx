import { useQuery } from "@tanstack/react-query";
import {
  Bot,
  ArrowLeft,
  Bell,
  Cpu,
  Download,
  FlaskConical,
  KeyRound,
  Link2,
  MonitorCog,
  Puzzle,
  Shield,
  SlidersHorizontal,
  Upload,
  UserRoundPen,
  Users,
} from "lucide-react";
import type { PluginRecord } from "@paperclipai/shared";
import { sidebarBadgesApi } from "@/api/sidebarBadges";
import { pluginsApi } from "@/api/plugins";
import { ApiError } from "@/api/client";
import { NavLink } from "@/lib/router";
import { INSTANCE_SETTINGS_PATH_PREFIX } from "@/lib/instance-settings";
import { SIDEBAR_SCROLL_RESET_STATE } from "@/lib/navigation-scroll";
import { queryKeys } from "@/lib/queryKeys";
import { useCompany } from "@/context/CompanyContext";
import { useCloudInstance } from "@/hooks/useCloudInstance";
import { useHiddenSettings } from "@/hooks/useHiddenSettings";
import { usePluginSlots } from "@/plugins/slots";
import { SidebarSection } from "./SidebarSection";
import { AI_PROVIDER_PAGES, aiProviderPageHref } from "@/pages/ai-provider-pages";
import { SidebarNavItem } from "./SidebarNavItem";
import { ContextualSidebarFrame } from "./ContextualSidebarFrame";
import { primarySidebarStyles } from "./primary-sidebar-styles";

/**
 * Sandbox-provider-only plugins (e.g. E2B, exe.dev, Modal) have no per-plugin
 * settings page, so a sidebar entry would lead nowhere useful. Filter them out
 * here. Plugins that mix a sandbox provider with other contributions still
 * appear.
 */
function isSandboxProviderOnly(plugin: PluginRecord): boolean {
  const drivers = plugin.manifestJson.environmentDrivers ?? [];
  if (drivers.length === 0) return false;
  return drivers.every((d) => d.kind === "sandbox_provider");
}

export function CompanySettingsSidebar() {
  const { selectedCompanyId } = useCompany();
  const { hidden: hiddenSettings } = useHiddenSettings();
  const showPage = (pageKey: string) => !hiddenSettings.has(pageKey);
  const showPlugins = showPage("instance.plugins");
  // Import is floored server-side on cloud-managed instances (403 cloud_managed), so the
  // nav entry is hidden rather than dead-ending. Export stays available.
  const isCloud = Boolean(useCloudInstance());
  const { slots: companySettingsPluginSlots } = usePluginSlots({
    slotTypes: ["companySettingsPage"],
    companyId: selectedCompanyId,
    enabled: !!selectedCompanyId,
  });
  const { data: badges } = useQuery({
    queryKey: selectedCompanyId
      ? queryKeys.sidebarBadges(selectedCompanyId)
      : ["sidebar-badges", "__disabled__"] as const,
    queryFn: async () => {
      try {
        return await sidebarBadgesApi.get(selectedCompanyId!);
      } catch (error) {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          return null;
        }
        throw error;
      }
    },
    enabled: !!selectedCompanyId,
    refetchInterval: 15_000,
  });
  const { data: plugins } = useQuery({
    queryKey: queryKeys.plugins.all,
    queryFn: () => pluginsApi.list(),
    // The listing only feeds the per-plugin subtree below; skip it when the
    // operator hides the Plugins surface.
    enabled: showPlugins,
  });
  const sidebarPlugins = (plugins ?? []).filter((plugin) => !isSandboxProviderOnly(plugin));

  return (
    <ContextualSidebarFrame
      surface="settings"
      title="Settings"
      showHeader={false}
      className={primarySidebarStyles.surface}
    >
      <div
        data-slot="settings-sidebar-header"
        className="flex h-(--sz-60px) shrink-0 items-center px-3"
      >
        <div data-slot="settings-back-group" className={`${primarySidebarStyles.group} w-full`}>
          <SidebarNavItem to="/dashboard" label="Back to app" icon={ArrowLeft} />
        </div>
      </div>
      <nav
        aria-label="Settings"
        data-slot="contextual-sidebar-nav"
        className={primarySidebarStyles.nav}
      >
        <div data-slot="settings-sidebar-sections" className="flex flex-col gap-3">
          <SidebarSection label="Organization">
            <SidebarNavItem to="/company/settings" label="General" icon={SlidersHorizontal} end />
            {showPage("company.members") && (
              <SidebarNavItem
                to="/company/settings/members"
                label="Members"
                icon={Users}
                badge={badges?.joinRequests ?? 0}
                end
              />
            )}
            {companySettingsPluginSlots
              .filter((slot) => slot.routePath)
              .map((slot) => (
                <SidebarNavItem
                  key={`${slot.pluginKey}:${slot.id}`}
                  to={`/company/settings/${slot.routePath}`}
                  label={slot.displayName}
                  icon={Puzzle}
                  end
                />
              ))}
            {showPage("company.secrets") && (
              <SidebarNavItem to="/company/settings/secrets" label="Secrets" icon={KeyRound} end />
            )}
            <SidebarNavItem to="/company/settings/connections" label="Connections" icon={Link2} end />
          </SidebarSection>
          <SidebarSection label="Agents">
            <SidebarNavItem to="/company/settings/ai-accounts" label="AI accounts" icon={Bot} end />
            {AI_PROVIDER_PAGES.map((page) => (
              <SidebarNavItem key={page.slug} to={aiProviderPageHref(page.slug)} label={page.title} icon={Cpu} end />
            ))}
          </SidebarSection>
          <SidebarSection label="Personal">
            {showPage("instance.profile") && (
              <SidebarNavItem
                to={`${INSTANCE_SETTINGS_PATH_PREFIX}/profile`}
                label="Profile"
                icon={UserRoundPen}
                end
              />
            )}
            <SidebarNavItem to="/company/settings/notifications" label="Notifications" icon={Bell} end />
          </SidebarSection>
          <SidebarSection label="Instance">
            {showPage("instance.environments") && (
              <SidebarNavItem
                to={`${INSTANCE_SETTINGS_PATH_PREFIX}/environments`}
                label="Environments"
                icon={MonitorCog}
                end
              />
            )}
            {showPage("instance.access") && (
              <SidebarNavItem
                to={`${INSTANCE_SETTINGS_PATH_PREFIX}/access`}
                label="Access"
                icon={Shield}
                end
              />
            )}
            {showPage("instance.experimental") && (
              <SidebarNavItem
                to={`${INSTANCE_SETTINGS_PATH_PREFIX}/experimental`}
                label="Experimental"
                icon={FlaskConical}
              />
            )}
            {showPlugins && (
              <SidebarNavItem
                to={`${INSTANCE_SETTINGS_PATH_PREFIX}/plugins`}
                label="System plugins"
                icon={Puzzle}
              />
            )}
            {showPlugins && sidebarPlugins.length > 0 ? (
              <div className="ml-4 mt-1 flex flex-col gap-0.5 border-l border-border/70 pl-3">
                {sidebarPlugins.map((plugin) => (
                  <NavLink
                    key={plugin.id}
                    to={`${INSTANCE_SETTINGS_PATH_PREFIX}/plugins/${plugin.id}`}
                    state={SIDEBAR_SCROLL_RESET_STATE}
                    className={({ isActive }) =>
                      [
                        "rounded-md px-2 py-1.5 text-xs transition-colors",
                        isActive
                          ? "bg-accent text-foreground"
                          : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                      ].join(" ")
                    }
                  >
                    {plugin.manifestJson.displayName ?? plugin.packageName}
                  </NavLink>
                ))}
              </div>
            ) : null}
            {showPage("instance.adapters") && (
              <SidebarNavItem
                to={`${INSTANCE_SETTINGS_PATH_PREFIX}/adapters`}
                label="Adapters"
                icon={Cpu}
              />
            )}
          </SidebarSection>
          {(showPage("company.export") || (!isCloud && showPage("company.import"))) && (
            <SidebarSection label="Data">
              {showPage("company.export") && (
                <SidebarNavItem to="/company/export" label="Export" icon={Download} />
              )}
              {!isCloud && showPage("company.import") && (
                <SidebarNavItem to="/company/import" label="Import" icon={Upload} end />
              )}
            </SidebarSection>
          )}
        </div>
      </nav>
    </ContextualSidebarFrame>
  );
}
