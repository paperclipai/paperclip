import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileText,
  Loader2,
  Plug,
  Repeat,
  RotateCcw,
  SlidersHorizontal,
} from "lucide-react";
import type {
  AcceptRoutineTemplateOfferInput,
  RecommendRoutineTemplateInteraction,
  RoutineTemplateConnectionStatus,
  RoutineTemplateInstalledCopy,
} from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import { MarkdownBody } from "@/components/MarkdownBody";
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
import { ChatRecordCardShell } from "@/components/task-chat/ChatRecordTable";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { TemplateIcon } from "./TemplateIcon";
import {
  buildAppsConnectHref,
  buildInitialSetupValues,
  buildSchedulePresetsForTemplate,
  estimateReadMinutesFromMarkdown,
  formatReadMinutes,
  formatServiceLabel,
  formatTimezoneShort,
  localTimeZone,
  renderTemplateInstructions,
  resolveRequiredConnections,
  type RoutineTemplateAgentOption,
  type RoutineTemplateProjectOption,
} from "./routine-template-helpers";

export interface RoutineTemplateOfferAcceptedSummary {
  routineId: string;
  routineTitle: string;
  cadenceLabel: string;
  status: "active" | "paused";
}

export interface RoutineTemplateOfferCardProps {
  interaction: RecommendRoutineTemplateInteraction;
  recommendingAgent?: RoutineTemplateAgentOption | null;
  agents?: readonly RoutineTemplateAgentOption[];
  projects?: readonly RoutineTemplateProjectOption[];
  /** Live connection statuses from the template catalog; when omitted for templates with requiredConnections, status is treated as unknown. */
  connections?: readonly RoutineTemplateConnectionStatus[];
  /** True while live connection status for this template is still loading. */
  connectionsLoading?: boolean;
  /** True when live connection status failed to load. */
  connectionsError?: boolean;
  /** Unrendered template instructions (with `{{placeholders}}`) from live catalog detail as fallback for older offers. */
  detailInstructions?: string | null;
  /** Existing company routines installed from this template (duplicate guard). */
  installedRoutines?: readonly RoutineTemplateInstalledCopy[];
  defaultInspectOpen?: boolean;
  defaultCustomizeOpen?: boolean;
  initialError?: string | null;
  onAccept?: (
    input: AcceptRoutineTemplateOfferInput,
  ) => Promise<RoutineTemplateOfferAcceptedSummary | void> | RoutineTemplateOfferAcceptedSummary | void;
  onDecline?: () => Promise<void> | void;
  onUndoDecline?: () => Promise<void> | void;
  /** Optional interactive handler for previews/tests; defaults to `<Link to="/apps">`. */
  onConnectService?: (service: string) => void;
  connectHrefForService?: (service: string) => string;
  /** Optional navigation callback for previews/tests; defaults to `<Link to="/routines/:id">`. */
  onOpenRoutine?: (routineId: string) => void;
  routineHref?: (routineId: string) => string;
}

function deriveCardStatus(
  interaction: RecommendRoutineTemplateInteraction,
): "pending" | "accepted" | "declined" | "closed" {
  if (interaction.status === "accepted" || interaction.result?.decision === "accepted") {
    return "accepted";
  }
  if (interaction.status === "rejected" || interaction.result?.decision === "declined") {
    return "declined";
  }
  if (interaction.status === "pending") {
    return "pending";
  }
  return "closed";
}

function deriveInstalledSummary(
  interaction: RecommendRoutineTemplateInteraction,
): RoutineTemplateOfferAcceptedSummary | null {
  const result = interaction.result;
  if (!result || result.decision !== "accepted" || !result.routineId) return null;
  return {
    routineId: result.routineId,
    routineTitle: result.routineTitle ?? interaction.payload.recommendedTitle,
    cadenceLabel: result.cadenceLabel ?? interaction.payload.cadenceLabel,
    status: result.startPaused ? "paused" : "active",
  };
}

