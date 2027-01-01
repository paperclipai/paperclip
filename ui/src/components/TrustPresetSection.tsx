import { uiStyle } from "@/lib/ui-refresh";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import type { AgentPermissions, TrustPreset } from "@paperclipai/shared";
import { Check, ChevronDown, Folder, Lock, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InlineEntitySelector, type InlineEntityOption } from "./InlineEntitySelector";
import { Field, CollapsibleSection } from "./agent-config-primitives";
import { getProjectIcon } from "../lib/project-icons";
import { getRecentProjectIds, trackRecentProject } from "../lib/recent-projects";
import {
  buildPermissionsForTrustPreset,
  clearSingleLowTrustBoundaryTarget,
  getLowTrustBoundary,
  getSingleLowTrustBoundaryTarget,
  getTrustPreset,
  isCeLowTrustBoundaryEditable,
  lowTrustBoundaryHasScope,
  setSingleLowTrustBoundaryTarget,
  summarizeLowTrustBoundaryTarget,
  TRUST_PRESET_DESCRIPTIONS,
  TRUST_PRESET_LABELS,
  type LowTrustBoundaryTarget,
} from "../lib/trust-policy-ui";
import { cn } from "../lib/utils";

const inputClass =
  `w-full rounded-md border ${uiStyle("border-border px-2.5 py-1.5 bg-transparent outline-none text-sm font-mono placeholder:text-muted-foreground/40", "field-outline px-2.5 py-1.5 bg-transparent text-sm font-mono")}`;

function formatCount(value: readonly unknown[] | undefined, singular: string, plural: string) {
  const count = value?.length ?? 0;
  if (count === 0) return "-";
  return `${count} ${count === 1 ? singular : plural}`;
}

function PolicyRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-3 py-1.5 text-sm">
      <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
      <span className={cn("min-w-0 text-right", value === "-" && "text-muted-foreground")}>{value}</span>
    </div>
  );
}

export interface LowTrustBoundaryCandidate {
  id: string;
  label: string;
  description?: string | null;
  icon?: string | null;
  color?: string | null;
  visibility?: string | null;
}

type LowTrustBoundaryTargetType = LowTrustBoundaryTarget["type"];

const BOUNDARY_TARGET_LABELS: Record<LowTrustBoundaryTargetType, string> = {
  project: "Project",
  root_issue: "Root issue",
  issue: "Issue",
};

