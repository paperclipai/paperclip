import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Bell, BookOpen, Bot, ChartNoAxesColumn, ChevronRight, Download, FlaskConical, Globe, KeyRound, Keyboard, Landmark, Monitor, Palette, Plug, Repeat, Search, Settings, ShieldCheck, Upload, UserRound, UsersRound, type LucideIcon } from "lucide-react";
import type { PluginRecord } from "@paperclipai/shared";
import { sidebarBadgesApi } from "@/api/sidebarBadges";
import { pluginsApi } from "@/api/plugins";
import { ApiError } from "@/api/client";
import { Kbd } from "@/components/Kbd";
import { Link, NavLink, useNavigate } from "@/lib/router";
import { INSTANCE_SETTINGS_PATH_PREFIX } from "@/lib/instance-settings";
import { SIDEBAR_SCROLL_RESET_STATE } from "@/lib/navigation-scroll";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { useCompany } from "@/context/CompanyContext";
import { useSidebar } from "@/context/SidebarContext";
import { useCloudInstance } from "@/hooks/useCloudInstance";
import { useHiddenSettings } from "@/hooks/useHiddenSettings";
import { usePluginSlots } from "@/plugins/slots";
import { AI_PROVIDER_PAGES, aiProviderPageHref } from "@/pages/ai-provider-pages";

/**
 * Where Settings > Agents > "AI accounts" points (the ORG-1422 page).
 */
export const SETTINGS_AI_ACCOUNTS_HREF = "/company/settings/ai-accounts";

export interface SettingsNavItem {
  key: string;
  label: string;
  to: string;
  end?: boolean;
  badge?: number;
  /** Words that also find this page from the search box. */
  keywords?: string;
}

export interface SettingsNavGroup {
  label: string;
  items: SettingsNavItem[];
}

/**
 * Sandbox-provider-only plugins (e.g. E2B, exe.dev, Modal) have no per-plugin
 * settings page, so a sidebar entry would lead nowhere useful.
 */
function isSandboxProviderOnly(plugin: PluginRecord): boolean {
  const drivers = plugin.manifestJson.environmentDrivers ?? [];
  if (drivers.length === 0) return false;
  return drivers.every((d) => d.kind === "sandbox_provider");
}

