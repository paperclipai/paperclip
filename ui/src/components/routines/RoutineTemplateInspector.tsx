import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  Loader2,
  Play,
  Plug,
  Repeat,
} from "lucide-react";
import type {
  InstallRoutineTemplateInput,
  InstallRoutineTemplateResult,
  RoutineTemplateDetail,
  RoutineTemplateSummary,
} from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import { InlineEntitySelector } from "@/components/InlineEntitySelector";
import {
  LazyMarkdownEditor as MarkdownEditor,
  type MarkdownEditorRef,
} from "@/components/LazyMarkdownEditor";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Link } from "@/lib/router";
import { AppLogo } from "@/pages/apps/AppLogo";
import { TemplateIcon } from "./TemplateIcon";
import {
  buildAppsConnectHref,
  buildInitialSetupValues,
  buildSchedulePresetsForTemplate,
  formatServiceLabel,
  formatTimezoneShort,
  isRoutineTemplateDetail,
  localTimeZone,
  renderTemplateInstructions,
  resolveRequiredConnections,
  type RoutineTemplateAgentOption,
  type RoutineTemplateProjectOption,
} from "./routine-template-helpers";

export interface RoutineTemplateInspectorBodyProps {
  template: RoutineTemplateSummary | RoutineTemplateDetail;
  detail?: RoutineTemplateDetail | null;
  detailLoading?: boolean;
  detailError?: string | null;
  onRetryDetail?: () => void;
  agents?: readonly RoutineTemplateAgentOption[];
  projects?: readonly RoutineTemplateProjectOption[];
  primaryAgentId?: string | null;
  timezone?: string;
  onInstall: (input: InstallRoutineTemplateInput) => Promise<InstallRoutineTemplateResult>;
  onCancel?: () => void;
  /** Optional navigation callback for isolated previews/tests; defaults to real `<Link>` in app routes. */
  onOpenRoutine?: (routineId: string) => void;
  onRunRoutine?: (routineId: string) => void;
  /** Optional interactive handler for previews/tests; defaults to `<Link to="/apps">`. */
  onConnectService?: (service: string) => void;
  connectHrefForService?: (service: string) => string;
  routineHref?: (routineId: string) => string;
}

