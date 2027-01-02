import { useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { CircleCheck, MessageSquare, MoreVertical, Settings } from "lucide-react";
import type { Project } from "@paperclipai/shared";
import { ProjectTile } from "@/components/ProjectTile";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useSidebar } from "@/context/SidebarContext";
import { Link } from "@/lib/router";
import { projectDetailHref, projectTasksListHref } from "./project-settings-navigation";

export type ProjectHeaderView = "chat" | "tasks" | "settings";

export interface ProjectHeaderActionsMenuProps {
  canonicalProjectRef: string;
  projectName: string;
  currentView: ProjectHeaderView;
  projectChatAvailable: boolean;
}

export function ProjectHeaderActionsMenu({
  canonicalProjectRef,
  projectName,
  currentView,
  projectChatAvailable,
}: ProjectHeaderActionsMenuProps) {
  const [open, setOpen] = useState(false);
  const chatHref = projectDetailHref(canonicalProjectRef, "tasks");
  const settingsHref = projectDetailHref(canonicalProjectRef, "general");
  const tasksHref = projectTasksListHref(canonicalProjectRef);

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="project-chat-actions-menu"
          aria-label={`More actions for ${projectName}`}
          title={`More actions for ${projectName}`}
          className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:text-foreground"
        >
          <MoreVertical aria-hidden="true" className="size-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-w-72">
        {projectChatAvailable && currentView !== "chat" ? (
          <DropdownMenuItem asChild>
            <Link to={chatHref} data-testid="project-chat-link">
              <MessageSquare aria-hidden="true" className="size-4" />
              <span className="truncate">Project chat</span>
            </Link>
          </DropdownMenuItem>
        ) : null}
        {currentView !== "settings" ? (
          <DropdownMenuItem asChild>
            <Link to={settingsHref} data-testid="project-settings-link">
              <Settings aria-hidden="true" className="size-4" />
              <span className="truncate">Project settings</span>
            </Link>
          </DropdownMenuItem>
        ) : null}
        {currentView !== "tasks" ? (
          <DropdownMenuItem asChild>
            <Link to={tasksHref} data-testid="project-tasks-link">
              <CircleCheck aria-hidden="true" className="size-4" />
              <span className="truncate">View project tasks</span>
            </Link>
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface ProjectHeaderToolbarActionsProps extends ProjectHeaderActionsMenuProps {
  compact?: boolean;
  leadingAction?: ReactNode;
}

function ProjectHeaderToolbarActions({
  canonicalProjectRef,
  projectName,
  currentView,
  projectChatAvailable,
  compact = false,
  leadingAction,
}: ProjectHeaderToolbarActionsProps) {
  const chatHref = projectDetailHref(canonicalProjectRef, "tasks");
  const showBackToChat = projectChatAvailable && currentView !== "chat";

  return (
    <div className="flex shrink-0 items-center gap-1">
      {leadingAction}
      {showBackToChat ? (
        <Button
          variant="ghost"
          size="sm"
          className="h-8 gap-1.5 px-2.5 text-muted-foreground hover:text-foreground"
          asChild
        >
          <Link to={chatHref} data-testid="project-back-to-chat-link">
            <MessageSquare aria-hidden="true" className="size-3.5" />
            <span>{compact ? "Chat" : "Back to chat"}</span>
          </Link>
        </Button>
      ) : null}
      <ProjectHeaderActionsMenu
        canonicalProjectRef={canonicalProjectRef}
        projectName={projectName}
        currentView={currentView}
        projectChatAvailable={projectChatAvailable}
      />
    </div>
  );
}

export interface UseProjectPageHeaderOptions {
  enabled?: boolean;
  project: Pick<Project, "id" | "name" | "color" | "icon"> | null | undefined;
  fallbackLabel?: string;
  canonicalProjectRef: string;
  currentView: ProjectHeaderView;
  projectChatAvailable: boolean;
  documentTitle?: string;
  leadingAction?: ReactNode;
}

export function useProjectPageHeader({
  enabled = true,
  project,
  fallbackLabel = "Project",
  canonicalProjectRef,
  currentView,
  projectChatAvailable,
  documentTitle,
  leadingAction,
}: UseProjectPageHeaderOptions) {
  const { isMobile } = useSidebar();
  const { setBreadcrumbs, setBreadcrumbToolbarAction } = useBreadcrumbs();

  const projectLabel = project?.name ?? fallbackLabel;
  const projectId = project?.id ?? canonicalProjectRef;
  const projectColor = project?.color ?? null;
  const projectIcon = project?.icon ?? null;
  const resolvedDocumentTitle = documentTitle ?? projectLabel;
  const headerHref =
    currentView !== "chat" && (projectChatAvailable || currentView === "settings")
      ? projectDetailHref(canonicalProjectRef, "tasks")
      : undefined;

  useLayoutEffect(() => {
    if (!enabled) return;
    setBreadcrumbs([
      {
        label: projectLabel,
        href: headerHref,
        leading: <ProjectTile color={projectColor} icon={projectIcon} size="sm" />,
        leadingKey: `${projectId}:${projectColor ?? ""}:${projectIcon ?? ""}`,
        documentTitle: resolvedDocumentTitle,
        ...(isMobile
          ? {
              trailing: (
                <ProjectHeaderToolbarActions
                  canonicalProjectRef={canonicalProjectRef}
                  projectName={projectLabel}
                  currentView={currentView}
                  projectChatAvailable={projectChatAvailable}
                  compact
                  leadingAction={leadingAction}
                />
              ),
              trailingKey: `${canonicalProjectRef}:${projectLabel}:${currentView}:${projectChatAvailable}:${Boolean(leadingAction)}`,
            }
          : {}),
      },
    ]);
  }, [
    enabled,
    setBreadcrumbs,
    projectId,
    projectLabel,
    projectColor,
    projectIcon,
    resolvedDocumentTitle,
    headerHref,
    isMobile,
    canonicalProjectRef,
    currentView,
    projectChatAvailable,
    leadingAction,
  ]);

  const desktopToolbarActions = useMemo(
    () =>
      !enabled || isMobile ? null : (
        <ProjectHeaderToolbarActions
          canonicalProjectRef={canonicalProjectRef}
          projectName={projectLabel}
          currentView={currentView}
          projectChatAvailable={projectChatAvailable}
          leadingAction={leadingAction}
        />
      ),
    [enabled, isMobile, canonicalProjectRef, projectLabel, currentView, projectChatAvailable, leadingAction],
  );

  useEffect(() => {
    if (!enabled) return;
    setBreadcrumbToolbarAction?.(desktopToolbarActions);
    return () => setBreadcrumbToolbarAction?.(null);
  }, [enabled, desktopToolbarActions, setBreadcrumbToolbarAction]);
}
