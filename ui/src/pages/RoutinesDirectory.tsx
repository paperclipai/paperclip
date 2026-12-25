import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, FlaskConical, Plus, Repeat } from "lucide-react";
import type { InstallRoutineTemplateInput } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { routineTemplatesApi } from "@/api/routine-templates";
import { EmptyState } from "@/components/EmptyState";
import { PageSkeleton } from "@/components/PageSkeleton";
import { isQueryViewSettled, QueryErrorState, useQueryView } from "@/components/QueryView";
import { RoutineCreateDialog } from "@/components/routine-page/RoutineCreateDialog";
import { routineListQueryOptions } from "@/components/routine-page/routine-query-options";
import { RoutineTemplateDirectory } from "@/components/routines/RoutineTemplateDirectory";
import { RoutinesViewSwitch } from "@/components/routines/RoutinesViewSwitch";
import { Button } from "@/components/ui/button";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany } from "@/context/CompanyContext";
import { useToastActions } from "@/context/ToastContext";
import { usePageContentReady } from "@/hooks/usePageContentReady";
import { companyAgentsQuery } from "@/lib/company-agents-query";
import { companyProjectsQuery } from "@/lib/company-projects-query";
import { queryKeys } from "@/lib/queryKeys";
import {
  routineTemplateDetailQueryOptions,
  routineTemplatesListQueryOptions,
} from "@/lib/routine-templates-query";
import { Link, useSearchParams } from "@/lib/router";
import { experimentalSettingsQueryOptions } from "@/pages/records/records-queries";