/** Pure grouping of the Settings pages, so tests and both shells share one list. */
export function buildSettingsNavGroups({
  showPage,
  isCloud,
  joinRequests = 0,
  pluginSlots = [],
}: {
  showPage: (key: string) => boolean;
  isCloud: boolean;
  joinRequests?: number;
  pluginSlots?: ReadonlyArray<{ id: string; pluginKey: string; displayName: string; routePath?: string | null }>;
}): SettingsNavGroup[] {
  const items = (...list: Array<SettingsNavItem | false>): SettingsNavItem[] =>
    list.filter((item): item is SettingsNavItem => item !== false);
  const groups: SettingsNavGroup[] = [
    {
      label: "Personal",
      items: items(
        showPage("instance.profile") && { key: "profile", label: "Profile", to: `${INSTANCE_SETTINGS_PATH_PREFIX}/profile`, end: true, keywords: "name photo avatar account" },
        { key: "appearance", label: "Appearance", to: "/company/settings/appearance", end: true, keywords: "theme dark light mode" },
        { key: "shortcuts", label: "Shortcuts", to: "/company/settings/shortcuts", end: true, keywords: "keyboard keys hotkeys" },
        { key: "notifications", label: "Notifications", to: "/company/settings/notifications", end: true, keywords: "bell desktop alerts inbox sources" },
      ),
    },
    {
      label: "Agents",
      items: items(
        { key: "agent-defaults", label: "Agent defaults", to: "/company/settings/agent-defaults", end: true, keywords: "default model connection everyday light gpt claude new agents" },
        { key: "ai-accounts", label: "AI accounts", to: SETTINGS_AI_ACCOUNTS_HREF, end: true, keywords: "claude codex openai provider subscription sign in" },
        ...AI_PROVIDER_PAGES.map((page) => ({ key: `ai-${page.slug}`, label: page.title, to: aiProviderPageHref(page.slug), end: true, keywords: "provider account sign in" })),
        { key: "instructions", label: "Instructions", to: "/company/settings/instructions", end: true, keywords: "rules agents prompt" },
        showPage("instance.adapters") && { key: "adapters", label: "Adapters", to: `${INSTANCE_SETTINGS_PATH_PREFIX}/adapters`, keywords: "runtime harness" },
      ),
    },
    {
      label: "Company",
      items: items(
        { key: "general", label: "General", to: "/company/settings", end: true, keywords: "company organization name hiring decisions" },
        { key: "skills", label: "Skills", to: "/skills", end: true, keywords: "library installed workflows" },
        { key: "triggers", label: "Triggers", to: "/company/settings/triggers", end: true, keywords: "routines loops schedules webhooks events pause" },
        showPage("company.members") && { key: "members", label: "Members", to: "/company/settings/members", end: true, badge: joinRequests, keywords: "team people invites join" },
        ...pluginSlots
          .filter((slot) => slot.routePath)
          .map((slot) => ({
            key: `plugin:${slot.pluginKey}:${slot.id}`,
            label: slot.displayName,
            to: `/company/settings/${slot.routePath}`,
            end: true,
          })),
        showPage("instance.environments") && { key: "environments", label: "Environments", to: `${INSTANCE_SETTINGS_PATH_PREFIX}/environments`, end: true, keywords: "sandbox ssh" },
        showPage("instance.access") && { key: "access", label: "Access", to: `${INSTANCE_SETTINGS_PATH_PREFIX}/access`, end: true, keywords: "admins permissions" },
        showPage("instance.experimental") && { key: "feature-flags", label: "Feature flags", to: `${INSTANCE_SETTINGS_PATH_PREFIX}/experimental`, keywords: "experimental labs beta" },
        showPage("instance.plugins") && { key: "plugins", label: "System plugins", to: `${INSTANCE_SETTINGS_PATH_PREFIX}/plugins`, keywords: "extensions" },
      ),
    },
    {
      label: "Connections",
      items: items(
        { key: "connectors", label: "Connectors", to: "/apps", keywords: "apps plugins tools mcp channels" },
        { key: "connections", label: "Connections", to: "/company/settings/connections", end: true, keywords: "gmail slack github linear" },
        { key: "finance", label: "Finance", to: "/company/settings/finance", end: true, keywords: "bank banks accounts money simplefin mercury creditwise connected sources balances" },
        showPage("company.secrets") && { key: "secrets", label: "Secrets", to: "/company/settings/secrets", end: true, keywords: "keys tokens" },
      ),
    },
    {
      label: "Billing",
      items: [
        { key: "usage", label: "Usage", to: "/company/settings/usage", end: true, keywords: "quota limits plan tokens cost spend" },
      ],
    },
    {
      label: "Data",
      items: items(
        showPage("company.export") && { key: "export", label: "Export", to: "/company/export" },
        !isCloud && showPage("company.import") && { key: "import", label: "Import", to: "/company/import", end: true },
      ),
    },
  ];
  return groups.filter((group) => group.items.length > 0);
}

