import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  BookOpen,
  Flag,
  LogOut,
  Settings,
  type LucideIcon,
  UserPlus,
} from "lucide-react";
import { hidesCompanyPage, type DeploymentMode } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { authApi } from "@/api/auth";
import { queryKeys } from "@/lib/queryKeys";
import { useCloudInstance } from "@/hooks/useCloudInstance";
import { useCloudSidebarLinks } from "@/hooks/useCloudSidebarLinks";
import { SidebarSlackFeedback } from "./SidebarSlackFeedback";
import { useCanInviteCompanyMembers } from "@/hooks/useCompanyInviteAccess";
import { useHiddenSettings } from "@/hooks/useHiddenSettings";
import { useSignOut } from "@/hooks/useSignOut";
import { useStagingCommit } from "@/hooks/useStagingCommit";
import { userProfilePath } from "@/lib/userProfileLinks";
import { useSidebar } from "../context/SidebarContext";
import { useCompany } from "../context/CompanyContext";
import { PluginSlotMount, usePluginSlots } from "@/plugins/slots";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { FlyoutContent, FlyoutHeader, FlyoutOptions } from "@/components/ui/flyout";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { cn } from "../lib/utils";
import { ThemeToggle } from "./ThemeToggle";
import { SidebarServerInfo } from "./SidebarServerInfo";
import { TruncatedText } from "./TruncatedText";

const INVITES_PATH = "/company/settings/members?tab=invites";
const DOCS_URL = "https://docs.paperclip.ing/";
const FEEDBACK_URL = "https://paperclip.ing/feedback";

interface SidebarAccountMenuProps {
  deploymentMode?: DeploymentMode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  shadow?: CSSProperties["boxShadow"];
}

interface MenuActionProps {
  label: string;
  icon: LucideIcon;
  onClick?: () => void;
  href?: string;
  /** Opens `href` in a new tab (docs and other off-product links). */
  external?: boolean;
  /**
   * Leaves the app in the current tab with a full navigation. Cloud links
   * must use this: the cloud harness shadows those paths on tenant hosts, so
   * the in-app router can never reach them.
   */
  topLevel?: boolean;
}

