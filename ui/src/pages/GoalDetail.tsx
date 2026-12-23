import { companyProjectsQuery } from "@/lib/company-projects-query";
import { useEffect, useMemo, useState } from "react";
import { useParams } from "@/lib/router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { goalsApi } from "../api/goals";
import { assetsApi } from "../api/assets";
import { usePanel } from "../context/PanelContext";
import { useCompany } from "../context/CompanyContext";
import { useDialogActions } from "../context/DialogContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { usePageContentReady } from "../hooks/usePageContentReady";
import { queryKeys } from "../lib/queryKeys";
import { GoalProperties } from "../components/GoalProperties";
import { GoalTree } from "../components/GoalTree";
import { StatusBadge } from "../components/StatusBadge";
import { InlineEditor } from "../components/InlineEditor";
import { EntityRow } from "../components/EntityRow";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, isQueryViewSettled, useQueryView } from "../components/QueryView";
import { cn, projectUrl } from "../lib/utils";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Plus, SlidersHorizontal } from "lucide-react";
import type { Goal, Project } from "@paperclipai/shared";

interface GoalPropertiesToggleButtonProps {
  panelVisible: boolean;
  onShowProperties: () => void;
}

export function GoalPropertiesToggleButton({
  panelVisible,
  onShowProperties,
}: GoalPropertiesToggleButtonProps) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className={cn(
        "hidden md:inline-flex shrink-0 transition-opacity duration-200",
        panelVisible ? "opacity-0 pointer-events-none w-0 overflow-hidden" : "opacity-100",
      )}
      onClick={onShowProperties}
      aria-label="Show properties"
      title="Show properties"
    >
      <SlidersHorizontal className="h-4 w-4" />
    </Button>
  );
}

const GOALS_STALE_TIME_MS = 60_000;

function hasFullGoalDetail(goal: Goal | undefined): goal is Goal {
  return Boolean(
    goal &&
      typeof goal.id === "string" &&
      typeof goal.companyId === "string" &&
      typeof goal.title === "string" &&
      typeof goal.level === "string" &&
      typeof goal.status === "string" &&
      "description" in goal &&
      "parentId" in goal &&
      "ownerAgentId" in goal &&
      goal.createdAt !== undefined &&
      goal.updatedAt !== undefined,
  );
}

