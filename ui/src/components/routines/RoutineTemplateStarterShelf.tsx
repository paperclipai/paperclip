import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Plus } from "lucide-react";
import type {
  InstallRoutineTemplateInput,
  InstallRoutineTemplateResult,
  RoutineTemplateDetail,
  RoutineTemplateSummary,
} from "@paperclipai/shared";
import { routineTemplatesApi } from "@/api/routine-templates";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { usePrimaryAgent } from "@/hooks/usePrimaryAgent";
import { Link } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import {
  routineTemplateDetailQueryOptions,
  routineTemplatesListQueryOptions,
} from "@/lib/routine-templates-query";
import {
  RoutineTemplateInspectorBody,
  RoutineTemplateTile,
  type RoutineTemplateAgentOption,
  type RoutineTemplateProjectOption,
} from "./RoutineTemplateDirectory";
import { isRoutineTemplateDetail } from "./routine-template-helpers";

const STARTER_CARD_LIMIT = 4;

export interface RoutineTemplateStarterShelfProps {
  templates: readonly (RoutineTemplateSummary | RoutineTemplateDetail)[];
  templatesError?: string | null;
  onRetryTemplates?: () => void;
  totalTemplatesCount?: number;
  agents?: readonly RoutineTemplateAgentOption[];
  projects?: readonly RoutineTemplateProjectOption[];
  primaryAgentId?: string | null;
  selectedDetail?: RoutineTemplateDetail | null;
  selectedDetailLoading?: boolean;
  selectedDetailError?: string | null;
  onRetrySelectedDetail?: () => void;
  onSelectTemplateSlug?: (slug: string | null) => void;
  onCreateCustomRoutine?: () => void;
  onBrowseDirectory?: () => void;
  onInstall: (
    template: RoutineTemplateSummary,
    input: InstallRoutineTemplateInput,
  ) => Promise<InstallRoutineTemplateResult>;
  onOpenRoutine?: (routineId: string) => void;
  onConnectService?: (service: string) => void;
}

