import { useLayoutEffect } from "react";
import { scheduleMainContentFocus } from "@/lib/main-content-focus";
import { Outlet, useLocation } from "@/lib/router";
import { PaperclipLoading } from "./AnimatedPaperclipIcon";

/**
 * Shell selection (`Layout` vs `ProductionLayout`) only depends on
 * `classicStreamlinedUiEnabled || coordinatorWorkspaceEnabled`. Once
 * coordinator workspace is loaded and enabled, the streamlined shell is
 * guaranteed without waiting for `/api/instance/settings/experimental`.
 */
export function resolveShellSelectionLoaded({
  classicStreamlinedUiLoaded,
  coordinatorWorkspaceLoaded,
  coordinatorWorkspaceEnabled,
}: {
  classicStreamlinedUiLoaded: boolean;
  coordinatorWorkspaceLoaded: boolean;
  coordinatorWorkspaceEnabled: boolean;
}): boolean {
  return (
    (classicStreamlinedUiLoaded && coordinatorWorkspaceLoaded) ||
    (coordinatorWorkspaceLoaded && coordinatorWorkspaceEnabled)
  );
}

/** Keep shell selection stable while the independent access gate loads. */
export function ShellConfigurationGate({
  loaded,
  allowPendingTaskDetail = false,
  allowPendingAgentChatReveal = false,
}: {
  loaded: boolean;
  allowPendingTaskDetail?: boolean;
  allowPendingAgentChatReveal?: boolean;
}) {
  const { pathname } = useLocation();
  const segments = pathname.split("/").filter(Boolean);
  const isTaskDetail = segments.length === 3 && segments[1] === "issues"
    && !["all", "active", "backlog", "done", "recent"].includes(segments[2]!);
  const isAgentChat = segments.length === 3 && segments[1] === "chats";
  const revealOutlet = loaded || (allowPendingAgentChatReveal && isAgentChat);
  useLayoutEffect(() => {
    if (!revealOutlet) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) return;
    return scheduleMainContentFocus(document.getElementById("main-content"));
  }, [revealOutlet]);
  const prepareOutlet = revealOutlet || (allowPendingTaskDetail && (isTaskDetail || isAgentChat));
  return <>
    {!revealOutlet ? <div data-testid="shell-configuration-loading"><PaperclipLoading /></div> : null}
    {prepareOutlet ? <div hidden={!revealOutlet} inert={!revealOutlet} aria-hidden={!revealOutlet || undefined} className={revealOutlet ? "contents" : "hidden"} data-testid="shell-prepared-outlet"><Outlet /></div> : null}
  </>;
}