/** Modal body for configuring and installing a routine template. */
export function RoutineTemplateInspectorBody({
  template,
  detail: detailProp,
  detailLoading = false,
  detailError = null,
  onRetryDetail,
  agents = [],
  projects = [],
  primaryAgentId = null,
  timezone = localTimeZone(),
  onInstall,
  onCancel,
  onOpenRoutine,
  onRunRoutine,
  onConnectService,
  connectHrefForService = buildAppsConnectHref,
  routineHref = (routineId) => `/routines/${routineId}`,
}: RoutineTemplateInspectorBodyProps) {
  const resolvedDetail = detailProp ?? (isRoutineTemplateDetail(template) ? template : null);
  const setupFields = resolvedDetail?.setupFields ?? [];
  const editorRef = useRef<MarkdownEditorRef>(null);

  const { presets, defaultPresetId } = useMemo(
    () => buildSchedulePresetsForTemplate(template.defaultSchedule, template.defaultCadenceLabel),
    [template.defaultSchedule, template.defaultCadenceLabel],
  );

  const agentChoices = useMemo(() => {
    const list = [...agents];
    if (
      template.suggestedAgent &&
      !list.some((agent) => agent.id === template.suggestedAgent!.id)
    ) {
      list.unshift({
        id: template.suggestedAgent.id,
        name: template.suggestedAgent.name,
        title: template.suggestedAgent.title,
        icon: template.suggestedAgent.icon,
        avatarUrl: template.suggestedAgent.avatarUrl,
        appearance: template.suggestedAgent.appearance,
      });
    }
    return list;
  }, [agents, template.suggestedAgent]);

  const defaultAgentId = useMemo(() => {
    if (primaryAgentId && agentChoices.some((agent) => agent.id === primaryAgentId)) {
      return primaryAgentId;
    }
    return template.suggestedAgent?.id ?? agentChoices[0]?.id ?? "";
  }, [primaryAgentId, agentChoices, template.suggestedAgent]);

  const [connectedServices, setConnectedServices] = useState<Record<string, boolean>>({});
  const [justInstalled, setJustInstalled] = useState<InstallRoutineTemplateResult | null>(null);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  const [agentId, setAgentId] = useState<string>(defaultAgentId);
  const [agentTouched, setAgentTouched] = useState(false);
  const [projectId, setProjectId] = useState<string>("");
  const [cadenceId, setCadenceId] = useState(defaultPresetId);
  const [setupValueOverrides, setSetupValueOverrides] = useState<Record<string, string>>({});
  const [editedInstructions, setEditedInstructions] = useState<string | null>(null);

  useEffect(() => {
    if (!agentTouched && defaultAgentId && agentId !== defaultAgentId) {
      setAgentId(defaultAgentId);
    }
  }, [agentTouched, defaultAgentId, agentId]);

  const effectiveSetupValues = useMemo(() => {
    const base = buildInitialSetupValues(setupFields);
    return { ...base, ...setupValueOverrides };
  }, [setupFields, setupValueOverrides]);

  const resolvedConnections = useMemo(
    () => resolveRequiredConnections(template.connections, connectedServices),
    [template.connections, connectedServices],
  );
  const missingConnections = resolvedConnections.filter((conn) => conn.status === "missing");
  const hasMissingConnections = missingConnections.length > 0;

  const selectedCadence =
    presets.find((preset) => preset.id === cadenceId) ??
    presets[0] ?? {
      id: cadenceId,
      label: template.defaultCadenceLabel,
      schedule: template.defaultSchedule,
    };

  const agentById = useMemo(
    () => new Map(agentChoices.map((agent) => [agent.id, agent])),
    [agentChoices],
  );
  const projectById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );

  const selectedAgent = useMemo(() => {
    if (!agentId) return null;
    return agentById.get(agentId) ?? null;
  }, [agentById, agentId]);

  const existingRoutine = template.installedRoutines[0] ?? null;
  const baseInstructions = useMemo(
    () =>
      resolvedDetail
        ? renderTemplateInstructions(
            resolvedDetail.instructions,
            effectiveSetupValues,
            setupFields,
          )
        : "",
    [resolvedDetail, effectiveSetupValues, setupFields],
  );
  const hasCustomInstructions = editedInstructions !== null;
  const instructionsEmpty = hasCustomInstructions && editedInstructions.trim().length === 0;
  const editorValue = editedInstructions ?? baseInstructions;

  async function handleConfirmInstall(paused: boolean) {
    if (installing) return;
    if (instructionsEmpty) {
      setInstallError("Instructions cannot be empty.");
      return;
    }
    setInstalling(true);
    setInstallError(null);
    try {
      const explicitInstructions =
        editedInstructions !== null
          ? renderTemplateInstructions(editedInstructions, effectiveSetupValues, setupFields).trim()
          : undefined;
      if (editedInstructions !== null && !explicitInstructions) {
        setInstallError("Instructions cannot be empty.");
        return;
      }
      const payload: InstallRoutineTemplateInput = {
        title: template.name,
        assigneeAgentId: agentId || null,
        projectId: projectId || null,
        schedule: selectedCadence.schedule,
        timezone,
        setupValues: effectiveSetupValues,
        ...(explicitInstructions ? { instructions: explicitInstructions } : {}),
        startPaused: paused,
      };
      const result = await onInstall(payload);
      setJustInstalled(result);
    } catch (cause) {
      setInstallError(
        cause instanceof Error
          ? cause.message
          : "Could not install this routine. Try again.",
      );
    } finally {
      setInstalling(false);
    }
  }

  function renderRoutineLink(
    routineId: string,
    label: string,
    asButton?: { variant?: "default" | "outline"; icon?: "arrow" | "play" },
  ) {
    if (asButton) {
      const iconEl =
        asButton.icon === "play" ? (
          <Play className="size-3.5" aria-hidden="true" />
        ) : (
          <ArrowUpRight className="size-3.5" aria-hidden="true" />
        );
      if (asButton.icon === "play" && onRunRoutine) {
        return (
          <Button
            type="button"
            size="sm"
            variant={asButton.variant ?? "outline"}
            onClick={() => onRunRoutine(routineId)}
          >
            {iconEl}
            {label}
          </Button>
        );
      }
      if (onOpenRoutine) {
        return (
          <Button
            type="button"
            size="sm"
            variant={asButton.variant ?? "default"}
            onClick={() => onOpenRoutine(routineId)}
          >
            {asButton.icon === "play" ? iconEl : null}
            {label}
            {asButton.icon !== "play" ? iconEl : null}
          </Button>
        );
      }
      return (
        <Button asChild size="sm" variant={asButton.variant ?? "default"}>
          <Link to={routineHref(routineId)}>
            {asButton.icon === "play" ? iconEl : null}
            {label}
            {asButton.icon !== "play" ? iconEl : null}
          </Link>
        </Button>
      );
    }

    if (onOpenRoutine) {
      return (
        <button
          type="button"
          onClick={() => onOpenRoutine(routineId)}
          className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline"
        >
          {label}
          <ArrowUpRight className="size-3" aria-hidden="true" />
        </button>
      );
    }

    return (
      <Link
        to={routineHref(routineId)}
        className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline"
      >
        {label}
        <ArrowUpRight className="size-3" aria-hidden="true" />
      </Link>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background text-foreground">
      {/* Scrollable body — installed-routine-style responsive two-column layout */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
        <div
          data-testid="template-inspector-layout"
          className="grid grid-cols-1 gap-x-10 gap-y-6 md:grid-cols-5"
        >
          {/* Left column: title, configuration (Agent, Schedule, Project), and Required connections */}
          <div className="flex min-w-0 flex-col gap-5 md:col-span-2">
            {/* Header */}
            <div className="flex items-start gap-3 pr-6 md:pr-0">
              <TemplateIcon icon={template.icon} />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-lg font-semibold leading-snug text-foreground">
                    {template.name}
                  </h2>
                  {(template.alreadyInstalled || existingRoutine) && !justInstalled ? (
                    <Badge variant="secondary" className="gap-1 text-xs">
                      <Check className="size-3 text-success" aria-hidden="true" />
                      Installed
                    </Badge>
                  ) : null}
                </div>
                <p className="text-sm leading-5 text-muted-foreground">{template.tagline}</p>
              </div>
            </div>

            {/* Post-install success state */}
            {justInstalled ? (
              <div
                data-testid="template-inspector-installed-banner"
                className="space-y-3 rounded-lg border border-border bg-success-surface/60 p-4"
              >
                <div className="flex items-start gap-2.5">
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
                  <div className="min-w-0 space-y-1">
                    <p className="text-sm font-semibold text-foreground">
                      {justInstalled.startPaused || justInstalled.routine.status === "paused"
                        ? "Installed as a paused routine"
                        : "Routine installed"}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">
                        {justInstalled.routine.title}
                      </span>{" "}
                      {selectedAgent
                        ? `runs ${justInstalled.cadenceLabel.toLowerCase()} with ${selectedAgent.name}.`
                        : `saved as an unassigned draft (${justInstalled.cadenceLabel.toLowerCase()} once assigned).`}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {renderRoutineLink(justInstalled.routine.id, "Open routine", {
                    variant: "default",
                    icon: "arrow",
                  })}
                  {onRunRoutine
                    ? renderRoutineLink(justInstalled.routine.id, "Run now", {
                        variant: "outline",
                        icon: "play",
                      })
                    : null}
                </div>
              </div>
            ) : null}

            {/* Existing copy banner */}
            {existingRoutine && !justInstalled ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-xs">
                <span className="text-muted-foreground">
                  {existingRoutine.status === "paused" ? "Paused copy: " : "Active copy: "}
                  <span className="font-medium text-foreground">{existingRoutine.title}</span>
                  {template.installedRoutines.length > 1
                    ? ` (+${template.installedRoutines.length - 1} more)`
                    : ""}
                </span>
                {renderRoutineLink(existingRoutine.id, "Open routine")}
              </div>
            ) : null}

            {/* Configuration: Agent, Schedule, and Project only */}
            {!justInstalled ? (
              <section className="flex flex-col gap-4">
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium text-muted-foreground">Agent</Label>
                  <InlineEntitySelector
                    value={agentId}
                    options={agentChoices.map((agent) => ({ id: agent.id, label: agent.name }))}
                    placeholder="Choose an agent"
                    noneLabel="Unassigned (draft)"
                    searchPlaceholder="Search agents…"
                    emptyMessage="No agents found."
                    disablePortal
                    className="h-9 w-full justify-start bg-background text-sm"
                    onChange={(next) => {
                      setAgentTouched(true);
                      setAgentId(next);
                    }}
                    renderTriggerValue={(option) => {
                      const agent = option ? agentById.get(option.id) : null;
                      return agent ? (
                        <>
                          <AgentAvatar agent={agent} name={agent.name} size={20} className="shrink-0" />
                          <span className="truncate">{agent.name}</span>
                        </>
                      ) : (
                        <span className="text-muted-foreground">Unassigned (draft)</span>
                      );
                    }}
                    renderOption={(option) => {
                      const agent = agentById.get(option.id);
                      return (
                        <>
                          {agent ? (
                            <AgentAvatar agent={agent} name={agent.name} size={20} className="shrink-0" />
                          ) : null}
                          <span className="truncate">{option.label}</span>
                        </>
                      );
                    }}
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="inspector-schedule" className="text-xs font-medium text-muted-foreground">
                    Schedule ({formatTimezoneShort(timezone)})
                  </Label>
                  <Select value={cadenceId} onValueChange={setCadenceId}>
                    <SelectTrigger id="inspector-schedule" className="h-9 w-full bg-background text-sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {presets.map((preset) => (
                        <SelectItem key={preset.id} value={preset.id}>
                          {preset.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <Label className="text-xs font-medium text-muted-foreground">Project</Label>
                  <InlineEntitySelector
                    value={projectId}
                    options={projects.map((project) => ({ id: project.id, label: project.name }))}
                    placeholder="No project"
                    noneLabel="No project"
                    searchPlaceholder="Search projects…"
                    emptyMessage="No projects found."
                    disablePortal
                    className="h-9 w-full justify-start bg-background text-sm"
                    onChange={setProjectId}
                    renderTriggerValue={(option) => {
                      const project = option ? projectById.get(option.id) : null;
                      return project ? (
                        <>
                          <span
                            className="size-3 shrink-0 rounded-sm"
                            style={{ backgroundColor: project.color ?? "var(--project-none)" }}
                          />
                          <span className="truncate">{project.name}</span>
                        </>
                      ) : (
                        <span className="text-muted-foreground">No project</span>
                      );
                    }}
                    renderOption={(option) => {
                      const project = projectById.get(option.id);
                      return (
                        <>
                          <span
                            className="size-3 shrink-0 rounded-sm"
                            style={{ backgroundColor: project?.color ?? "var(--project-none)" }}
                          />
                          <span className="truncate">{option.label}</span>
                        </>
                      );
                    }}
                  />
                </div>

                {setupFields.map((field) => (
                  <div key={field.key} className="space-y-1.5">
                    <Label
                      htmlFor={`inspector-field-${field.key}`}
                      className="text-xs font-medium text-muted-foreground"
                    >
                      {field.label}
                    </Label>
                    {field.type === "select" && field.options ? (
                      <Select
                        value={effectiveSetupValues[field.key] ?? ""}
                        disabled={hasCustomInstructions}
                        onValueChange={(value) =>
                          setSetupValueOverrides((prev) => ({ ...prev, [field.key]: value }))
                        }
                      >
                        <SelectTrigger
                          id={`inspector-field-${field.key}`}
                          className="h-9 w-full bg-background text-sm"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {field.options.map((opt) => (
                            <SelectItem key={opt.value} value={opt.value}>
                              {opt.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <Input
                        id={`inspector-field-${field.key}`}
                        value={effectiveSetupValues[field.key] ?? ""}
                        disabled={hasCustomInstructions}
                        placeholder={field.placeholder}
                        onChange={(event) =>
                          setSetupValueOverrides((prev) => ({
                            ...prev,
                            [field.key]: event.target.value,
                          }))
                        }
                        className="h-9 bg-background text-sm"
                      />
                    )}
                    {field.hint ? (
                      <p className="text-xs text-muted-foreground">{field.hint}</p>
                    ) : null}
                  </div>
                ))}
                {hasCustomInstructions && setupFields.length > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    Instructions were edited directly. Reset instructions to re-enable setup fields.
                  </p>
                ) : null}
              </section>
            ) : null}

            {/* Required connections with service logos and direct connect action */}
            {!justInstalled && resolvedConnections.length > 0 ? (
              <section className="space-y-2 border-t border-border/70 pt-4">
                <p className="text-xs font-medium text-muted-foreground">Required connections</p>
                <div className="flex flex-col gap-2">
                  {resolvedConnections.map((conn) => {
                    const label = formatServiceLabel(conn.service);
                    return conn.status === "connected" ? (
                      <div
                        key={conn.service}
                        data-testid={`required-connection-${conn.service}`}
                        className="flex items-center justify-between gap-2.5 rounded-md border border-border bg-muted/20 px-3 py-2 text-xs text-foreground"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <AppLogo
                            name={label}
                            brandKey={conn.service}
                            size={20}
                            compact
                            className="rounded-sm"
                          />
                          <span className="truncate font-medium">{label}</span>
                          {conn.accountLabel ? (
                            <span className="truncate text-muted-foreground">
                              · {conn.accountLabel}
                            </span>
                          ) : null}
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-1 text-success">
                          <CheckCircle2 className="size-3.5" aria-hidden="true" />
                          <span className="sr-only">Connected</span>
                        </span>
                      </div>
                    ) : (
                      <div
                        key={conn.service}
                        data-testid={`required-connection-${conn.service}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-warning"
                      >
                        <span className="flex min-w-0 items-center gap-2 font-medium">
                          <AppLogo
                            name={label}
                            brandKey={conn.service}
                            size={20}
                            compact
                            className="rounded-sm"
                          />
                          <span className="truncate">{label} is not connected yet</span>
                        </span>
                        {onConnectService ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 shrink-0 border-warning/40 bg-background px-2.5 text-xs text-foreground"
                            onClick={() => {
                              setConnectedServices((prev) => ({ ...prev, [conn.service]: true }));
                              onConnectService(conn.service);
                            }}
                          >
                            <Plug className="size-3" aria-hidden="true" />
                            Connect {label}
                          </Button>
                        ) : (
                          <Button
                            asChild
                            size="sm"
                            variant="outline"
                            className="h-7 shrink-0 border-warning/40 bg-background px-2.5 text-xs text-foreground"
                          >
                            <Link to={connectHrefForService(conn.service)}>
                              <Plug className="size-3" aria-hidden="true" />
                              Connect {label}
                            </Link>
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : null}

            {/* Inline install error */}
            {installError ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-danger-surface px-3 py-2 text-xs text-destructive"
              >
                <span>{installError}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  disabled={installing}
                  onClick={() => void handleConfirmInstall(hasMissingConnections)}
                >
                  Retry
                </Button>
              </div>
            ) : null}
          </div>

          {/* Right column: Instructions markdown editor */}
          <section className="flex min-w-0 flex-col gap-2 md:col-span-3 md:pr-4">
            <div className="flex items-center justify-between gap-2">
              <Label className="text-xs font-medium text-muted-foreground">Instructions</Label>
              {hasCustomInstructions ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    setEditedInstructions(null);
                    if (installError === "Instructions cannot be empty.") {
                      setInstallError(null);
                    }
                  }}
                >
                  Reset instructions
                </Button>
              ) : null}
            </div>
            {detailLoading && !resolvedDetail ? (
              <div className="flex flex-1 items-center gap-2 rounded-md border border-border bg-card px-4 py-6 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                Loading template instructions…
              </div>
            ) : detailError && !resolvedDetail ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-4 py-4 text-xs text-destructive"
              >
                <span>{detailError}</span>
                {onRetryDetail ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    onClick={onRetryDetail}
                  >
                    Retry
                  </Button>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-1 flex-col gap-1.5">
                <div
                  className="min-h-64 flex-1 overflow-y-auto rounded-md border border-border bg-card px-3.5 py-2.5 focus-within:border-ring md:min-h-96"
                  onClick={(event) => {
                    if (event.target === event.currentTarget) editorRef.current?.focus();
                  }}
                >
                  <MarkdownEditor
                    ref={editorRef}
                    bordered={false}
                    ariaLabel="Instructions"
                    value={editorValue}
                    onChange={(next) => {
                      setEditedInstructions(next === baseInstructions ? null : next);
                      if (next.trim().length > 0 && installError === "Instructions cannot be empty.") {
                        setInstallError(null);
                      }
                    }}
                    placeholder="What should the agent do each time?"
                    contentClassName="text-sm leading-6"
                  />
                </div>
                {instructionsEmpty ? (
                  <p role="alert" className="text-xs text-destructive">
                    Instructions cannot be empty.
                  </p>
                ) : null}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* Shared aligned footer per DESIGN.md */}
      {!justInstalled ? (
        <footer className="flex items-center justify-between gap-3 border-t border-border bg-background px-6 py-3.5">
          {onCancel ? (
            <Button type="button" variant="ghost" size="sm" disabled={installing} onClick={onCancel}>
              Cancel
            </Button>
          ) : (
            <span />
          )}
          <Button
            type="button"
            size="sm"
            variant={existingRoutine ? "outline" : "default"}
            disabled={installing}
            onClick={() => void handleConfirmInstall(hasMissingConnections)}
          >
            {installing ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Repeat className="size-3.5" aria-hidden="true" />
            )}
            {existingRoutine
              ? "Install another copy"
              : hasMissingConnections
                ? "Install paused"
                : "Install routine"}
          </Button>
        </footer>
      ) : null}
    </div>
  );
}
