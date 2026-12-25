import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  CalendarClock,
  Check,
  CheckCircle2,
  Code2,
  Eye,
  Loader2,
  Play,
  Plug,
  Repeat,
  SlidersHorizontal,
} from "lucide-react";
import type {
  InstallRoutineTemplateInput,
  InstallRoutineTemplateResult,
  RoutineTemplateDetail,
  RoutineTemplateSummary,
} from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import { MarkdownBody } from "@/components/MarkdownBody";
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
import { cn } from "@/lib/utils";
import { TemplateIcon } from "./TemplateIcon";
import {
  buildAppsConnectHref,
  buildInitialSetupValues,
  buildSchedulePresetsForTemplate,
  formatCategoryLabel,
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

/** Detail drawer body (or standalone panel for component stories) for inspecting and installing a template. */
export function RoutineTemplateInspectorBody({
  template,
  detail: detailProp,
  detailLoading = false,
  detailError = null,
  onRetryDetail,
  agents = [],
  projects = [],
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

  const { presets, defaultPresetId } = useMemo(
    () => buildSchedulePresetsForTemplate(template.defaultSchedule, template.defaultCadenceLabel),
    [template.defaultSchedule, template.defaultCadenceLabel],
  );

  const [activeTab, setActiveTab] = useState<"instructions" | "sample">("instructions");
  const [showRaw, setShowRaw] = useState(false);
  const [connectedServices, setConnectedServices] = useState<Record<string, boolean>>({});
  const [justInstalled, setJustInstalled] = useState<InstallRoutineTemplateResult | null>(null);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  const [title, setTitle] = useState(template.name);
  const [agentId, setAgentId] = useState<string>(
    template.suggestedAgent?.id ?? agents[0]?.id ?? "__unassigned__",
  );
  const [projectId, setProjectId] = useState<string>("__none__");
  const [cadenceId, setCadenceId] = useState(defaultPresetId);
  const [showMoreOptions, setShowMoreOptions] = useState(false);
  const [setupValueOverrides, setSetupValueOverrides] = useState<Record<string, string>>({});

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
      });
    }
    return list;
  }, [agents, template.suggestedAgent]);

  const selectedAgent = useMemo(() => {
    if (agentId === "__unassigned__") return null;
    return (
      agentChoices.find((agent) => agent.id === agentId) ??
      (template.suggestedAgent && template.suggestedAgent.id === agentId
        ? {
            id: template.suggestedAgent.id,
            name: template.suggestedAgent.name,
            title: template.suggestedAgent.title,
            icon: template.suggestedAgent.icon,
            avatarUrl: template.suggestedAgent.avatarUrl,
          }
        : null)
    );
  }, [agentChoices, agentId, template.suggestedAgent]);

  const existingRoutine = template.installedRoutines[0] ?? null;

  const renderedMarkdown = useMemo(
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

  const rawMarkdown = resolvedDetail?.rawMarkdown ?? renderedMarkdown;

  async function handleConfirmInstall(paused: boolean) {
    if (installing) return;
    setInstalling(true);
    setInstallError(null);
    try {
      const payload: InstallRoutineTemplateInput = {
        title: title.trim() || template.name,
        assigneeAgentId: agentId && agentId !== "__unassigned__" ? agentId : null,
        projectId: projectId === "__none__" ? null : projectId,
        schedule: selectedCadence.schedule,
        timezone,
        setupValues: effectiveSetupValues,
        startPaused: paused,
      };
      const result = await onInstall(payload);
      setJustInstalled(result);
    } catch (cause) {
      setInstallError(
        cause instanceof Error
          ? cause.message
          : "Could not install this routine. Your settings are still here — try again.",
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
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      {/* Scrollable body */}
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-5">
        {/* Header */}
        <div className="space-y-2.5">
          <div className="flex items-start gap-3 pr-6">
            <TemplateIcon icon={template.icon} />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-foreground">{template.name}</h2>
                {(template.alreadyInstalled || existingRoutine) && !justInstalled ? (
                  <Badge variant="secondary" className="gap-1 text-xs">
                    <Check className="size-3 text-success" aria-hidden="true" />
                    Installed
                  </Badge>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">
                {formatCategoryLabel(template.category)} · {selectedCadence.label}
              </p>
            </div>
          </div>
          <p className="text-sm leading-5 text-muted-foreground">{template.tagline}</p>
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
                  <span className="font-medium text-foreground">{justInstalled.routine.title}</span>{" "}
                  {selectedAgent
                    ? `runs ${justInstalled.cadenceLabel.toLowerCase()} with ${selectedAgent.name}.`
                    : `is saved as an unassigned draft (${justInstalled.cadenceLabel.toLowerCase()} once assigned).`}{" "}
                  It is now your own copy — edit the instructions, triggers, or schedule anytime.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {renderRoutineLink(justInstalled.routine.id, "Open & edit routine", {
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

        {/* Setup & readiness card */}
        {!justInstalled ? (
          <section className="space-y-3 rounded-lg border border-border bg-muted/25 p-3.5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="inspector-agent" className="text-xs text-muted-foreground">
                  Runs as
                </Label>
                <Select value={agentId} onValueChange={setAgentId}>
                  <SelectTrigger id="inspector-agent" className="h-8 w-full bg-background text-xs">
                    <SelectValue placeholder="Choose an agent" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__unassigned__">Unassigned (draft)</SelectItem>
                    {agentChoices.map((agent) => (
                      <SelectItem key={agent.id} value={agent.id}>
                        {agent.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1">
                <Label htmlFor="inspector-schedule" className="text-xs text-muted-foreground">
                  Schedule ({formatTimezoneShort(timezone)})
                </Label>
                <Select value={cadenceId} onValueChange={setCadenceId}>
                  <SelectTrigger id="inspector-schedule" className="h-8 w-full bg-background text-xs">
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

              {setupFields.map((field) => (
                <div key={field.key} className="space-y-1 sm:col-span-2">
                  <Label
                    htmlFor={`inspector-field-${field.key}`}
                    className="text-xs text-muted-foreground"
                  >
                    {field.label}
                  </Label>
                  {field.type === "select" && field.options ? (
                    <Select
                      value={effectiveSetupValues[field.key] ?? ""}
                      onValueChange={(value) =>
                        setSetupValueOverrides((prev) => ({ ...prev, [field.key]: value }))
                      }
                    >
                      <SelectTrigger
                        id={`inspector-field-${field.key}`}
                        className="h-8 w-full bg-background text-xs"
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
                      placeholder={field.placeholder}
                      onChange={(event) =>
                        setSetupValueOverrides((prev) => ({
                          ...prev,
                          [field.key]: event.target.value,
                        }))
                      }
                      className="h-8 bg-background text-xs"
                    />
                  )}
                  {field.hint ? (
                    <p className="text-xs text-muted-foreground">{field.hint}</p>
                  ) : null}
                </div>
              ))}
            </div>

            {/* Quiet disclosure for title/project */}
            <div>
              <button
                type="button"
                onClick={() => setShowMoreOptions((prev) => !prev)}
                className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                <SlidersHorizontal className="size-3" aria-hidden="true" />
                {showMoreOptions ? "Hide name & project" : "Rename or pick project"}
              </button>
              {showMoreOptions ? (
                <div className="mt-2.5 grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="inspector-title" className="text-xs text-muted-foreground">
                      Routine name
                    </Label>
                    <Input
                      id="inspector-title"
                      value={title}
                      onChange={(event) => setTitle(event.target.value)}
                      className="h-8 bg-background text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="inspector-project" className="text-xs text-muted-foreground">
                      Project
                    </Label>
                    <Select value={projectId} onValueChange={setProjectId}>
                      <SelectTrigger id="inspector-project" className="h-8 w-full bg-background text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">No project</SelectItem>
                        {projects.map((project) => (
                          <SelectItem key={project.id} value={project.id}>
                            {project.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              ) : null}
            </div>

            {/* Connections readiness */}
            {resolvedConnections.length > 0 ? (
              <div className="space-y-2 border-t border-border/70 pt-3">
                <p className="text-xs font-medium text-muted-foreground">Required connections</p>
                <div className="flex flex-wrap items-center gap-2">
                  {resolvedConnections.map((conn) => {
                    const label = formatServiceLabel(conn.service);
                    return conn.status === "connected" ? (
                      <span
                        key={conn.service}
                        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground"
                      >
                        <CheckCircle2 className="size-3.5 text-success" aria-hidden="true" />
                        <span>{label}</span>
                        {conn.accountLabel ? (
                          <span className="text-muted-foreground">· {conn.accountLabel}</span>
                        ) : null}
                      </span>
                    ) : (
                      <div
                        key={conn.service}
                        className="flex w-full flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-warning"
                      >
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <AlertTriangle className="size-3.5" aria-hidden="true" />
                          {label} is not connected yet
                        </span>
                        {onConnectService ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 border-warning/40 bg-background px-2.5 text-xs text-foreground"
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
                            className="h-7 border-warning/40 bg-background px-2.5 text-xs text-foreground"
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
              </div>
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
          </section>
        ) : null}

        {/* Instructions / Sample output tabs */}
        <section className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="tablist"
              aria-label="Routine preview"
              className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 p-0.5 text-xs"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "instructions"}
                onClick={() => setActiveTab("instructions")}
                className={cn(
                  "rounded px-2.5 py-1 transition-colors",
                  activeTab === "instructions"
                    ? "bg-selected font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Instructions
              </button>
              {resolvedDetail?.sampleOutput ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "sample"}
                  onClick={() => setActiveTab("sample")}
                  className={cn(
                    "rounded px-2.5 py-1 transition-colors",
                    activeTab === "sample"
                      ? "bg-selected font-medium text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  Sample output
                </button>
              ) : null}
            </div>

            {activeTab === "instructions" && resolvedDetail ? (
              <button
                type="button"
                onClick={() => setShowRaw((prev) => !prev)}
                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              >
                {showRaw ? (
                  <>
                    <Eye className="size-3.5" aria-hidden="true" />
                    Formatted
                  </>
                ) : (
                  <>
                    <Code2 className="size-3.5" aria-hidden="true" />
                    Raw Markdown
                  </>
                )}
              </button>
            ) : null}
          </div>

          <div className="rounded-lg border border-border bg-card p-4">
            {detailLoading && !resolvedDetail ? (
              <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                Loading template instructions…
              </div>
            ) : detailError && !resolvedDetail ? (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs text-destructive">
                <span>{detailError}</span>
                {onRetryDetail ? (
                  <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={onRetryDetail}>
                    Retry
                  </Button>
                ) : null}
              </div>
            ) : activeTab === "instructions" ? (
              showRaw ? (
                <pre
                  data-testid="template-inspector-raw-markdown"
                  className="overflow-x-auto whitespace-pre-wrap font-mono text-xs leading-5 text-foreground"
                >
                  {rawMarkdown}
                </pre>
              ) : (
                <MarkdownBody className="text-sm">{renderedMarkdown}</MarkdownBody>
              )
            ) : (
              <div className="space-y-2.5">
                {selectedAgent ? (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <AgentAvatar agent={selectedAgent} name={selectedAgent.name} size={20} />
                    <span className="font-medium text-foreground">{selectedAgent.name}</span>
                    <span>· Example message delivered to chat</span>
                  </div>
                ) : null}
                <div className="rounded-md border border-border/70 bg-muted/25 p-3">
                  <MarkdownBody className="text-sm">
                    {resolvedDetail?.sampleOutput ?? ""}
                  </MarkdownBody>
                </div>
              </div>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            Starting template — installing creates an independent copy in your routines that you can freely edit.
          </p>
        </section>
      </div>

      {/* Shared aligned footer per DESIGN.md */}
      {!justInstalled ? (
        <footer className="flex items-center justify-between gap-3 border-t border-border bg-background px-5 py-3.5">
          {onCancel ? (
            <Button type="button" variant="ghost" size="sm" disabled={installing} onClick={onCancel}>
              Cancel
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">Editable after install</span>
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