export function TrustPresetSection({
  permissions,
  onChange,
  disabled,
  companyId,
  projectCandidates = [],
  issueCandidates = [],
  candidatesLoading,
  allowSingleIssue = true,
  projectPickerModal = false,
  projectAccessEditor,
  layout = "select",
  aside,
}: {
  permissions: Partial<AgentPermissions> | null | undefined;
  onChange: (permissions: Partial<AgentPermissions>) => void;
  disabled?: boolean;
  companyId?: string | null;
  projectCandidates?: LowTrustBoundaryCandidate[];
  issueCandidates?: LowTrustBoundaryCandidate[];
  candidatesLoading?: boolean;
  allowSingleIssue?: boolean;
  projectPickerModal?: boolean;
  projectAccessEditor?: ReactNode;
  /** "cards" shows the presets as selectable cards beside `aside` (the agent page). */
  layout?: "select" | "cards";
  aside?: ReactNode;
}) {
  const boundaryFieldId = useId();
  const [policyOpen, setPolicyOpen] = useState(false);
  const [recentProjectIds, setRecentProjectIds] = useState<string[]>(() => getRecentProjectIds());
  const preset = getTrustPreset(permissions);
  const boundary = getLowTrustBoundary(permissions);
  const boundaryTarget = getSingleLowTrustBoundaryTarget(boundary);
  const defaultTargetType: LowTrustBoundaryTargetType =
    boundaryTarget?.type ??
    (projectCandidates.length === 0 && issueCandidates.length > 0 ? "root_issue" : "project");
  const [targetType, setTargetType] = useState<LowTrustBoundaryTargetType>(defaultTargetType);
  const lowTrust = preset === "low_trust_review";
  const hasScope = lowTrustBoundaryHasScope(boundary);
  const boundaryEditable = isCeLowTrustBoundaryEditable(boundary);
  const policy = permissions?.authorizationPolicy ?? null;
  const managedPermissions = useMemo(
    () => buildPermissionsForTrustPreset(permissions, preset),
    [permissions, preset],
  );
  const projectCandidatesById = useMemo(
    () => new Map(projectCandidates.map((candidate) => [candidate.id, candidate])),
    [projectCandidates],
  );

  useEffect(() => {
    setRecentProjectIds(getRecentProjectIds());
  }, [companyId]);

  useEffect(() => {
    if (boundaryTarget) setTargetType(boundaryTarget.type);
  }, [boundaryTarget?.type]);

  useEffect(() => {
    if (!boundaryTarget && projectCandidates.length === 0 && issueCandidates.length > 0) {
      setTargetType((current) => (current === "project" ? "root_issue" : current));
    }
  }, [boundaryTarget, projectCandidates.length, issueCandidates.length]);

  function handlePresetChange(value: string) {
    const nextPreset: TrustPreset = value === "low_trust_review" ? "low_trust_review" : "standard";
    onChange(buildPermissionsForTrustPreset(permissions, nextPreset));
  }

  function handleBoundaryTargetChange(targetId: string) {
    if (!companyId || !targetId) return;
    onChange(setSingleLowTrustBoundaryTarget(permissions, companyId, { type: targetType, id: targetId }));
  }

  function handleClearBoundary() {
    onChange(clearSingleLowTrustBoundaryTarget(permissions));
  }

  function handleProjectBoundaryChange(nextId: string) {
    if (!nextId) {
      if (boundaryTarget?.type === "project") handleClearBoundary();
      return;
    }
    if (projectCandidatesById.has(nextId)) {
      trackRecentProject(nextId);
      setRecentProjectIds(getRecentProjectIds());
    }
    handleBoundaryTargetChange(nextId);
  }

  const targetCandidates = targetType === "project" ? projectCandidates : issueCandidates;
  const boundaryValue = boundaryTarget?.type === targetType ? boundaryTarget.id : "";
  const unavailableProjectId =
    targetType === "project" && boundaryValue && !candidatesLoading && !projectCandidatesById.has(boundaryValue)
      ? boundaryValue
      : null;
  const projectOptions = useMemo<InlineEntityOption[]>(() => {
    const options: InlineEntityOption[] = [];
    if (unavailableProjectId) {
      options.push({
        id: unavailableProjectId,
        label: "Saved project (unavailable)",
        searchText: "saved project unavailable",
      });
    }
    for (const candidate of projectCandidates) {
      options.push({
        id: candidate.id,
        label: candidate.label,
        searchText: candidate.description ?? "",
      });
    }
    return options;
  }, [projectCandidates, unavailableProjectId]);

  const containment = lowTrust ? (
          <div
            role={hasScope ? "status" : "alert"}
            aria-live="polite"
            className={cn(
              "rounded-md border px-3 py-2.5 text-sm flex gap-2",
              hasScope
                ? uiStyle("border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-100", "border-warning/30 bg-warning-surface text-warning")
                : "border-destructive/30 bg-destructive/10 text-destructive",
            )}
          >
            {hasScope ? (
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            ) : (
              <Lock className="mt-0.5 h-4 w-4 shrink-0" />
            )}
            <div className="min-w-0 flex-1 space-y-2">
              <div>
                <p className="font-medium">
                  {hasScope ? "Containment active" : "Containment not configured"}
                </p>
                <p className="mt-1 text-xs leading-5">
                  {hasScope
                    ? "This agent can only read and mutate work inside its assigned review boundary. Work stays private until a human owner shares it or makes it public."
                    : "This agent is set to low-trust review, but no project, root issue, or issue scope is set in the core policy. Add a scope before this agent can run without denial."}
                </p>
              </div>
              {projectAccessEditor && (boundary?.projectIds?.length ?? 0) > 1 ? null : boundaryEditable ? (
                <div className="rounded-md border border-border/70 bg-background/70 p-3 text-foreground space-y-3">
                  <div className="grid gap-3 sm:grid-cols-(--gtc-12)">
                    <Field label="Boundary type" htmlFor={`${boundaryFieldId}-type`}>
                      <select
                        id={`${boundaryFieldId}-type`}
                        className={cn(inputClass, "h-9")}
                        value={targetType}
                        onChange={(event) => setTargetType(event.target.value as LowTrustBoundaryTargetType)}
                        disabled={disabled}
                      >
                        <option value="project">Project</option>
                        <option value="root_issue">Root issue</option>
                        {allowSingleIssue && <option value="issue">Issue</option>}
                      </select>
                    </Field>
                    <Field label={BOUNDARY_TARGET_LABELS[targetType]} htmlFor={`${boundaryFieldId}-target`}>
                      {targetType === "project" ? (
                        <InlineEntitySelector
                          id={`${boundaryFieldId}-target`}
                          value={boundaryValue}
                          options={projectOptions}
                          recentOptionIds={recentProjectIds}
                          placeholder={
                            candidatesLoading
                              ? "Loading…"
                              : projectCandidates.length === 0
                                ? "No projects available"
                                : "Select project"
                          }
                          mobileTitle="Select project"
                          modal={projectPickerModal}
                          noneLabel="No project"
                          noneAtTop
                          openOnFocus={false}
                          searchPlaceholder="Search projects..."
                          emptyMessage="No projects found."
                          disabled={disabled || !companyId || candidatesLoading || projectCandidates.length === 0}
                          className="h-9 w-full justify-start gap-2 bg-background px-3 font-normal hover:bg-accent/50"
                          contentClassName="w-(--radix-popover-trigger-width) min-w-(--sz-calc-6)"
                          onChange={handleProjectBoundaryChange}
                          renderTriggerValue={(option) => {
                            if (!option) {
                              return (
                                <>
                                  <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                                  <span className="truncate text-muted-foreground">
                                    {candidatesLoading
                                      ? "Loading…"
                                      : projectCandidates.length === 0
                                        ? "No projects available"
                                        : "Select project"}
                                  </span>
                                  <ChevronDown className="ml-auto size-4 shrink-0 text-muted-foreground" aria-hidden />
                                </>
                              );
                            }
                            const project = projectCandidatesById.get(option.id);
                            const ProjectIcon = getProjectIcon(project?.icon);
                            return (
                              <>
                                <ProjectIcon
                                  className="size-4 shrink-0"
                                  style={project ? { color: project.color ?? "var(--project-seed)" } : undefined}
                                  aria-hidden
                                />
                                <span className={project ? "truncate" : "truncate text-muted-foreground"}>
                                  {option.label}
                                </span>
                                {project?.visibility === "private" ? (
                                  <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-label="Private project" />
                                ) : null}
                                <ChevronDown className="ml-auto size-4 shrink-0 text-muted-foreground" aria-hidden />
                              </>
                            );
                          }}
                          renderOption={(option) => {
                            if (!option.id) {
                              return (
                                <>
                                  <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                                  <span className="min-w-0 flex-1 truncate">{option.label}</span>
                                </>
                              );
                            }
                            const project = projectCandidatesById.get(option.id);
                            const ProjectIcon = getProjectIcon(project?.icon);
                            return (
                              <>
                                <ProjectIcon
                                  className="size-4 shrink-0"
                                  style={project ? { color: project.color ?? "var(--project-seed)" } : undefined}
                                  aria-hidden
                                />
                                <span
                                  className={
                                    project
                                      ? "min-w-0 flex-1 truncate"
                                      : "min-w-0 flex-1 truncate text-muted-foreground"
                                  }
                                >
                                  {option.label}
                                </span>
                                {project?.visibility === "private" ? (
                                  <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-label="Private project" />
                                ) : null}
                              </>
                            );
                          }}
                        />
                      ) : (
                        <select
                          id={`${boundaryFieldId}-target`}
                          className={cn(inputClass, "h-9")}
                          value={boundaryValue}
                          onChange={(event) => handleBoundaryTargetChange(event.target.value)}
                          disabled={disabled || !companyId || candidatesLoading || targetCandidates.length === 0}
                        >
                          <option value="">
                            {candidatesLoading
                              ? "Loading…"
                              : targetCandidates.length === 0
                                ? "No issues available"
                                : "Select boundary"}
                          </option>
                          {targetCandidates.map((candidate) => (
                            <option key={candidate.id} value={candidate.id}>
                              {candidate.label}
                            </option>
                          ))}
                        </select>
                      )}
                    </Field>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs text-muted-foreground">
                      CE saves one containment boundary at a time. Saved policies include this organization id.
                    </p>
                    {boundaryTarget ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 px-2.5 text-xs"
                        onClick={handleClearBoundary}
                        disabled={disabled}
                      >
                        Clear boundary
                      </Button>
                    ) : null}
                  </div>
                </div>
              ) : (
                <div className="rounded-md border border-border/70 bg-background/70 p-3 text-foreground">
                  <p className="text-sm font-medium">Managed by EE/API</p>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    This policy has {summarizeLowTrustBoundaryTarget(boundary).toLowerCase()} and cannot be edited by the CE single-boundary editor.
                  </p>
                </div>
              )}
              {!projectAccessEditor && <p className="text-xs text-muted-foreground">
                Want to set more than one containment boundary?{" "}
                <a
                  className="underline underline-offset-2 hover:text-foreground"
                  href="https://paperclip.ing/ee"
                  target="_blank"
                  rel="noreferrer"
                >
                  Get Paperclip EE.
                </a>
              </p>}
              <CollapsibleSection
                title="View policy"
                open={policyOpen}
                onToggle={() => setPolicyOpen((open) => !open)}
              >
                <div className="divide-y divide-border/60 text-foreground">
                  <PolicyRow label="Preset" value="Low-trust review v1" />
                  <PolicyRow label="Raw output" value="Quarantined from higher-trust agents" />
                  <PolicyRow label="Projects" value={formatCount(boundary?.projectIds, "project", "projects")} />
                  <PolicyRow label="Root issue" value={boundary?.rootIssueId ? boundary.rootIssueId.slice(0, 8) : "-"} />
                  <PolicyRow label="Explicit issues" value={formatCount(boundary?.issueIds, "issue", "issues")} />
                  <PolicyRow label="Allowed agents" value={formatCount(boundary?.allowedAgentIds, "agent", "agents")} />
                  <PolicyRow label="Allowed tools" value={boundary?.allowedToolClasses?.join(" · ") || "-"} />
                  <PolicyRow label="Allowed secrets" value={formatCount(boundary?.allowedSecretBindingIds, "binding", "bindings")} />
                  <PolicyRow label="Promotion target" value={boundary?.outputPromotionTarget?.issueId?.slice(0, 8) ?? "-"} />
                  <PolicyRow
                    label="EE fields"
                    value={Object.keys(policy ?? {}).some((key) => !["trustPreset", "reviewPreset", "trustBoundary"].includes(key))
                      ? "Custom advanced policy fields preserved"
                      : "-"}
                  />
                </div>
              </CollapsibleSection>
            </div>
          </div>
        ) : null;

  if (layout === "cards") {
    return (
      <div className="flex flex-col gap-(--agent-detail-module-gap)">
        <div className="agent-trust-cards grid gap-(--agent-detail-module-gap) sm:grid-cols-3">
          <div role="radiogroup" aria-label="Trust preset" className="contents">
            {(["low_trust_review", "standard"] as const).map((value) => {
              const selected = preset === value;
              return (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-agent-tile=""
                  disabled={disabled}
                  onClick={() => (selected ? undefined : handlePresetChange(value))}
                  className={cn(
                    "flex min-h-(--agent-detail-tile-min-h) flex-col gap-2 rounded-lg border bg-(--agent-detail-tile) p-(--agent-detail-module-inset) text-left transition-colors outline-none hover:bg-(--agent-detail-tile-hover) focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60",
                    selected ? "border-foreground" : "border-transparent",
                  )}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-foreground">{TRUST_PRESET_LABELS[value]}</span>
                    {selected ? <Check className="size-4 text-foreground" aria-hidden /> : null}
                  </span>
                  <span className="text-sm leading-5 text-muted-foreground">{TRUST_PRESET_DESCRIPTIONS[value]}</span>
                </button>
              );
            })}
          </div>
          {aside}
        </div>
        {containment}
        {lowTrust ? projectAccessEditor : null}
        {managedPermissions.authorizationPolicy?.reviewPreset ? null : (
          <p className="text-xs text-muted-foreground">
            Advanced permissions remain editable through the EE permissions extension when installed.
          </p>
        )}
      </div>
    );
  }

  return (
    <div>
      <h3 className="mb-3 text-sm font-medium">Trust</h3>
      <div className="rounded-lg border border-border p-4 space-y-3">
        <Field label="Trust preset" hint="Choose how broadly this agent can read and act on Paperclip work objects.">
          <select
            className={inputClass}
            value={preset}
            onChange={(event) => handlePresetChange(event.target.value)}
            disabled={disabled}
          >
            <option value="standard">{TRUST_PRESET_LABELS.standard}</option>
            <option value="low_trust_review">{TRUST_PRESET_LABELS.low_trust_review}</option>
          </select>
        </Field>
        <p className="text-xs text-muted-foreground">{TRUST_PRESET_DESCRIPTIONS[preset]}</p>

        {containment}

        {lowTrust && projectAccessEditor}

        {managedPermissions.authorizationPolicy?.reviewPreset ? null : (
          <p className="text-xs text-muted-foreground">
            Advanced permissions remain editable through the EE permissions extension when installed.
          </p>
        )}
      </div>
    </div>
  );
}