export function RoutinesDirectory() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToastActions();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [composerOpen, setComposerOpen] = useState(false);

  const selectedSlug = searchParams.get("template");
  function setSelectedSlug(next: string | null) {
    setSearchParams((current) => {
      const params = new URLSearchParams(current);
      if (next) params.set("template", next);
      else params.delete("template");
      return params;
    });
  }

  useEffect(() => {
    setBreadcrumbs([
      { label: "Routines", href: "/routines" },
      { label: "Directory" },
    ]);
  }, [setBreadcrumbs]);

  const experimentalQuery = useQuery(experimentalSettingsQueryOptions());
  const experimentalView = useQueryView(experimentalQuery);
  const enableInstallableRoutines =
    experimentalQuery.data?.enableInstallableRoutines === true;

  const templatesQuery = useQuery(
    routineTemplatesListQueryOptions(selectedCompanyId, undefined, {
      enabled: enableInstallableRoutines,
    }),
  );
  const templatesView = useQueryView(templatesQuery);

  const selectedDetailQuery = useQuery(
    routineTemplateDetailQueryOptions(selectedCompanyId, selectedSlug, {
      enabled: enableInstallableRoutines,
    }),
  );

  const routinesQuery = useQuery({
    ...routineListQueryOptions(selectedCompanyId!, { view: "list" }),
    enabled: Boolean(selectedCompanyId) && enableInstallableRoutines,
  });

  const agentsQuery = useQuery({
    ...companyAgentsQuery(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId) && enableInstallableRoutines,
  });

  const projectsQuery = useQuery({
    ...companyProjectsQuery(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId) && enableInstallableRoutines,
  });

  const installMutation = useMutation({
    mutationFn: ({
      ref,
      input,
    }: {
      ref: string;
      input: InstallRoutineTemplateInput;
    }) => routineTemplatesApi.install(selectedCompanyId!, ref, input),
    onSuccess: async (result) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.routines.list(selectedCompanyId!) }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.routineTemplates.company(selectedCompanyId!),
        }),
      ]);
      pushToast({
        title: result.startPaused ? "Routine installed (paused)" : "Routine installed",
        body: result.routine.title,
        tone: "success",
      });
    },
  });

  const agentOptions = useMemo(
    () =>
      (agentsQuery.data ?? [])
        .filter((agent) => agent.status !== "terminated")
        .map((agent) => ({
          id: agent.id,
          name: agent.name,
          role: agent.role,
          title: agent.title,
          icon: agent.icon,
          avatarUrl: agent.avatarUrl,
        })),
    [agentsQuery.data],
  );

  const projectOptions = useMemo(
    () =>
      (projectsQuery.data ?? []).map((project) => ({
        id: project.id,
        name: project.name,
      })),
    [projectsQuery.data],
  );

  const waitingForExperimental =
    experimentalQuery.isLoading || !isQueryViewSettled(experimentalView.kind);
  const waitingForTemplates =
    enableInstallableRoutines &&
    Boolean(selectedCompanyId) &&
    (templatesQuery.isLoading || templatesView.kind === "reconnecting");

  usePageContentReady(!waitingForExperimental && !waitingForTemplates);

  if (!selectedCompanyId) {
    return (
      <EmptyState
        placement="upper"
        icon={Repeat}
        message="Select an organization to browse routine templates."
      />
    );
  }

  if (waitingForExperimental) {
    return <PageSkeleton variant="issues-list" />;
  }

  if (experimentalView.kind === "error") {
    return (
      <QueryErrorState
        size="page"
        error={experimentalQuery.error}
        action="load experimental settings"
        onRetry={experimentalView.retry}
        retrying={experimentalView.isFetching}
      />
    );
  }

  if (!enableInstallableRoutines) {
    return (
      <div className="mx-auto max-w-xl py-10" data-testid="installable-routines-disabled">
        <div className="space-y-4 rounded-xl border border-border bg-card p-6">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-muted/40 text-muted-foreground"
            >
              <FlaskConical className="size-4" />
            </span>
            <div className="space-y-1">
              <h1 className="text-base font-semibold text-foreground">
                Installable routines is turned off
              </h1>
              <p className="text-sm text-muted-foreground">
                Enable <strong>Installable routines</strong> in Experimental settings to browse and
                install starting templates from the Routines Directory.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <Button asChild variant="ghost" size="sm">
              <Link to="/routines">Back to routines</Link>
            </Button>
            <Button asChild size="sm">
              <Link to="/instance/settings/experimental">
                Open Experimental settings
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (waitingForTemplates) {
    return <PageSkeleton variant="issues-list" />;
  }

  return (
    <div className="min-w-0 max-w-full space-y-6">
      <h1 className="sr-only">Routines Directory</h1>

      {/* Top toolbar: My routines | Directory switch + New routine */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <RoutinesViewSwitch
          activeView="directory"
          myRoutinesCount={routinesQuery.data?.length}
          directoryCount={templatesQuery.data?.length}
        />

        <Button type="button" size="sm" onClick={() => setComposerOpen(true)}>
          <Plus className="size-3.5" aria-hidden="true" />
          New routine
        </Button>
      </div>

      <RoutineCreateDialog
        key={selectedCompanyId}
        companyId={selectedCompanyId}
        open={composerOpen}
        onOpenChange={setComposerOpen}
      />

      {templatesView.kind === "error" ? (
        <QueryErrorState
          error={templatesView.error}
          action="load routine templates"
          onRetry={templatesView.retry}
          retrying={templatesView.isFetching}
        />
      ) : (
        <RoutineTemplateDirectory
          key={selectedCompanyId}
          templates={templatesQuery.data ?? []}
          agents={agentOptions}
          projects={projectOptions}
          selectedSlug={selectedSlug}
          onSelectedSlugChange={setSelectedSlug}
          selectedDetail={selectedDetailQuery.data ?? null}
          selectedDetailLoading={selectedDetailQuery.isLoading}
          selectedDetailError={
            selectedDetailQuery.error && !selectedDetailQuery.data
              ? describeError(selectedDetailQuery.error, {
                  action: "load template instructions",
                }).body
              : null
          }
          onRetrySelectedDetail={() => void selectedDetailQuery.refetch()}
          onInstall={(template, input) =>
            installMutation.mutateAsync({ ref: template.slug, input })
          }
        />
      )}
    </div>
  );
}
