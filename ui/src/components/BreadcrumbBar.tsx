import { uiStyle } from "@/lib/ui-refresh";
import { Link } from "@/lib/router";
import { ChevronRight, Menu, PanelRightClose, PanelRightOpen } from "lucide-react";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useSidebar } from "../context/SidebarContext";
import { useCompany } from "../context/CompanyContext";
import { usePanel } from "../context/PanelContext";
import { Button } from "@/components/ui/button";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Fragment, useMemo, type ReactNode } from "react";
import { PluginSlotOutlet, usePluginSlots } from "@/plugins/slots";
import { PluginLauncherOutlet, usePluginLaunchers } from "@/plugins/launchers";
import { ANALYTICS_WORK_CONTENT_CLASS, breadcrumbWorkContentClass } from "@/lib/analytics/privacy";
import { cn } from "../lib/utils";
import { useCoordinatorPresentation } from "./coordinator/CoordinatorPresentation";

type GlobalToolbarContext = { companyId: string | null; companyPrefix: string | null };

const MAX_TASK_TITLE_CHARACTERS = 48;
function taskTitleLabel(title: string) {
  const characters = Array.from(title);
  return characters.length > MAX_TASK_TITLE_CHARACTERS
    ? `${characters.slice(0, MAX_TASK_TITLE_CHARACTERS - 1).join("")}…`
    : title;
}

/** Task identifier rendered in gray monospace beside its breadcrumb label. */
function CrumbIdentifier({ identifier }: { identifier?: string }) {
  if (!identifier) return null;
  return (
    <span data-slot="task-title-identifier" className="shrink-0 font-mono text-(length:--text-micro) text-muted-foreground">
      {identifier}
    </span>
  );
}

function GlobalToolbar({
  context,
  pageToolbar,
}: {
  context: GlobalToolbarContext;
  pageToolbar?: ReactNode;
}) {
  const { slots } = usePluginSlots({ slotTypes: ["globalToolbarButton"], companyId: context.companyId });
  const { launchers } = usePluginLaunchers({ placementZones: ["globalToolbarButton"], companyId: context.companyId, enabled: !!context.companyId });
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1 pl-2 empty:hidden">
      {pageToolbar}
      {slots.length > 0 ? (
        <PluginSlotOutlet slotTypes={["globalToolbarButton"]} context={context} className="flex items-center gap-1" />
      ) : null}
      {launchers.length > 0 ? (
        <PluginLauncherOutlet placementZones={["globalToolbarButton"]} context={context} className="flex items-center gap-1" />
      ) : null}
    </div>
  );
}

