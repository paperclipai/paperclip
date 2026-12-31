import { useMemo, useState } from "react";
import { Plus, Repeat } from "lucide-react";
import type {
  InstallRoutineTemplateInput,
  InstallRoutineTemplateResult,
  RoutineTemplateSummary,
} from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import {
  RoutineTemplateDirectory,
  RoutineTemplateInspectorBody,
  RoutineTemplateTile,
} from "@/components/routines/RoutineTemplateDirectory";
import { RoutineTemplateStarterShelf } from "@/components/routines/RoutineTemplateStarterShelf";
import { RoutinesViewSwitch } from "@/components/routines/RoutinesViewSwitch";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  getAgentById,
  INITIAL_INSTALLED_ROUTINES,
  ROUTINE_TEMPLATES,
  TEMPLATE_AGENTS,
  TEMPLATE_PROJECTS,
} from "./fixtures";
import type { InstalledCompanyRoutine } from "./types";

export { RoutineTemplateDirectory, RoutineTemplateInspectorBody, RoutineTemplateTile };

/** Interactive Storybook journey shell composing the production Routines Directory & Starter Shelf components. */
export function RoutinesDirectoryWorkspace({
  initialView = "directory",
  initialRoutines = INITIAL_INSTALLED_ROUTINES,
  initialSelectedSlug = null,
}: {
  initialView?: "mine" | "directory";
  initialRoutines?: readonly InstalledCompanyRoutine[];
  initialSelectedSlug?: string | null;
}) {
  const [view, setView] = useState<"mine" | "directory">(initialView);
  const [routines, setRoutines] = useState<InstalledCompanyRoutine[]>([...initialRoutines]);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);

  const templatesWithInstallState = useMemo(
    () =>
      ROUTINE_TEMPLATES.filter((template) => template.featured).map((template) => {
        const copies = routines.filter((r) => r.templateKey === template.key);
        return {
          ...template,
          alreadyInstalled: copies.length > 0,
          installedRoutines: copies.map((copy) => ({
            id: copy.id,
            title: copy.title,
            status: copy.status,
          })),
        };
      }),
    [routines],
  );

  async function handleInstall(
    template: RoutineTemplateSummary,
    input: InstallRoutineTemplateInput,
  ): Promise<InstallRoutineTemplateResult> {
    const id = `routine-${template.slug}-${Date.now().toString(36)}`;
    const status = input.startPaused ? "paused" : "active";
    const project = input.projectId
      ? TEMPLATE_PROJECTS.find((p) => p.id === input.projectId)?.name ?? null
      : null;
    const created: InstalledCompanyRoutine = {
      id,
      title: input.title ?? template.name,
      cadenceLabel: template.defaultCadenceLabel,
      agentId: input.assigneeAgentId ?? TEMPLATE_AGENTS[0]!.id,
      projectName: project,
      status,
      lastRunLabel: status === "paused" ? "Paused · not run yet" : "Scheduled · not run yet",
      templateKey: template.key,
    };
    setRoutines((prev) => [created, ...prev]);
    setHighlightedId(created.id);
    return {
      routine: {
        id: created.id,
        title: created.title,
        status: created.status,
        originKind: "catalog_template",
        originId: template.key,
      },
      triggerId: `trigger-${id}`,
      cadenceLabel: created.cadenceLabel,
      timezone: input.timezone ?? "America/Chicago",
      startPaused: Boolean(input.startPaused),
    };
  }

  function handleOpenRoutine(routineId: string) {
    setHighlightedId(routineId);
    setView("mine");
  }

  return (
    <div className="space-y-6">
      {view === "directory" ? (
        <RoutineTemplateDirectory
          scope={
            <RoutinesViewSwitch
              activeView={view}
              onSelectView={setView}
            />
          }
          templates={templatesWithInstallState}
          agents={TEMPLATE_AGENTS}
          projects={TEMPLATE_PROJECTS}
          primaryAgentId={TEMPLATE_AGENTS[0]?.id ?? null}
          timezone="America/Chicago"
          initialSelectedSlug={initialSelectedSlug}
          onInstall={handleInstall}
          onOpenRoutine={handleOpenRoutine}
          onConnectService={() => {}}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <RoutinesViewSwitch
              activeView={view}
              onSelectView={setView}
            />

            <div className="flex items-center gap-2">
              <Button type="button" size="sm">
                <Plus className="size-3.5" aria-hidden="true" />
                New routine
              </Button>
            </div>
          </div>

          {routines.length === 0 ? (
            <RoutineTemplateStarterShelf
              templates={templatesWithInstallState}
              agents={TEMPLATE_AGENTS}
              projects={TEMPLATE_PROJECTS}
              onBrowseDirectory={() => setView("directory")}
              onInstall={handleInstall}
              onOpenRoutine={handleOpenRoutine}
              onConnectService={() => {}}
            />
          ) : (
            <div className="overflow-hidden rounded-lg border border-border">
              <div className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-4 border-b border-border bg-muted/30 px-4 py-2.5 text-xs font-medium text-muted-foreground">
                <span>Routine</span>
                <span className="hidden sm:inline">Agent</span>
                <span className="hidden md:inline">Schedule</span>
                <span>Status</span>
              </div>
              <ul className="divide-y divide-border/70">
                {routines.map((routine) => {
                  const agent = getAgentById(routine.agentId);
                  const isHighlighted = routine.id === highlightedId;
                  return (
                    <li
                      key={routine.id}
                      className={cn(
                        "grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-4 px-4 py-3 text-sm transition-colors hover:bg-muted/30",
                        isHighlighted && "bg-selected/70",
                      )}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <Repeat className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="truncate font-medium text-foreground">{routine.title}</span>
                          {routine.templateKey ? (
                            <span className="hidden shrink-0 rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground lg:inline">
                              Started from template
                            </span>
                          ) : null}
                        </div>
                        <p className="truncate text-xs text-muted-foreground">
                          {[routine.projectName, routine.lastRunLabel].filter(Boolean).join(" · ")}
                        </p>
                      </div>

                      <div className="hidden items-center gap-1.5 text-xs text-foreground sm:flex">
                        <AgentAvatar name={agent.name} size={20} />
                        <span>{agent.name}</span>
                      </div>

                      <span className="hidden text-xs text-muted-foreground md:inline">
                        {routine.cadenceLabel}
                      </span>

                      <Badge
                        variant="outline"
                        className={cn(
                          "text-xs capitalize",
                          routine.status === "active"
                            ? "border-success/30 bg-success-surface text-success"
                            : "border-warning/30 bg-warning-surface text-warning",
                        )}
                      >
                        {routine.status}
                      </Badge>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  );
}