function deriveInitials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ""}${parts[parts.length - 1]?.[0] ?? ""}`.toUpperCase();
  }
  return name.slice(0, 2).toUpperCase();
}

function MenuAction({
  label,
  icon: Icon,
  onClick,
  href,
  external = false,
  topLevel = false,
}: MenuActionProps) {
  const className =
    "flex h-(--profile-popover-row-height) w-full items-center gap-(--profile-popover-row-gap) rounded-lg px-2.5 text-left text-(length:--text-compact) font-medium leading-(--profile-popover-label-line-height) text-foreground transition-colors hover:bg-accent";

  const content = (
    <>
      <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
        <Icon className="size-4" />
      </span>
      <TruncatedText className="min-w-0 flex-1 truncate">{label}</TruncatedText>
    </>
  );

  if (href) {
    if (external) {
      return (
        <a href={href} target="_blank" rel="noreferrer" className={className} onClick={onClick}>
          {content}
        </a>
      );
    }

    if (topLevel) {
      return (
        <a href={href} className={className} onClick={onClick}>
          {content}
        </a>
      );
    }

    return (
      <Link to={href} className={className} onClick={onClick}>
        {content}
      </Link>
    );
  }

  return (
    <button type="button" className={className} onClick={onClick}>
      {content}
    </button>
  );
}

function LegacySlotFallback({
  onActivate,
  children,
}: {
  onActivate: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    onActivate();
  }, [onActivate]);
  return <>{children}</>;
}

export function SidebarAccountMenu({
  deploymentMode,
  open: controlledOpen,
  onOpenChange,
  shadow,
}: SidebarAccountMenuProps) {
  const cloud = useCloudInstance();
  const isCloud = Boolean(cloud);
  const { selectedCompany, selectedCompanyId } = useCompany();
  // Invites live on the Members page (or in Cloud's People settings). Hide the
  // shortcut when the hosting operator hides either surface, and until the
  // health response resolves so a hidden surface never flashes.
  const { hidden: hiddenSettings, loaded: hiddenSettingsLoaded } = useHiddenSettings();
  const footerActionSlotsResult = usePluginSlots({
    slotTypes: ["sidebarFooterAction"],
    companyId: selectedCompanyId,
  });
  const accountMenuActionSlotsResult = usePluginSlots({
    slotTypes: ["sidebarAccountMenuAction"],
    companyId: selectedCompanyId,
  });
  const footerActionSlots = footerActionSlotsResult?.slots ?? [];
  const footerActionError = footerActionSlotsResult?.errorMessage ?? null;
  const accountMenuActionSlots = accountMenuActionSlotsResult?.slots ?? [];
  const accountMenuActionError = accountMenuActionSlotsResult?.errorMessage ?? null;
  const hasPluginFooterAction = !footerActionError && footerActionSlots.length > 0;
  const hasPluginAccountMenuAction = !accountMenuActionError && accountMenuActionSlots.length > 0;
  const [footerFallbackActive, setFooterFallbackActive] = useState(false);
  const [accountMenuFallbackActive, setAccountMenuFallbackActive] = useState(false);
  const activateFooterFallback = useCallback(() => setFooterFallbackActive(true), []);
  const activateAccountMenuFallback = useCallback(() => setAccountMenuFallbackActive(true), []);
  // On Cloud the shortcut exists only for the current stack's owner/admin and
  // only once the stack metadata is known; the in-app Invites tab is never a
  // fallback there because it drives a different invitation flow.
  const { inviteUrl: cloudInviteUrl, slackFeedback } = useCloudSidebarLinks(cloud, {
    enabled:
      !hasPluginFooterAction ||
      !hasPluginAccountMenuAction ||
      footerFallbackActive ||
      accountMenuFallbackActive,
  });
  // Self-hosted invites need the `users:invite` grant. Offer the shortcut only
  // to boards with role-default access (company owner/admin/operator,
  // instance admins, local boards). The server checks the actual grants.
  const canInviteMembers = useCanInviteCompanyMembers(!isCloud);
  const legacyInviteHref = isCloud
    ? cloudInviteUrl
    : canInviteMembers ? INVITES_PATH : null;
  const canShowLegacyInvite =
    hiddenSettingsLoaded &&
    legacyInviteHref !== null &&
    !hidesCompanyPage(hiddenSettings, "company.members") &&
    !hidesCompanyPage(hiddenSettings, "company.invites");
  const showStandaloneInvite = !hasPluginAccountMenuAction && canShowLegacyInvite;
  const [internalOpen, setInternalOpen] = useState(false);
  const { isMobile, setSidebarOpen } = useSidebar();
  const open = controlledOpen ?? internalOpen;
  const stagingCommit = useStagingCommit(open);
  const setOpen = onOpenChange ?? setInternalOpen;
  const { data: session } = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
  });

  const signOutMutation = useSignOut({ onSignedOut: closeNavigationChrome });

  const displayName = session?.user.name?.trim() || "User";
  const secondaryLabel =
    session?.user.email?.trim() || (deploymentMode === "authenticated" ? "Signed in" : "Local workspace");
  const initials = deriveInitials(displayName);
  const profileHref = userProfilePath(session?.user);

  function closeNavigationChrome() {
    setOpen(false);
    if (isMobile) setSidebarOpen(false);
  }

  function handleSignOut() {
    signOutMutation.mutate();
  }

  return (
    <div data-sidebar-account="" className="bg-border/50 px-3 py-2 dark:bg-muted">
      <div className="flex items-center gap-0.5 px-2">
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className={cn(
                "flex min-w-0 items-center gap-2.5 rounded-lg text-left text-(length:--text-compact) font-medium text-foreground/80 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
                "flex-1 px-2 py-1.5",
              )}
              aria-label="Open account menu"
            >
              <Avatar size="sm">
                {session?.user.image ? <AvatarImage src={session.user.image} alt={displayName} /> : null}
                <AvatarFallback>{initials}</AvatarFallback>
              </Avatar>
              <TruncatedText className="min-w-0 flex-1 truncate">{displayName}</TruncatedText>
            </button>
          </PopoverTrigger>
          <FlyoutContent
            shadow={shadow}
            aria-label="Account"
            side="top"
            align="start"
            sideOffset={10}
            className="w-(--profile-popover-width) max-w-(--sz-calc-24) overflow-hidden rounded-xl border-border bg-popover p-0 shadow-(--shadow-profile-popover)"
          >
            {/* The profile link is a stretched overlay so the staging SHA anchor can sit beside the email without nesting anchors. */}
            <FlyoutHeader data-flyout-profile data-marquee-surface className="relative flex h-(--profile-popover-header-height) shrink-0 items-center gap-2.5 px-3.5">
              <Link
                to={profileHref}
                aria-label="View profile"
                onClick={closeNavigationChrome}
                className="absolute inset-0 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              />
              <Avatar className="pointer-events-none relative size-9">
                {session?.user.image ? <AvatarImage src={session.user.image} alt={displayName} /> : null}
                <AvatarFallback className="text-xs text-foreground">{initials}</AvatarFallback>
              </Avatar>
              <div className="pointer-events-none relative min-w-0 flex-1">
                <TruncatedText as="h2" className="truncate text-sm font-semibold leading-(--profile-popover-label-line-height) text-foreground">
                  {displayName}
                </TruncatedText>
                <TruncatedText as="p" className="truncate text-(length:--text-micro) leading-(--profile-popover-meta-line-height) text-muted-foreground">
                  {secondaryLabel}
                </TruncatedText>
                {stagingCommit ? (
                  <a
                    className="pointer-events-auto block truncate font-mono text-(length:--text-micro) leading-(--profile-popover-meta-line-height) text-muted-foreground hover:underline focus-visible:underline"
                    href={`https://github.com/paperclipai/paperclip/commit/${stagingCommit}`}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`View commit ${stagingCommit} on GitHub`}
                    title={stagingCommit}
                  >
                    SHA {stagingCommit.slice(0, 7)}
                  </a>
                ) : null}
              </div>
            </FlyoutHeader>

            <FlyoutOptions className="flex flex-col gap-0.5 border-t border-border p-2.5">
              <MenuAction
                label="Settings"
                icon={Settings}
                href="/company/settings"
                onClick={closeNavigationChrome}
              />
              {hasPluginAccountMenuAction &&
                accountMenuActionSlots.map((slot, index) => (
                  <PluginSlotMount
                    key={`${slot.pluginId}:${slot.pluginVersion}:${slot.id}`}
                    slot={slot}
                    context={{
                      companyId: selectedCompanyId,
                      companyPrefix: selectedCompany?.issuePrefix ?? null,
                    }}
                    componentProps={{
                      sidebarAccountMenuAction: {
                        variant: "compact",
                        onNavigate: closeNavigationChrome,
                      },
                    }}
                    fallback={
                      index === 0 ? (
                        <LegacySlotFallback onActivate={activateAccountMenuFallback}>
                          {canShowLegacyInvite && legacyInviteHref ? (
                            <MenuAction
                              label="Invite"
                              icon={UserPlus}
                              href={legacyInviteHref}
                              topLevel={isCloud}
                              onClick={closeNavigationChrome}
                            />
                          ) : null}
                        </LegacySlotFallback>
                      ) : null
                    }
                  />
                ))}
              {showStandaloneInvite && legacyInviteHref ? (
                <MenuAction
                  label="Invite"
                  icon={UserPlus}
                  href={legacyInviteHref}
                  topLevel={isCloud}
                  onClick={closeNavigationChrome}
                />
              ) : null}
              <MenuAction
                label="Documentation"
                icon={BookOpen}
                href={DOCS_URL}
                external
                onClick={() => setOpen(false)}
              />
              <ThemeToggle variant="compact-menu-action" onAfterToggle={() => setOpen(false)} />
              {deploymentMode === "authenticated" ? (
                <button
                  type="button"
                  className={cn(
                    "flex h-(--profile-popover-row-height) w-full items-center gap-(--profile-popover-row-gap) rounded-lg px-2.5 text-left text-(length:--text-compact) font-medium leading-(--profile-popover-label-line-height) text-foreground transition-colors hover:bg-destructive/10",
                    signOutMutation.isPending && "cursor-not-allowed opacity-60",
                  )}
                  onClick={handleSignOut}
                  disabled={signOutMutation.isPending}
                >
                  <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
                    <LogOut className="size-4" />
                  </span>
                  <TruncatedText className="min-w-0 flex-1 truncate">
                    {signOutMutation.isPending ? "Signing out..." : "Sign out"}
                  </TruncatedText>
                </button>
              ) : null}
              <SidebarServerInfo />
            </FlyoutOptions>
          </FlyoutContent>
        </Popover>
        {hasPluginFooterAction ? (
          footerActionSlots.map((slot, index) => (
            <PluginSlotMount
              key={`${slot.pluginId}:${slot.pluginVersion}:${slot.id}`}
              slot={slot}
              context={{
                companyId: selectedCompanyId,
                companyPrefix: selectedCompany?.issuePrefix ?? null,
              }}
              componentProps={{
                sidebarFooterAction: { variant: "sidebar" },
              }}
              fallback={
                index === 0 ? (
                  <LegacySlotFallback onActivate={activateFooterFallback}>
                    {slackFeedback ? (
                      <SidebarSlackFeedback feedback={slackFeedback} className="hover:bg-sidebar-accent" />
                    ) : null}
                  </LegacySlotFallback>
                ) : null
              }
            />
          ))
        ) : slackFeedback ? (
          <SidebarSlackFeedback feedback={slackFeedback} className="hover:bg-sidebar-accent" />
        ) : null}
        {!isCloud ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <a
                href={FEEDBACK_URL}
                target="_blank"
                rel="noreferrer"
                aria-label="Share feedback"
                className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground/50 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Flag className="h-4 w-4" aria-hidden="true" />
              </a>
            </TooltipTrigger>
            <TooltipContent side="top">Share feedback</TooltipContent>
          </Tooltip>
        ) : null}
      </div>
    </div>
  );
}