export function RoutineTemplateOfferCard({
  interaction,
  recommendingAgent,
  agents = [],
  projects = [],
  connections: connectionsProp,
  connectionsLoading = false,
  connectionsError = false,
  detailInstructions = null,
  installedRoutines = [],
  defaultInspectOpen = false,
  defaultCustomizeOpen = false,
  initialError = null,
  onAccept,
  onDecline,
  onUndoDecline,
  onConnectService,
  connectHrefForService = buildAppsConnectHref,
  onOpenRoutine,
  routineHref = (routineId) => `/routines/${routineId}`,
}: RoutineTemplateOfferCardProps) {
  const { payload } = interaction;

  const { presets, defaultPresetId } = useMemo(
    () => buildSchedulePresetsForTemplate(payload.schedule, payload.cadenceLabel),
    [payload.schedule, payload.cadenceLabel],
  );

  const serverStatus = deriveCardStatus(interaction);
  const serverInstalled = deriveInstalledSummary(interaction);

  const [localStatus, setLocalStatus] = useState<
    "pending" | "accepted" | "declined" | "closed" | null
  >(null);
  const [localInstalled, setLocalInstalled] =
    useState<RoutineTemplateOfferAcceptedSummary | null>(null);
  const [inspectOpen, setInspectOpen] = useState(defaultInspectOpen);
  const [inspectTab, setInspectTab] = useState<"instructions" | "sample">("instructions");
  const [customizeOpen, setCustomizeOpen] = useState(defaultCustomizeOpen);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError);
  const [failedAction, setFailedAction] = useState<
    | { kind: "install"; startPaused: boolean }
    | { kind: "decline" }
    | { kind: "undo" }
    | null
  >(initialError ? { kind: "install", startPaused: false } : null);
  const [connectedServices, setConnectedServices] = useState<Record<string, boolean>>({});

  // Clear local optimistic overrides whenever the server-backed interaction status updates.
  useEffect(() => {
    setLocalStatus(null);
    if (serverInstalled) {
      setLocalInstalled(null);
    }
  }, [interaction.status, interaction.result?.decision, interaction.result?.routineId, serverInstalled]);

  const effectiveStatus = localStatus ?? serverStatus;
  const installedResult = localInstalled ?? serverInstalled;

  // Editable draft values pre-filled from the bot's recommendation
  const [title, setTitle] = useState(payload.recommendedTitle || payload.templateName);
  const [agentId, setAgentId] = useState<string>(
    payload.assigneeAgentId ?? agents[0]?.id ?? "__unassigned__",
  );
  const [projectId, setProjectId] = useState<string>(payload.projectId ?? "__none__");
  const [cadenceId, setCadenceId] = useState(defaultPresetId);
  const [setupValues, setSetupValues] = useState<Record<string, string>>(() =>
    buildInitialSetupValues(payload.setupFields, payload.setupValues),
  );

  const connectionsUnknown =
    connectionsProp === undefined && payload.requiredConnections.length > 0;

  const baseConnections: RoutineTemplateConnectionStatus[] = useMemo(() => {
    if (connectionsProp) return [...connectionsProp];
    return [];
  }, [connectionsProp]);

  const resolvedConnections = useMemo(
    () => resolveRequiredConnections(baseConnections, connectedServices),
    [baseConnections, connectedServices],
  );
  const missingConnections = useMemo(
    () => resolvedConnections.filter((conn) => conn.status === "missing"),
    [resolvedConnections],
  );
  const hasMissingConnections = missingConnections.length > 0;
  const shouldStartPaused = hasMissingConnections || connectionsUnknown;

  const agentChoices = useMemo(() => {
    const list = [...agents];
    if (
      payload.assigneeAgentId &&
      payload.assigneeAgentName &&
      !list.some((agent) => agent.id === payload.assigneeAgentId)
    ) {
      list.unshift({
        id: payload.assigneeAgentId,
        name: payload.assigneeAgentName,
      });
    }
    return list;
  }, [agents, payload.assigneeAgentId, payload.assigneeAgentName]);

  const projectChoices = useMemo(() => {
    const list = [...projects];
    if (
      payload.projectId &&
      payload.projectName &&
      !list.some((project) => project.id === payload.projectId)
    ) {
      list.unshift({
        id: payload.projectId,
        name: payload.projectName,
      });
    }
    return list;
  }, [projects, payload.projectId, payload.projectName]);

  const selectedAgent = useMemo(() => {
    const match = agentChoices.find((agent) => agent.id === agentId);
    if (match) return match;
    if (agentId !== "__unassigned__" && payload.assigneeAgentName) {
      return { id: agentId, name: payload.assigneeAgentName };
    }
    return null;
  }, [agentChoices, agentId, payload.assigneeAgentName]);

  const presenterAgent = useMemo<RoutineTemplateAgentOption>(() => {
    if (recommendingAgent) return recommendingAgent;
    if (interaction.createdByAgentId) {
      const fromList = agentChoices.find((a) => a.id === interaction.createdByAgentId);
      if (fromList) return fromList;
    }
    if (payload.assigneeAgentName) {
      return {
        id: interaction.createdByAgentId ?? payload.assigneeAgentId ?? "agent",
        name: payload.assigneeAgentName,
      };
    }
    return { id: interaction.createdByAgentId ?? "agent", name: "Your agent" };
  }, [
    recommendingAgent,
    interaction.createdByAgentId,
    agentChoices,
    payload.assigneeAgentId,
    payload.assigneeAgentName,
  ]);

  const selectedCadence = useMemo(
    () =>
      presets.find((preset) => preset.id === cadenceId) ??
      presets[0] ?? {
        id: cadenceId,
        label: payload.cadenceLabel,
        schedule: payload.schedule,
      },
    [presets, cadenceId, payload.cadenceLabel, payload.schedule],
  );

  const timezone = payload.timezone || localTimeZone();

  const payloadInstructionTemplate =
    "instructionTemplate" in payload &&
    typeof payload.instructionTemplate === "string" &&
    payload.instructionTemplate.length > 0
      ? payload.instructionTemplate
      : null;

  const instructionTemplateSource = payload.customized
    ? (payloadInstructionTemplate ?? payload.instructions)
    : (payloadInstructionTemplate ??
        (detailInstructions && detailInstructions.length > 0 ? detailInstructions : null) ??
        payload.instructions);

  const renderedInstructions = useMemo(
    () => renderTemplateInstructions(instructionTemplateSource, setupValues, payload.setupFields),
    [instructionTemplateSource, setupValues, payload.setupFields],
  );

  const readTimeLabel = useMemo(
    () => formatReadMinutes(estimateReadMinutesFromMarkdown(renderedInstructions)),
    [renderedInstructions],
  );

  const existingRoutine = installedRoutines[0] ?? null;
  const alreadyInstalled = Boolean(existingRoutine);

  async function handleInstall(startPaused = false) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setFailedAction(null);
    try {
      const input: AcceptRoutineTemplateOfferInput = {
        title: title.trim() || payload.recommendedTitle || payload.templateName,
        assigneeAgentId: agentId && agentId !== "__unassigned__" ? agentId : null,
        projectId: projectId === "__none__" ? null : projectId,
        schedule: selectedCadence.schedule,
        timezone,
        setupValues,
        startPaused,
      };
      const result = await onAccept?.(input);
      setLocalInstalled(
        result ?? {
          routineId: `routine-${payload.templateSlug}-copy`,
          routineTitle: input.title ?? payload.recommendedTitle,
          cadenceLabel: selectedCadence.label,
          status: startPaused ? "paused" : "active",
        },
      );
      setLocalStatus("accepted");
    } catch (cause) {
      setFailedAction({ kind: "install", startPaused });
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not install this routine. Your settings are still here — try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleDecline() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setFailedAction(null);
    try {
      await onDecline?.();
      setLocalStatus("declined");
    } catch (cause) {
      setFailedAction({ kind: "decline" });
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not dismiss this recommendation — try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleUndoDecline() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setFailedAction(null);
    try {
      await onUndoDecline?.();
      setLocalStatus("pending");
    } catch (cause) {
      setFailedAction({ kind: "undo" });
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not restore this recommendation — try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  function handleRetry() {
    if (failedAction?.kind === "decline") {
      void handleDecline();
      return;
    }
    if (failedAction?.kind === "undo") {
      void handleUndoDecline();
      return;
    }
    const startPaused = failedAction?.kind === "install" ? failedAction.startPaused : shouldStartPaused;
    void handleInstall(startPaused);
  }

  function handleConnect(service: string) {
    setConnectedServices((prev) => ({ ...prev, [service]: true }));
    onConnectService?.(service);
  }

  function renderRoutineTextLink(routineId: string, label: string, className: string) {
    if (onOpenRoutine) {
      return (
        <button type="button" onClick={() => onOpenRoutine(routineId)} className={className}>
          {label}
        </button>
      );
    }
    return (
      <Link to={routineHref(routineId)} className={className}>
        {label}
      </Link>
    );
  }

  if (effectiveStatus === "closed") {
    return null;
  }

  // Accepted — collapses to one calm line matching RoutineSuggestionCard & AutomationProposalCard.
  if (effectiveStatus === "accepted") {
    const routineId = installedResult?.routineId ?? null;
    const routineTitle = installedResult?.routineTitle ?? title;
    const cadence = installedResult?.cadenceLabel ?? selectedCadence.label;
    const isPaused = installedResult?.status === "paused";

    return (
      <div
        id={`interaction-${interaction.id}`}
        data-testid="routine-template-offer-accepted"
        className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border/70 bg-muted/30 px-3.5 py-2.5 text-sm text-muted-foreground"
      >
        <CheckCircle2 aria-hidden="true" className="size-4 shrink-0 text-success" />
        <span className="min-w-0">
          {isPaused ? "Routine installed (paused): " : "Routine installed: "}
          {routineId ? (
            renderRoutineTextLink(
              routineId,
              routineTitle,
              "font-medium text-foreground underline-offset-4 hover:underline",
            )
          ) : (
            <span className="font-medium text-foreground">{routineTitle}</span>
          )}
          {" · "}
          {cadence}
        </span>
        {routineId ? (
          onOpenRoutine ? (
            <button
              type="button"
              onClick={() => onOpenRoutine(routineId)}
              className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-foreground underline-offset-4 hover:underline"
            >
              Open &amp; edit
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </button>
          ) : (
            <Link
              to={routineHref(routineId)}
              className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-foreground underline-offset-4 hover:underline"
            >
              Open &amp; edit
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </Link>
          )
        ) : null}
      </div>
    );
  }

  // Declined — quiet muted line with painless Undo.
  if (effectiveStatus === "declined") {
    return (
      <div
        id={`interaction-${interaction.id}`}
        data-testid="routine-template-offer-declined"
        className="flex min-w-0 flex-col gap-1.5 text-sm text-muted-foreground"
      >
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <span>
            Skipped routine recommendation: <span className="text-foreground/80">{title}</span>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => void handleUndoDecline()}
          >
            {busy ? (
              <Loader2 className="size-3 animate-spin" aria-hidden="true" />
            ) : (
              <RotateCcw className="size-3" aria-hidden="true" />
            )}
            Undo
          </Button>
        </div>
        {error ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
          >
            <span>{error}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              className="h-6 px-2 text-xs text-destructive hover:text-destructive"
              onClick={() => void handleRetry()}
            >
              Retry
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div id={`interaction-${interaction.id}`} className="w-full">
      <ChatRecordCardShell
        testId="routine-template-offer-card"
        ariaLabel={`Recommended routine template: ${title}`}
        className="rounded-lg border border-border bg-card"
      >
        {/* Header: Recommending agent + cadence */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <AgentAvatar agent={presenterAgent} name={presenterAgent.name} size={20} />
            <span className="truncate text-xs font-medium text-muted-foreground">
              <span className="text-foreground">{presenterAgent.name}</span> recommended a routine
            </span>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <CalendarClock className="size-3.5" aria-hidden="true" />
            {selectedCadence.label}
          </span>
        </div>

        {/* Main body */}
        <div className="space-y-3.5 px-4 py-3.5">
          {/* Template identity + concise outcome */}
          <div className="flex items-start gap-3">
            <TemplateIcon icon={payload.icon} />
            <div className="min-w-0 flex-1 space-y-1">
              <h3 className="text-sm font-semibold text-foreground">{title}</h3>
              <p className="text-sm leading-5 text-muted-foreground">
                {payload.templateTagline}
              </p>
            </div>
          </div>

          {/* Recommending agent's contextual rationale when distinct from tagline */}
          {payload.reason && payload.reason.trim() !== payload.templateTagline.trim() ? (
            <p className="text-xs leading-5 text-muted-foreground">{payload.reason}</p>
          ) : null}

          {/* Already installed notice (prevents accidental duplicate, still allows second copy) */}
          {alreadyInstalled && existingRoutine ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
              <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
                <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />
                <span>
                  You already have{" "}
                  {renderRoutineTextLink(
                    existingRoutine.id,
                    existingRoutine.title,
                    "font-medium text-foreground underline-offset-4 hover:underline",
                  )}
                  {existingRoutine.status === "paused" ? " (paused)" : ""}
                </span>
              </div>
              {onOpenRoutine ? (
                <button
                  type="button"
                  onClick={() => onOpenRoutine(existingRoutine.id)}
                  className="inline-flex shrink-0 items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline"
                >
                  Open existing
                  <ArrowUpRight className="size-3" aria-hidden="true" />
                </button>
              ) : (
                <Link
                  to={routineHref(existingRoutine.id)}
                  className="inline-flex shrink-0 items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline"
                >
                  Open existing
                  <ArrowUpRight className="size-3" aria-hidden="true" />
                </Link>
              )}
            </div>
          ) : null}

          {/* Compact summary metadata strip */}
          <dl className="grid grid-cols-1 gap-2 rounded-md border border-border/70 bg-muted/30 px-3 py-2.5 text-xs sm:grid-cols-3 sm:gap-3">
            <div className="min-w-0 space-y-0.5">
              <dt className="text-muted-foreground">Runs as</dt>
              <dd className="flex items-center gap-1.5 font-medium text-foreground">
                {selectedAgent ? (
                  <>
                    <AgentAvatar agent={selectedAgent} name={selectedAgent.name} size={16} />
                    <span className="truncate">{selectedAgent.name}</span>
                  </>
                ) : (
                  <span className="truncate text-muted-foreground">Unassigned</span>
                )}
              </dd>
            </div>
            <div className="min-w-0 space-y-0.5">
              <dt className="text-muted-foreground">Schedule</dt>
              <dd className="truncate font-medium text-foreground">
                {selectedCadence.label}
                <span className="font-normal text-muted-foreground">
                  {" "}· {formatTimezoneShort(timezone)}
                </span>
              </dd>
            </div>
            <div className="min-w-0 space-y-0.5">
              <dt className="text-muted-foreground">Connections</dt>
              <dd className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                {connectionsUnknown ? (
                  <span
                    data-testid="routine-template-connections-unknown"
                    data-connection-state={
                      connectionsLoading ? "loading" : connectionsError ? "error" : "unknown"
                    }
                    className="inline-flex items-center gap-1 font-normal text-muted-foreground"
                  >
                    {connectionsLoading ? (
                      <>
                        <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                        <span>Checking connections…</span>
                      </>
                    ) : (
                      <span>Connection status unavailable</span>
                    )}
                  </span>
                ) : resolvedConnections.length === 0 ? (
                  <span className="inline-flex items-center gap-1 text-success">
                    <Check className="size-3.5" aria-hidden="true" />
                    Paperclip only
                  </span>
                ) : (
                  resolvedConnections.map((conn) => {
                    const label = formatServiceLabel(conn.service);
                    return (
                      <span
                        key={conn.service}
                        className={cn(
                          "inline-flex items-center gap-1",
                          conn.status === "connected" ? "text-foreground" : "text-warning",
                        )}
                      >
                        {conn.status === "connected" ? (
                          <Check className="size-3 text-success" aria-hidden="true" />
                        ) : (
                          <AlertTriangle className="size-3 text-warning" aria-hidden="true" />
                        )}
                        <span>
                          {label}
                          {conn.accountLabel ? ` (${conn.accountLabel})` : ""}
                        </span>
                      </span>
                    );
                  })
                )}
              </dd>
            </div>
          </dl>

          {/* Missing connection prerequisite callout */}
          {hasMissingConnections ? (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-warning/30 bg-warning-surface px-3 py-2.5 text-xs text-warning"
            >
              <div className="flex min-w-0 items-start gap-2">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <p className="leading-4">
                  Needs{" "}
                  <span className="font-semibold">
                    {missingConnections.map((c) => formatServiceLabel(c.service)).join(" and ")}
                  </span>{" "}
                  before its first run. Connect now, or install paused to review and edit first.
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {missingConnections.map((conn) => {
                  const label = formatServiceLabel(conn.service);
                  return onConnectService ? (
                    <Button
                      key={conn.service}
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 border-warning/40 bg-background/80 px-2.5 text-xs text-foreground hover:bg-background"
                      onClick={() => handleConnect(conn.service)}
                    >
                      <Plug className="size-3" aria-hidden="true" />
                      Connect {label}
                    </Button>
                  ) : (
                    <Button
                      key={conn.service}
                      asChild
                      size="sm"
                      variant="outline"
                      className="h-7 border-warning/40 bg-background/80 px-2.5 text-xs text-foreground hover:bg-background"
                    >
                      <Link to={connectHrefForService(conn.service)}>
                        <Plug className="size-3" aria-hidden="true" />
                        Connect {label}
                      </Link>
                    </Button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* Expandable instruction inspector */}
          <div className="overflow-hidden rounded-md border border-border/80">
            <button
              type="button"
              aria-expanded={inspectOpen}
              onClick={() => setInspectOpen((prev) => !prev)}
              className="flex w-full items-center justify-between gap-2 bg-muted/25 px-3 py-2 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/50"
            >
              <span className="flex items-center gap-1.5">
                <FileText className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <span>Inspect routine instructions</span>
                <span className="font-normal text-muted-foreground">· {readTimeLabel}</span>
              </span>
              {inspectOpen ? (
                <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
              ) : (
                <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
              )}
            </button>

            {inspectOpen ? (
              <div className="space-y-3 border-t border-border/70 bg-background px-3.5 py-3">
                {payload.sampleOutput ? (
                  <div
                    role="tablist"
                    aria-label="Recommended routine preview"
                    className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 p-0.5 text-xs"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={inspectTab === "instructions"}
                      onClick={() => setInspectTab("instructions")}
                      className={cn(
                        "rounded px-2 py-0.5 transition-colors",
                        inspectTab === "instructions"
                          ? "bg-selected font-medium text-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Instructions
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={inspectTab === "sample"}
                      onClick={() => setInspectTab("sample")}
                      className={cn(
                        "rounded px-2 py-0.5 transition-colors",
                        inspectTab === "sample"
                          ? "bg-selected font-medium text-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Sample output
                    </button>
                  </div>
                ) : null}

                <div className="max-h-56 overflow-y-auto pr-1 text-xs leading-5">
                  <MarkdownBody className="text-xs">
                    {inspectTab === "sample" && payload.sampleOutput
                      ? payload.sampleOutput
                      : renderedInstructions}
                  </MarkdownBody>
                </div>
                <p className="border-t border-border/60 pt-2 text-xs text-muted-foreground">
                  Installs as your own editable copy — change the prompt, schedule, or agent anytime.
                </p>
              </div>
            ) : null}
          </div>

          {/* Optional inline Customize section */}
          {customizeOpen ? (
            <div
              data-testid="routine-template-offer-customize"
              className="space-y-3 rounded-md border border-border bg-muted/20 p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold text-foreground">Customize before installing</p>
                <span className="text-xs text-muted-foreground">You can also edit anytime after</span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor={`${interaction.id}-title`} className="text-xs">
                    Routine name
                  </Label>
                  <Input
                    id={`${interaction.id}-title`}
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    className="h-8 text-xs"
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`${interaction.id}-agent`} className="text-xs">
                    Agent
                  </Label>
                  <Select value={agentId} onValueChange={setAgentId}>
                    <SelectTrigger id={`${interaction.id}-agent`} className="h-8 w-full text-xs">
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
                  <Label htmlFor={`${interaction.id}-cadence`} className="text-xs">
                    Schedule
                  </Label>
                  <Select value={cadenceId} onValueChange={setCadenceId}>
                    <SelectTrigger id={`${interaction.id}-cadence`} className="h-8 w-full text-xs">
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

                <div className="space-y-1">
                  <Label htmlFor={`${interaction.id}-project`} className="text-xs">
                    Project
                  </Label>
                  <Select value={projectId} onValueChange={setProjectId}>
                    <SelectTrigger id={`${interaction.id}-project`} className="h-8 w-full text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">No project</SelectItem>
                      {projectChoices.map((project) => (
                        <SelectItem key={project.id} value={project.id}>
                          {project.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {payload.setupFields.map((field) => (
                  <div key={field.key} className="space-y-1">
                    <Label htmlFor={`${interaction.id}-field-${field.key}`} className="text-xs">
                      {field.label}
                    </Label>
                    {field.type === "select" && field.options ? (
                      <Select
                        value={setupValues[field.key] ?? field.default ?? ""}
                        onValueChange={(value) =>
                          setSetupValues((prev) => ({ ...prev, [field.key]: value }))
                        }
                      >
                        <SelectTrigger
                          id={`${interaction.id}-field-${field.key}`}
                          className="h-8 w-full text-xs"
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
                        id={`${interaction.id}-field-${field.key}`}
                        value={setupValues[field.key] ?? ""}
                        placeholder={field.placeholder}
                        onChange={(event) =>
                          setSetupValues((prev) => ({
                            ...prev,
                            [field.key]: event.target.value,
                          }))
                        }
                        className="h-8 text-xs"
                      />
                    )}
                    {field.hint ? (
                      <p className="text-xs text-muted-foreground">{field.hint}</p>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {/* Error state */}
          {error ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-danger-surface px-3 py-2 text-xs text-destructive"
            >
              <span>{error}</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                disabled={busy}
                onClick={() => handleRetry()}
              >
                Retry
              </Button>
            </div>
          ) : null}
        </div>

        {/* Footer: Subdued customize on left, decline + primary install on right */}
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/20 px-4 py-2.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 px-2 text-xs text-muted-foreground hover:text-foreground"
            disabled={busy}
            aria-expanded={customizeOpen}
            onClick={() => setCustomizeOpen((prev) => !prev)}
          >
            <SlidersHorizontal className="size-3.5" aria-hidden="true" />
            {customizeOpen ? "Hide options" : "Customize"}
          </Button>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void handleDecline()}
            >
              No thanks
            </Button>
            <Button
              type="button"
              size="sm"
              variant={alreadyInstalled ? "outline" : "default"}
              disabled={busy}
              onClick={() => void handleInstall(shouldStartPaused)}
            >
              {busy ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Repeat className="size-3.5" aria-hidden="true" />
              )}
              {alreadyInstalled
                ? "Install another copy"
                : shouldStartPaused
                  ? "Install paused"
                  : "Install routine"}
            </Button>
          </div>
        </footer>
      </ChatRecordCardShell>
    </div>
  );
}