export function matchesSettingsSearch(item: Pick<SettingsNavItem, "label" | "keywords">, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return `${item.label} ${item.keywords ?? ""}`.toLowerCase().includes(q);
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

const settingsIcons: Record<string, LucideIcon> = {
  profile: UserRound, appearance: Palette, shortcuts: Keyboard, notifications: Bell,
  "agent-defaults": Bot, "ai-accounts": KeyRound, instructions: BookOpen, adapters: Monitor,
  general: Settings, triggers: Repeat, members: UsersRound, connections: Plug, finance: Landmark, secrets: KeyRound,
  environments: Globe, access: ShieldCheck, "feature-flags": FlaskConical, plugins: Plug,
  skills: BookOpen, connectors: Plug, usage: ChartNoAxesColumn, export: Download, import: Upload,
};

const itemClassName = ({ isActive }: { isActive: boolean }) =>
  cn(
    "flex h-8 shrink-0 items-center gap-2 rounded-lg px-3 text-left text-sm transition-colors",
    isActive
      ? "bg-accent text-foreground"
      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
  );

/**
 * The Settings side menu: a back row with its Esc hint, a search box that
 * "/" focuses, followed by the existing settings grouped by purpose.
 */
export function SettingsNav() {
  const navigate = useNavigate();
  const { selectedCompanyId } = useCompany();
  const { isMobile, setSidebarOpen } = useSidebar();
  const { hidden: hiddenSettings } = useHiddenSettings();
  const showPage = (pageKey: string) => !hiddenSettings.has(pageKey);
  const showPlugins = showPage("instance.plugins");
  // Import is floored server-side on cloud-managed instances (403 cloud_managed), so the
  // nav entry is hidden rather than dead-ending. Export stays available.
  const isCloud = Boolean(useCloudInstance());
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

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
    // The listing only feeds the per-plugin subtree; skip it when the
    // operator hides the Plugins surface.
    enabled: showPlugins,
  });
  const sidebarPlugins = (plugins ?? []).filter((plugin) => !isSandboxProviderOnly(plugin));

  const groups = useMemo(
    () => buildSettingsNavGroups({
      showPage: (key) => !hiddenSettings.has(key),
      isCloud,
      joinRequests: badges?.joinRequests ?? 0,
      pluginSlots: companySettingsPluginSlots,
    }),
    [badges?.joinRequests, companySettingsPluginSlots, hiddenSettings, isCloud],
  );

  const leave = () => {
    if (isMobile) setSidebarOpen(false);
    navigate("/dashboard");
  };

  // "/" jumps to the search box; Esc leaves Settings, unless a dialog or a
  // field already has it.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "/" && !isTypingTarget(event.target)) {
        event.preventDefault();
        searchRef.current?.focus();
        return;
      }
      if (event.key !== "Escape") return;
      if (event.target === searchRef.current) {
        if (query) setQuery("");
        else searchRef.current?.blur();
        return;
      }
      if (isTypingTarget(event.target)) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [data-state="open"][role="menu"]')) return;
      leave();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const pluginMatches = sidebarPlugins.filter((plugin) =>
    matchesSettingsSearch({ label: plugin.manifestJson.displayName ?? plugin.packageName, keywords: "plugin" }, query),
  );
  const visibleGroups = groups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => matchesSettingsSearch(item, query) || (item.key === "plugins" && pluginMatches.length > 0)),
    }))
    .filter((group) => group.items.length > 0);

  return (
    <div data-slot="settings-nav" className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-col gap-2 px-3 pb-1 pt-3">
        <Link
          to="/dashboard"
          aria-label="Back to app"
          onClick={() => {
            if (isMobile) setSidebarOpen(false);
          }}
          className="flex h-9 items-center gap-2 rounded-lg px-2 text-left text-sm font-medium text-foreground transition-colors hover:bg-accent/60"
        >
          <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="flex-1">Back to app</span>
          <Kbd reveal keys="esc" />
        </Link>
        <label className="flex h-9 items-center gap-2 rounded-lg border border-border bg-background px-3 focus-within:border-ring">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search settings…"
            aria-label="Search settings"
            className="h-full min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
          />
          <Kbd reveal keys="/" />
        </label>
      </div>
      <nav
        aria-label="Settings"
        data-slot="contextual-sidebar-nav"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto scrollbar-auto-hide px-3 pb-4"
      >
        <div data-slot="settings-sidebar-sections" className="flex flex-col">
          {visibleGroups.map((group) => (
            <div key={group.label} data-slot="settings-nav-group" className="flex flex-col gap-0.5 border-t border-border py-3 first:border-t-0">
              <span className="px-3 pb-1.5 text-(length:--text-micro) font-medium uppercase tracking-wide text-muted-foreground">{group.label}</span>
              {group.items.map((item) => {
                const Icon = settingsIcons[item.key] ?? (item.key.startsWith("ai-") ? KeyRound : Plug);
                return (
                  <div key={item.key} className="flex flex-col">
                    <NavLink
                      to={item.to}
                      end={item.end}
                      state={SIDEBAR_SCROLL_RESET_STATE}
                      onClick={() => {
                        if (isMobile) setSidebarOpen(false);
                      }}
                      className={itemClassName}
                    >
                      <Icon className="size-4 shrink-0" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      {item.badge ? (
                        <span className="rounded-full bg-primary px-1.5 text-(length:--text-micro) font-medium tabular-nums text-primary-foreground">
                          {item.badge}
                        </span>
                      ) : null}
                    </NavLink>
                    {item.key === "plugins" && showPlugins && pluginMatches.length > 0 ? (
                      <div className="ml-4 mt-0.5 flex flex-col gap-0.5 border-l border-border/70 pl-3">
                        {pluginMatches.map((plugin) => (
                          <NavLink
                            key={plugin.id}
                            to={`${INSTANCE_SETTINGS_PATH_PREFIX}/plugins/${plugin.id}`}
                            state={SIDEBAR_SCROLL_RESET_STATE}
                            className={({ isActive }) =>
                              cn(
                                "rounded-md px-2 py-1.5 text-xs transition-colors",
                                isActive
                                  ? "bg-accent text-foreground"
                                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                              )
                            }
                          >
                            <ChevronRight className="mr-1 inline size-3" aria-hidden="true" />
                            {plugin.manifestJson.displayName ?? plugin.packageName}
                          </NavLink>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ))}
          {visibleGroups.length === 0 ? (
            <p className="px-3 pt-5 text-sm text-muted-foreground">No settings match “{query.trim()}”.</p>
          ) : null}
        </div>
      </nav>
    </div>
  );
}