export function BreadcrumbBar({ taskDetailLayout = false, showPropertiesToggle = taskDetailLayout, titleAddon, toolbarAction }: {
  taskDetailLayout?: boolean;
  showPropertiesToggle?: boolean;
  titleAddon?: ReactNode;
  toolbarAction?: ReactNode;
}) {
  const coordinatorEnabled = useCoordinatorPresentation();
  const {
    breadcrumbs,
    breadcrumbToolbar,
    breadcrumbToolbarAction,
    breadcrumbPanelControl,
    mobileToolbar,
  } = useBreadcrumbs();
  const resolvedToolbarAction = toolbarAction ?? breadcrumbToolbarAction;
  const { toggleSidebar, isMobile } = useSidebar();
  const { panelVisible, togglePanelVisible } = usePanel();
  const { selectedCompanyId, selectedCompany } = useCompany();
  const taskPanelOpen = breadcrumbPanelControl?.open ?? panelVisible;
  const toggleTaskPanel = breadcrumbPanelControl?.onToggle ?? togglePanelVisible;
  const canToggleProperties = showPropertiesToggle || (isMobile && Boolean(breadcrumbPanelControl));
  const propertiesToggle = canToggleProperties ? (
    <Button
      variant="ghost"
      size="icon-sm"
      className="ml-1 size-9 shrink-0 text-muted-foreground md:ml-5"
      onClick={toggleTaskPanel}
      aria-label={taskPanelOpen ? "Hide properties" : "Show properties"}
      title={taskPanelOpen ? "Hide properties" : "Show properties"}
    >
      {taskPanelOpen ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
    </Button>
  ) : null;

  const globalToolbarSlotContext = useMemo(
    () => ({
      companyId: selectedCompanyId ?? null,
      companyPrefix: selectedCompany?.issuePrefix ?? null,
    }),
    [selectedCompanyId, selectedCompany?.issuePrefix],
  );

  const globalToolbarSlots = (
    <GlobalToolbar
      context={globalToolbarSlotContext}
      pageToolbar={isMobile ? null : <>{breadcrumbToolbar}{resolvedToolbarAction}</>}
    />
  );

  const menuButton = isMobile && (
    <Button
      variant="ghost"
      size="icon-sm"
      className="mr-2 shrink-0"
      onClick={toggleSidebar}
      aria-label="Open sidebar"
    >
      <Menu className="h-5 w-5" />
    </Button>
  );

  if (isMobile && mobileToolbar) {
    return (
      <div className="h-(--sz-60px) shrink-0 flex items-center border-b border-border px-2">
        {menuButton}
        <div className="flex min-w-0 flex-1 items-center">{mobileToolbar}</div>
      </div>
    );
  }

  if (breadcrumbs.length === 0) {
    return (
      <div className="h-(--sz-60px) shrink-0 flex items-center justify-end border-b border-border px-4 md:px-6">
        {globalToolbarSlots}
      </div>
    );
  }

  const currentCrumb = breadcrumbs[breadcrumbs.length - 1];
  const taskHeader = taskDetailLayout && currentCrumb.taskHeaderRef;
  const isTaskTrail = Boolean(currentCrumb.identifier);
  const mobileBaseBreadcrumbs = isMobile && isTaskTrail && breadcrumbs.length > 1 ? breadcrumbs.slice(1) : breadcrumbs;
  const visibleBreadcrumbs = isMobile && mobileBaseBreadcrumbs.length > 2
    ? mobileBaseBreadcrumbs.slice(-2)
    : mobileBaseBreadcrumbs;
  if (isMobile && isTaskTrail && visibleBreadcrumbs.length === 1) {
    return (
      <div className="h-(--sz-60px) shrink-0 flex items-center border-b border-border px-4">
        {menuButton}
        <h1 className="flex min-w-0 flex-1 items-baseline gap-1.5 text-sm">
          {currentCrumb.leading ? (
            <span className="flex shrink-0 items-center self-center">{currentCrumb.leading}</span>
          ) : null}
          <span className={cn("min-w-0 flex-1 truncate", ANALYTICS_WORK_CONTENT_CLASS)} title={currentCrumb.label} aria-label={currentCrumb.label}>{taskTitleLabel(currentCrumb.label)}</span>
          <CrumbIdentifier identifier={currentCrumb.identifier} />
        </h1>
        {globalToolbarSlots}
        {propertiesToggle}
      </div>
    );
  }

  const breadcrumbTrail = (
    <div className="min-w-0 flex-1 overflow-hidden">
      <Breadcrumb className="min-w-0 overflow-hidden">
        <BreadcrumbList className="flex-nowrap">
          {visibleBreadcrumbs.map((crumb, i) => {
            const isLast = i === visibleBreadcrumbs.length - 1;
            const isTask = isTaskTrail && (isMobile || i > 0 || visibleBreadcrumbs.length === 1);
            const workClass = breadcrumbWorkContentClass(breadcrumbs, crumb, { isTask });
            const pinnedIdentifier = (taskDetailLayout || isMobile) && isLast && Boolean(crumb.identifier);
            const label = isTask ? taskTitleLabel(crumb.label) : crumb.label;
            const accessibleLabel = [crumb.label, crumb.identifier].filter(Boolean).join(" ");
            if (taskHeader && isLast) {
              return (
                <BreadcrumbItem key={i} aria-current="page" className="min-w-0 flex-auto">
                  <div
                    ref={taskHeader}
                    className="flex min-w-0 flex-auto items-center gap-2.5 pr-2"
                  >
                    <span data-slot="task-compact-fit" className="flex h-lh min-w-0 flex-auto flex-wrap content-start items-center gap-x-2.5 overflow-hidden text-base">
                      <span data-slot="task-compact-heading" className="invisible flex min-w-0 flex-auto items-center gap-2 overflow-x-clip">
                        <ChevronRight aria-hidden className="size-3.5 shrink-0" />
                        <span className="flex shrink-0 text-foreground">{crumb.leading}</span>
                        <span
                          role="heading"
                          aria-level={2}
                          data-slot="task-compact-title"
                          title={crumb.label}
                          className={cn("truncate font-semibold tracking-title text-foreground", workClass)}
                        >
                          {crumb.label}
                        </span>
                      </span>
                      <span data-slot="task-compact-meta" className="invisible contents">
                        <span data-slot="task-title-identifier" className="whitespace-nowrap font-mono text-label">{crumb.identifier}</span>
                      </span>
                    </span>
                    <span data-slot="task-compact-meta" className="invisible contents text-label">
                      {crumb.trailing ? <span className="flex shrink-0 items-center">{crumb.trailing}</span> : null}
                    </span>
                  </div>
                </BreadcrumbItem>
              );
            }
            return (
              <Fragment key={i}>
                {i > 0 && <BreadcrumbSeparator className="shrink-0" />}
                <BreadcrumbItem
                  className={cn(
                    isLast || isTask || isMobile ? "min-w-0" : "shrink-0",
                    !isLast && isMobile && (isTask ? "shrink max-w-24" : "shrink max-w-28"),
                    isTask && !isLast && !isMobile && (crumb.control ? "shrink-0" : "min-w-12 max-w-(--breadcrumb-parent-max-width) shrink-100"),
                    (pinnedIdentifier || (isMobile && isLast)) && "flex-1",
                  )}
                >
                  {crumb.control ?? (isLast || !crumb.href ? (
                    crumb.leading || crumb.identifier ? (
                      <BreadcrumbPage aria-current={isLast ? "page" : undefined} aria-label={accessibleLabel} className={cn("flex min-w-0 gap-1.5", crumb.trailing ? "items-center" : "items-baseline", (isTask || pinnedIdentifier) && "flex-1")}>
                        {crumb.leading && (
                          <span className="flex shrink-0 items-center self-center">{crumb.leading}</span>
                        )}
                        {!taskDetailLayout && !isMobile ? <CrumbIdentifier identifier={crumb.identifier} /> : null}
                        <span title={crumb.label} className={cn("min-w-0 truncate", pinnedIdentifier && "flex-1", workClass)}>{label}</span>
                        {(taskDetailLayout || isMobile) && isLast ? <CrumbIdentifier identifier={crumb.identifier} /> : null}
                      </BreadcrumbPage>
                    ) : (
                      <BreadcrumbPage aria-current={isLast ? "page" : undefined} aria-label={accessibleLabel} title={crumb.label} className={cn("truncate", workClass)}>{label}</BreadcrumbPage>
                    )
                  ) : (
                    <BreadcrumbLink asChild>
                      {crumb.leading || crumb.identifier ? (
                        <Link
                          to={crumb.href} onClick={crumb.onClick}
                          title={crumb.label} aria-label={accessibleLabel}
                          className={cn(
                            "flex min-w-0 items-baseline gap-1.5",
                            isTask && "flex-1",
                            i === 0 && !isTask && `${uiStyle("font-semibold uppercase tracking-wider", "font-medium")} text-muted-foreground hover:text-foreground`,
                          )}
                        >
                          {crumb.leading && (
                            <span className="flex shrink-0 items-center self-center">{crumb.leading}</span>
                          )}
                          {!isMobile ? <CrumbIdentifier identifier={crumb.identifier} /> : null}
                          <span className={cn("min-w-0 truncate", workClass)}>{label}</span>
                        </Link>
                      ) : (
                        <Link
                          to={crumb.href} onClick={crumb.onClick}
                          title={crumb.label} aria-label={accessibleLabel}
                          className={cn(
                            "min-w-0 truncate",
                            i === 0 && !isTask && (taskHeader
                              ? "inline-flex min-h-11 items-center text-section font-semibold tracking-title text-foreground hover:underline"
                              : `${uiStyle("font-semibold uppercase tracking-wider", "font-medium")} text-muted-foreground hover:text-foreground`),
                            workClass,
                          )}
                        >
                          {label}
                        </Link>
                      )}
                    </BreadcrumbLink>
                  ))}
                  {!crumb.control && crumb.trailing && <span className="flex shrink-0 items-center">{crumb.trailing}</span>}
                </BreadcrumbItem>
              </Fragment>
            );
          })}
        </BreadcrumbList>
      </Breadcrumb>
    </div>
  );

  // Task details use the same breadcrumb typography even with one item.
  // Other single-crumb pages keep their existing page-title presentation.
  if (breadcrumbs.length === 1 && !taskDetailLayout) {
    return (
      <div className="h-(--sz-60px) shrink-0 flex items-center border-b border-border px-4 md:px-6">
        {menuButton}
        <div className={cn("min-w-0 overflow-hidden flex-1", titleAddon && "flex h-full items-center gap-1.5 sm:gap-2.5")}>
          {titleAddon ? (
            <>
              <h1 className={cn("shrink-0", uiStyle("text-sm font-semibold uppercase tracking-wider", "text-section font-semibold tracking-title text-foreground"))}>
                {breadcrumbs[0].label}
              </h1>
              <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">{titleAddon}</div>
            </>
          ) : breadcrumbs[0].control ? (
            <h1 className={uiStyle("min-w-0 text-sm font-semibold uppercase tracking-wider", "min-w-0 text-section font-semibold tracking-title")}>{breadcrumbs[0].control}</h1>
          ) : breadcrumbs[0].leading || breadcrumbs[0].identifier ? (
            <h1 className={`flex items-baseline gap-1.5 ${uiStyle("text-sm font-semibold uppercase tracking-wider", "text-section font-semibold tracking-title")}`}>
              {breadcrumbs[0].href ? (
                <Link
                  to={breadcrumbs[0].href}
                  onClick={breadcrumbs[0].onClick}
                  title={breadcrumbs[0].label}
                  className="inline-flex min-w-0 items-baseline gap-1.5 rounded-sm transition-colors hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {breadcrumbs[0].leading && (
                    <span className="flex shrink-0 items-center self-center">{breadcrumbs[0].leading}</span>
                  )}
                  <CrumbIdentifier identifier={breadcrumbs[0].identifier} />
                  <span className={cn("truncate", breadcrumbWorkContentClass(breadcrumbs, breadcrumbs[0], { isTask: isTaskTrail }))}>{isTaskTrail ? taskTitleLabel(breadcrumbs[0].label) : breadcrumbs[0].label}</span>
                </Link>
              ) : (
                <>
                  {breadcrumbs[0].leading && (
                    <span className="flex shrink-0 items-center self-center">{breadcrumbs[0].leading}</span>
                  )}
                  <CrumbIdentifier identifier={breadcrumbs[0].identifier} />
                  <span className={cn("truncate", breadcrumbWorkContentClass(breadcrumbs, breadcrumbs[0], { isTask: isTaskTrail }))} title={breadcrumbs[0].label}>{isTaskTrail ? taskTitleLabel(breadcrumbs[0].label) : breadcrumbs[0].label}</span>
                </>
              )}
            </h1>
          ) : (
            <h1 className={uiStyle("text-sm font-semibold uppercase tracking-wider truncate", "text-section font-semibold tracking-title truncate")}>
              {breadcrumbs[0].label}
            </h1>
          )}
        </div>
        {coordinatorEnabled && !breadcrumbs[0].control && breadcrumbs[0].trailing ? (
          <span className="ml-2 flex shrink-0 items-center">{breadcrumbs[0].trailing}</span>
        ) : null}
        {globalToolbarSlots}
        {propertiesToggle}
      </div>
    );
  }

  // Multiple breadcrumbs = breadcrumb trail
  return (
    <div
      data-task-header={taskHeader ? "desktop" : undefined}
      className={cn(
        "relative h-(--sz-60px) shrink-0 flex items-center border-b border-border",
        "px-4 md:px-6",
      )}
    >
      {menuButton}
      {breadcrumbTrail}
      {globalToolbarSlots}
      {propertiesToggle}
    </div>
  );
}