/** Curated 4-card starter shelf for the `/routines` empty state when Installable Routines is enabled. */
export function RoutineTemplateStarterShelf({
  templates,
  templatesError = null,
  onRetryTemplates,
  totalTemplatesCount,
  agents = [],
  projects = [],
  primaryAgentId = null,
  selectedDetail,
  selectedDetailLoading = false,
  selectedDetailError = null,
  onRetrySelectedDetail,
  onSelectTemplateSlug,
  onCreateCustomRoutine,
  onBrowseDirectory,
  onInstall,
  onOpenRoutine,
  onConnectService,
}: RoutineTemplateStarterShelfProps) {
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);

  const starterTemplates = useMemo(
    () => templates.slice(0, STARTER_CARD_LIMIT),
    [templates],
  );
  const selectedTemplate = useMemo(
    () =>
      selectedSlug
        ? starterTemplates.find((template) => template.slug === selectedSlug) ?? null
        : null,
    [selectedSlug, starterTemplates],
  );
  const totalCount = totalTemplatesCount ?? templates.length;

  function handleSelectSlug(next: string | null) {
    setSelectedSlug(next);
    onSelectTemplateSlug?.(next);
  }

  return (
    <div className="space-y-6" data-testid="routine-template-starter-shelf">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-muted/25 px-5 py-5">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-foreground">No routines yet</h2>
          <p className="text-sm text-muted-foreground">
            Start with a ready-made template below, or write your own from scratch. Every template
            installs as an editable copy.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onCreateCustomRoutine ? (
            <Button type="button" size="sm" onClick={onCreateCustomRoutine}>
              <Plus className="size-3.5" aria-hidden="true" />
              New routine
            </Button>
          ) : null}
          {onBrowseDirectory ? (
            <Button type="button" variant="outline" size="sm" onClick={onBrowseDirectory}>
              {totalCount > 0 ? `Browse all ${totalCount} templates` : "Browse directory"}
            </Button>
          ) : (
            <Button asChild variant="outline" size="sm">
              <Link to="/routines/directory">
                {totalCount > 0 ? `Browse all ${totalCount} templates` : "Browse directory"}
              </Link>
            </Button>
          )}
        </div>
      </div>

      {templatesError && starterTemplates.length === 0 ? (
        <div
          role="alert"
          data-testid="routine-template-starter-shelf-error"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive"
        >
          <span className="inline-flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
            <span>{templatesError}</span>
          </span>
          {onRetryTemplates ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={onRetryTemplates}
            >
              Retry
            </Button>
          ) : null}
        </div>
      ) : starterTemplates.length > 0 ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Popular starting templates
            </h3>
          </div>
          <div role="list" className="grid gap-3 sm:grid-cols-2">
            {starterTemplates.map((template) => (
              <RoutineTemplateTile
                key={template.key}
                template={template}
                onOpen={(item) => handleSelectSlug(item.slug)}
                onQuickInstall={(item) => handleSelectSlug(item.slug)}
              />
            ))}
          </div>
        </div>
      ) : null}

      <Dialog
        open={Boolean(selectedTemplate)}
        onOpenChange={(open) => !open && handleSelectSlug(null)}
      >
        <DialogContent
          className="flex max-h-(--sz-calc-18) flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl lg:max-w-5xl"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => event.preventDefault()}
        >
          <DialogHeader className="sr-only">
            <DialogTitle>{selectedTemplate?.name ?? "Routine template"}</DialogTitle>
            <DialogDescription>Configure and install this routine template.</DialogDescription>
          </DialogHeader>
          {selectedTemplate ? (
            <RoutineTemplateInspectorBody
              key={selectedTemplate.slug}
              template={selectedTemplate}
              detail={
                selectedDetail ??
                (isRoutineTemplateDetail(selectedTemplate) ? selectedTemplate : null)
              }
              detailLoading={selectedDetailLoading}
              detailError={selectedDetailError}
              onRetryDetail={onRetrySelectedDetail}
              agents={agents}
              projects={projects}
              primaryAgentId={primaryAgentId}
              onInstall={(input) => onInstall(selectedTemplate, input)}
              onCancel={() => handleSelectSlug(null)}
              onOpenRoutine={
                onOpenRoutine
                  ? (id) => {
                      handleSelectSlug(null);
                      onOpenRoutine(id);
                    }
                  : undefined
              }
              onConnectService={onConnectService}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Connected starter shelf for `/routines` empty state backed by live company queries. */
export function ConnectedRoutineTemplateStarterShelf({
  companyId,
  agents,
  projects,
  onCreateCustomRoutine,
  onInspectorOpenChange,
}: {
  companyId: string;
  agents?: readonly RoutineTemplateAgentOption[];
  projects?: readonly RoutineTemplateProjectOption[];
  onCreateCustomRoutine?: () => void;
  onInspectorOpenChange?: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const primary = usePrimaryAgent(companyId);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const selectedSlugRef = useRef<string | null>(null);
  const pendingRoutinesRefreshRef = useRef(false);

  const flushRoutinesListRefresh = () => {
    if (!pendingRoutinesRefreshRef.current) return;
    pendingRoutinesRefreshRef.current = false;
    void queryClient.invalidateQueries({ queryKey: queryKeys.routines.list(companyId) });
  };

  useEffect(() => {
    return () => {
      flushRoutinesListRefresh();
    };
  }, [companyId, queryClient]);

  const listQuery = useQuery(routineTemplatesListQueryOptions(companyId));

  const detailQuery = useQuery(routineTemplateDetailQueryOptions(companyId, selectedSlug));

  const installMutation = useMutation({
    mutationFn: ({
      ref,
      input,
    }: {
      ref: string;
      input: InstallRoutineTemplateInput;
    }) => routineTemplatesApi.install(companyId, ref, input),
    onSuccess: async () => {
      // Keep the Inspector mounted while open so the first-install success receipt
      // and "Open & edit" link remain visible; flush the routines list on close/unmount.
      await queryClient.invalidateQueries({
        queryKey: queryKeys.routineTemplates.company(companyId),
      });
      if (selectedSlugRef.current) {
        pendingRoutinesRefreshRef.current = true;
      } else {
        await queryClient.invalidateQueries({ queryKey: queryKeys.routines.list(companyId) });
      }
    },
  });

  const handleSelectSlug = (next: string | null) => {
    selectedSlugRef.current = next;
    setSelectedSlug(next);
    onInspectorOpenChange?.(next !== null);
    if (next === null) {
      flushRoutinesListRefresh();
    }
  };

  const templates = listQuery.data ?? [];

  return (
    <RoutineTemplateStarterShelf
      templates={templates}
      templatesError={
        listQuery.error && !listQuery.data
          ? describeError(listQuery.error, { action: "load routine templates" }).body
          : null
      }
      onRetryTemplates={() => void listQuery.refetch()}
      totalTemplatesCount={templates.length}
      agents={agents}
      projects={projects}
      primaryAgentId={primary.data?.primaryAgentId ?? null}
      selectedDetail={detailQuery.data ?? null}
      selectedDetailLoading={detailQuery.isLoading}
      selectedDetailError={
        detailQuery.error && !detailQuery.data
          ? describeError(detailQuery.error, { action: "load template instructions" }).body
          : null
      }
      onRetrySelectedDetail={() => void detailQuery.refetch()}
      onSelectTemplateSlug={handleSelectSlug}
      onCreateCustomRoutine={onCreateCustomRoutine}
      onInstall={(template, input) =>
        installMutation.mutateAsync({ ref: template.slug, input })
      }
    />
  );
}