export function GoalDetail() {
  const { goalId } = useParams<{ goalId: string }>();
  const { selectedCompanyId, setSelectedCompanyId } = useCompany();
  const { openNewGoal } = useDialogActions();
  const { openPanel, closePanel, panelVisible, setPanelVisible } = usePanel();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const [mobilePropsOpen, setMobilePropsOpen] = useState(false);

  const cachedGoalsState = selectedCompanyId
    ? queryClient.getQueryState<Goal[]>(queryKeys.goals.list(selectedCompanyId))
    : undefined;
  const cachedGoal = useMemo(() => {
    if (!goalId || cachedGoalsState?.status !== "success" || cachedGoalsState.isInvalidated) {
      return undefined;
    }
    const candidate = cachedGoalsState.data?.find((item) => item.id === goalId);
    return hasFullGoalDetail(candidate) ? candidate : undefined;
  }, [goalId, cachedGoalsState?.status, cachedGoalsState?.isInvalidated, cachedGoalsState?.data]);

  const goalQuery = useQuery({
    queryKey: queryKeys.goals.detail(goalId!),
    queryFn: () => goalsApi.get(goalId!),
    staleTime: GOALS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    initialData: () => cachedGoal,
    initialDataUpdatedAt: () => (cachedGoal ? cachedGoalsState?.dataUpdatedAt : undefined),
    enabled: !!goalId,
  });
  const { data: goal, isLoading, error } = goalQuery;
  const goalView = useQueryView(goalQuery);
  usePageContentReady(
    !goalId ||
      isQueryViewSettled(goalView.kind),
    null,
    { enabled: Boolean(goalId) },
  );
  const resolvedCompanyId = goal?.companyId ?? selectedCompanyId;

  const { data: allGoals } = useQuery({
    queryKey: queryKeys.goals.list(resolvedCompanyId!),
    queryFn: () => goalsApi.list(resolvedCompanyId!),
    staleTime: GOALS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    enabled: !!resolvedCompanyId,
  });

  const { data: allProjects } = useQuery({
    ...companyProjectsQuery(resolvedCompanyId!, { includeArchived: true }),
    refetchOnWindowFocus: false,
    enabled: !!resolvedCompanyId,
  });

  useEffect(() => {
    if (!goal?.companyId || goal.companyId === selectedCompanyId) return;
    setSelectedCompanyId(goal.companyId, { source: "route_sync" });
  }, [goal?.companyId, selectedCompanyId, setSelectedCompanyId]);

  const updateGoal = useMutation({
    mutationFn: (variables: { goalId: string; companyId: string; data: Record<string, unknown> }) =>
      goalsApi.update(variables.goalId, variables.data),
    onSuccess: (_updatedGoal, variables) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.goals.detail(variables.goalId)
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.goals.list(variables.companyId)
      });
    }
  });

  const uploadImage = useMutation({
    mutationFn: async (file: File) => {
      if (!resolvedCompanyId) throw new Error("No organization selected");
      return assetsApi.uploadImage(
        resolvedCompanyId,
        file,
        `goals/${goalId ?? "draft"}`
      );
    }
  });

  const childGoals = (allGoals ?? []).filter((g) => g.parentId === goalId);
  const linkedProjects = (allProjects ?? []).filter((p) => {
    if (!goalId) return false;
    if (p.goalIds.includes(goalId)) return true;
    if (p.goals.some((goalRef) => goalRef.id === goalId)) return true;
    return p.goalId === goalId;
  });

  useEffect(() => {
    setBreadcrumbs([
      { label: "Goals", href: "/goals" },
      { label: goal?.title ?? goalId ?? "Goal" }
    ]);
  }, [setBreadcrumbs, goal, goalId]);

  useEffect(() => {
    if (goal) {
      openPanel(
        <GoalProperties
          goal={goal}
          onUpdate={(data) => updateGoal.mutate({ goalId: goal.id, companyId: goal.companyId, data })}
        />
      );
    }
    return () => closePanel();
  }, [goal]); // eslint-disable-line react-hooks/exhaustive-deps

  if (isLoading || goalView.kind === "reconnecting") return <PageSkeleton variant="detail" />;
  if (goalView.kind === "error") {
    return <QueryErrorState size="page" error={error} action="load this goal" onRetry={goalView.retry} retrying={goalView.isFetching} />;
  }
  if (!goal) return null;

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <span className="text-xs uppercase text-muted-foreground">
            {goal.level}
          </span>
          <StatusBadge status={goal.status} />
          <div className="ml-auto flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon-xs"
              className="inline-flex md:hidden shrink-0"
              onClick={() => setMobilePropsOpen(true)}
              aria-label="Properties"
              title="Properties"
            >
              <SlidersHorizontal className="h-4 w-4" />
            </Button>
            <GoalPropertiesToggleButton
              panelVisible={panelVisible}
              onShowProperties={() => setPanelVisible(true)}
            />
          </div>
        </div>

        <InlineEditor
          key={"goal:" + goal.id + ":title"}
          value={goal.title}
          draftKey={"goal:" + goal.id + ":title"}
          readCurrentValue={async () =>
            (await goalsApi.get(goal.id, {
              fresh: true,
              cache: "no-store",
            })).title
          }
          onSave={(title) => updateGoal.mutateAsync({
            goalId: goal.id,
            companyId: goal.companyId,
            data: { title },
          })}
          as="h2"
          className="text-xl font-bold"
        />

        <InlineEditor
          key={"goal:" + goal.id + ":description"}
          value={goal.description ?? ""}
          draftKey={"goal:" + goal.id + ":description"}
          readCurrentValue={async () =>
            (await goalsApi.get(goal.id, {
              fresh: true,
              cache: "no-store",
            })).description ?? ""
          }
          onSave={(description) => updateGoal.mutateAsync({
            goalId: goal.id,
            companyId: goal.companyId,
            data: { description },
          })}
          as="p"
          className="text-sm text-muted-foreground"
          placeholder="Add a description..."
          multiline
          imageUploadHandler={async (file) => {
            const asset = await uploadImage.mutateAsync(file);
            return asset.contentPath;
          }}
        />
      </div>

      <Tabs defaultValue="children">
        <TabsList>
          <TabsTrigger value="children">
            Sub-Goals ({childGoals.length})
          </TabsTrigger>
          <TabsTrigger value="projects">
            Projects ({linkedProjects.length})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="children" className="mt-4 space-y-3">
          <div className="flex items-center justify-start">
            <Button
              size="sm"
              variant="outline"
              onClick={() => openNewGoal({ parentId: goalId })}
            >
              <Plus className="h-3.5 w-3.5 mr-1.5" />
              Sub Goal
            </Button>
          </div>
          {childGoals.length === 0 ? (
            <p className="text-sm text-muted-foreground">No sub-goals.</p>
          ) : (
            <GoalTree goals={childGoals} goalLink={(g) => `/goals/${g.id}`} />
          )}
        </TabsContent>

        <TabsContent value="projects" className="mt-4">
          {linkedProjects.length === 0 ? (
            <p className="text-sm text-muted-foreground">No linked projects.</p>
          ) : (
            <div className="border border-border">
              {linkedProjects.map((project) => (
                <EntityRow
                  key={project.id}
                  title={project.name}
                  subtitle={project.description ?? undefined}
                  to={projectUrl(project)}
                  trailing={<StatusBadge status={project.status} />}
                />
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>

      <Sheet open={mobilePropsOpen} onOpenChange={setMobilePropsOpen}>
        <SheetContent
          side="bottom"
          className="max-h-(--sz-85dvh) pb-(--sz-safe-bottom)"
          data-testid="mobile-goal-properties-sheet"
        >
          <SheetHeader>
            <SheetTitle className="text-sm">Properties</SheetTitle>
          </SheetHeader>
          <ScrollArea className="flex-1 overflow-y-auto">
            <div className="px-4 pb-4">
              <GoalProperties
                goal={goal}
                onUpdate={(data) => updateGoal.mutate(data)}
              />
            </div>
          </ScrollArea>
        </SheetContent>
      </Sheet>
    </div>
  );
}
