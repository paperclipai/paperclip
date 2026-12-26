import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CompanyMcpSkill, McpSkillStatus } from "@paperclipai/shared";
import { AlertTriangle, FileText, Info, ShieldCheck, Wrench } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { EmptyState } from "@/components/EmptyState";
import { QueryErrorState } from "@/components/QueryView";
import { ToolbarSearch } from "@/components/ToolbarSearch";
import { mcpSkillsApi } from "../../api/mcpSkills";
import { useToastActions } from "../../context/ToastContext";
import { formatBytes } from "../../lib/issue-output";
import { queryKeys } from "../../lib/queryKeys";
import { describeError } from "@/api/errors";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { cn, relativeTime } from "@/lib/utils";

const STATUS_LABEL: Record<McpSkillStatus, string> = {
  pending_review: "Needs review",
  approved: "Approved",
  declined: "Declined",
  unavailable: "Not available",
};

const STATUS_BADGE_CLASS: Record<McpSkillStatus, string> = {
  pending_review: "text-warning",
  approved: "text-success",
  declined: "text-muted-foreground",
  unavailable: "text-destructive",
};

type ReviewStatusFilter = "all" | McpSkillStatus;

const FILTER_OPTIONS: { value: ReviewStatusFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "pending_review", label: "Needs review" },
  { value: "approved", label: "Approved" },
  { value: "declined", label: "Declined" },
  { value: "unavailable", label: "Not available" },
];

/** Plain-language reason for a skill's state, or null when the status says enough. */
export function connectedAppSkillNote(skill: CompanyMcpSkill): string | null {
  switch (skill.statusReason) {
    case "changed":
      return `${skill.appName} changed this skill. Agents won't use it until you approve the new version.`;
    case "dynamic":
      return "This skill is generated each time it's used, so Paperclip can't check its content. It isn't offered to agents.";
    case "too_large":
      return "This skill is bigger than apps can rely on (512 files or 16 MiB), so it isn't offered to agents.";
    case "invalid":
      return "This skill's listing doesn't follow the MCP skills format, so it isn't offered to agents.";
    case "verification_failed":
      return `${skill.appName} sent files that didn't match what it listed, so Paperclip stopped using this skill. Refresh the app to see its current version.`;
    case "removed":
      return `${skill.appName} no longer offers this skill.`;
    default:
      return null;
  }
}

function shortDigest(digest: string | null | undefined): string | null {
  if (!digest) return null;
  const colonIndex = digest.indexOf(":");
  if (colonIndex >= 0) {
    const prefix = digest.slice(0, colonIndex + 1);
    const hash = digest.slice(colonIndex + 1);
    return `${prefix}${hash.slice(0, 10)}`;
  }
  return digest.slice(0, 12);
}

/** Shared hook for the number of connected-app skills awaiting board review. */
export function usePendingMcpSkillReviewCount(companyId: string | null | undefined): number {
  const { data } = useQuery({
    queryKey: queryKeys.mcpSkills.list(companyId ?? ""),
    queryFn: () => mcpSkillsApi.list(companyId!),
    enabled: Boolean(companyId),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  return useMemo(
    () => (data ?? []).filter((skill) => skill.status === "pending_review").length,
    [data],
  );
}

export interface ConnectedAppSkillsListProps {
  skills: CompanyMcpSkill[];
  pendingSkillId?: string | null;
  /** `manifestDigest` is the version the shown text was verified against. */
  preview?: { skillId: string; manifestDigest?: string; markdown?: string; loading?: boolean; error?: string } | null;
  onPreview?: (skill: CompanyMcpSkill) => void;
  onApprove?: (skill: CompanyMcpSkill, allowTools: boolean) => void;
  onDecline?: (skill: CompanyMcpSkill) => void;
  /** Render a calm empty state instead of null when no connected-app skills exist. */
  showEmptyState?: boolean;
  /** Maximum rows rendered initially before showing an expand control. */
  initialVisibleCount?: number;
  className?: string;
}

export const DEFAULT_VISIBLE_CONNECTED_APP_SKILLS = 5;

function ConnectedAppSkillRow({
  skill,
  busy,
  showing,
  preview,
  allowToolsChecked,
  onAllowToolsChange,
  onPreview,
  onApprove,
  onDecline,
}: {
  skill: CompanyMcpSkill;
  busy: boolean;
  showing: boolean;
  preview?: ConnectedAppSkillsListProps["preview"];
  allowToolsChecked: boolean;
  onAllowToolsChange: (checked: boolean) => void;
  onPreview?: (skill: CompanyMcpSkill) => void;
  onApprove?: (skill: CompanyMcpSkill, allowTools: boolean) => void;
  onDecline?: (skill: CompanyMcpSkill) => void;
}) {
  const note = connectedAppSkillNote(skill);
  const reviewable = skill.status === "pending_review" || skill.status === "declined";
  // Text for an older version is never shown as this one, and the
  // board cannot approve while it reads something else.
  const previewCurrent = !showing || (Boolean(preview?.markdown) && preview?.manifestDigest === skill.manifestDigest);
  const digestLabel = shortDigest(preview?.manifestDigest ?? skill.manifestDigest);
  const isWarningNote = skill.statusReason === "changed";

  return (
    <li className="flex flex-col gap-3 px-4 py-4 sm:px-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-sm font-semibold text-foreground">{skill.name}</span>
            <span className="text-xs text-muted-foreground">
              from <span className="font-medium text-foreground/80">{skill.appName}</span>
            </span>
            <Badge variant="outline" className={STATUS_BADGE_CLASS[skill.status]}>
              {STATUS_LABEL[skill.status]}
            </Badge>
          </div>
          <p className={cn("text-sm leading-relaxed text-muted-foreground", !showing && "line-clamp-2")}>
            {skill.description}
          </p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {skill.fileCount !== null && skill.totalBytes !== null ? (
              <span className="font-mono tabular-nums">
                {skill.fileCount === 1 ? "1 file" : `${skill.fileCount} files`} · {formatBytes(skill.totalBytes)}
              </span>
            ) : null}
            {skill.reviewedAt ? (
              <span>Reviewed {relativeTime(skill.reviewedAt)}</span>
            ) : null}
            {skill.nameCollision ? (
              <span className="inline-flex items-center gap-1">
                <Info className="size-3.5 shrink-0" aria-hidden="true" />
                Namespaced under {skill.appName} (another skill uses this name)
              </span>
            ) : null}
          </div>
        </div>

        {skill.status !== "unavailable" ? (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 sm:pt-0.5">
            {onPreview ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => onPreview(skill)}
                aria-expanded={showing}
              >
                <FileText className="size-3.5" aria-hidden="true" />
                {showing ? "Hide instructions" : "Read instructions"}
              </Button>
            ) : null}
            {skill.status !== "declined" && onDecline ? (
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => onDecline(skill)}>
                {skill.status === "approved" ? "Turn off" : "Decline"}
              </Button>
            ) : null}
            {reviewable && onApprove ? (
              <Button
                type="button"
                size="sm"
                disabled={busy || !previewCurrent}
                onClick={() => onApprove(skill, allowToolsChecked)}
              >
                Approve
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {note ? (
        <div
          className={cn(
            "flex items-start gap-2 rounded-md border px-3 py-2 text-xs leading-relaxed text-foreground",
            isWarningNote
              ? "border-warning/30 bg-warning-surface/60"
              : "border-destructive/25 bg-danger-surface/50",
          )}
        >
          <AlertTriangle
            className={cn("mt-0.5 size-3.5 shrink-0", isWarningNote ? "text-warning" : "text-destructive")}
            aria-hidden="true"
          />
          <span>{note}</span>
        </div>
      ) : null}

      {skill.requestedTools.length > 0 ? (
        reviewable ? (
          <label className="flex cursor-pointer flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
            <Checkbox
              checked={allowToolsChecked}
              onCheckedChange={(checked) => onAllowToolsChange(checked === true)}
            />
            <span className="font-medium">Also allow tools:</span>
            <span className="flex flex-wrap items-center gap-1.5">
              {skill.requestedTools.map((tool) => (
                <code
                  key={tool}
                  className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-(length:--text-micro) text-foreground"
                >
                  {tool}
                </code>
              ))}
            </span>
          </label>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <Wrench className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{skill.allowedToolsApproved ? "Allowed tools:" : "Requested tools (not allowed):"}</span>
            {skill.requestedTools.map((tool) => (
              <code
                key={tool}
                className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-(length:--text-micro) text-foreground/80"
              >
                {tool}
              </code>
            ))}
          </div>
        )
      ) : null}

      {showing ? (
        <div className="overflow-hidden rounded-lg border border-border bg-muted/30">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
            <div className="flex items-center gap-2">
              <span className="font-mono font-medium text-foreground">SKILL.md</span>
              <span>Plain text</span>
            </div>
            {previewCurrent && digestLabel ? (
              <span className="font-mono tabular-nums" title={preview?.manifestDigest ?? skill.manifestDigest ?? undefined}>
                {digestLabel}
              </span>
            ) : null}
          </div>
          {preview?.error ? (
            <p className="p-3 text-sm text-destructive">{preview.error}</p>
          ) : preview?.loading || !previewCurrent ? (
            <p className="p-3 text-sm text-muted-foreground">Loading instructions…</p>
          ) : (
            // Shown as text: the content comes from the app and is never rendered as a page.
            <pre
              className={cn(
                "max-h-96 overflow-auto whitespace-pre-wrap p-3 font-mono text-xs leading-relaxed text-foreground",
                ANALYTICS_MASK_CLASS,
              )}
            >
              {preview?.markdown}
            </pre>
          )}
        </div>
      ) : null}
    </li>
  );
}

/** The connected-app skills review surface: grouped review queue, filters, and actions. */
export function ConnectedAppSkillsList({
  skills,
  pendingSkillId,
  preview,
  onPreview,
  onApprove,
  onDecline,
  showEmptyState = false,
  initialVisibleCount = DEFAULT_VISIBLE_CONNECTED_APP_SKILLS,
  className,
}: ConnectedAppSkillsListProps) {
  const [allowTools, setAllowTools] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState(false);
  const [statusFilter, setStatusFilter] = useState<ReviewStatusFilter>("all");
  const [search, setSearch] = useState("");

  const statusCounts = useMemo(() => {
    const counts: Record<ReviewStatusFilter, number> = {
      all: skills.length,
      pending_review: 0,
      approved: 0,
      declined: 0,
      unavailable: 0,
    };
    for (const skill of skills) {
      counts[skill.status] += 1;
    }
    return counts;
  }, [skills]);

  const activeStatusFilter =
    statusFilter !== "all" && statusCounts[statusFilter] === 0 ? "all" : statusFilter;

  const trimmedSearch = search.trim().toLowerCase();

  const filteredSkills = useMemo(() => {
    return skills.filter((skill) => {
      if (activeStatusFilter !== "all" && skill.status !== activeStatusFilter) return false;
      if (!trimmedSearch) return true;
      return (
        skill.name.toLowerCase().includes(trimmedSearch)
        || skill.appName.toLowerCase().includes(trimmedSearch)
        || skill.description.toLowerCase().includes(trimmedSearch)
      );
    });
  }, [activeStatusFilter, skills, trimmedSearch]);

  if (!skills.length) {
    if (!showEmptyState) return null;
    return (
      <div className={cn("mx-auto flex w-full max-w-4xl flex-col items-center py-12", className)}>
        <EmptyState
          icon={ShieldCheck}
          message="No skills waiting for review. Skills published by connected apps appear here for approval before agents can use them."
        />
      </div>
    );
  }

  const waiting = statusCounts.pending_review;
  const nonEmptyBuckets = FILTER_OPTIONS.filter(
    (option) => option.value !== "all" && statusCounts[option.value] > 0,
  );
  const showFilters = nonEmptyBuckets.length > 1;
  const showSearch = skills.length > 3;

  // Order pending reviews first so decisions are always immediately visible.
  const orderedSkills = useMemo(() => {
    const pending: CompanyMcpSkill[] = [];
    const rest: CompanyMcpSkill[] = [];
    for (const skill of filteredSkills) {
      if (skill.status === "pending_review") pending.push(skill);
      else rest.push(skill);
    }
    return [...pending, ...rest];
  }, [filteredSkills]);

  const hasOverflow = orderedSkills.length > initialVisibleCount;
  const visibleSkills = hasOverflow && !expanded ? orderedSkills.slice(0, initialVisibleCount) : orderedSkills;
  const visiblePending = visibleSkills.filter((skill) => skill.status === "pending_review");
  const visibleReviewed = visibleSkills.filter((skill) => skill.status !== "pending_review");
  const splitGroups = activeStatusFilter === "all" && visiblePending.length > 0 && visibleReviewed.length > 0;

  const renderRow = (skill: CompanyMcpSkill) => (
    <ConnectedAppSkillRow
      key={skill.id}
      skill={skill}
      busy={pendingSkillId === skill.id}
      showing={preview?.skillId === skill.id}
      preview={preview}
      allowToolsChecked={allowTools[skill.id] === true}
      onAllowToolsChange={(checked) => setAllowTools((current) => ({ ...current, [skill.id]: checked }))}
      onPreview={onPreview}
      onApprove={onApprove}
      onDecline={onDecline}
    />
  );

  return (
    <section aria-labelledby="connected-app-skills-heading" className={cn("mx-auto flex w-full max-w-4xl flex-col gap-5", className)}>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 id="connected-app-skills-heading" className="text-sm font-semibold text-foreground">
              Connected app skills
            </h2>
            {waiting > 0 ? (
              <span className="text-xs text-muted-foreground">
                {waiting} waiting for review.
              </span>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            Agents assigned to an app get its skills only after you approve them.
          </p>
        </div>

        {showFilters || showSearch ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {showFilters ? (
              <div role="group" aria-label="Filter reviews by status" className="flex flex-wrap items-center gap-1.5">
                {FILTER_OPTIONS.filter((option) => option.value === "all" || statusCounts[option.value] > 0).map((option) => {
                  const active = activeStatusFilter === option.value;
                  const count = statusCounts[option.value];
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setStatusFilter(option.value);
                        setExpanded(false);
                      }}
                      className={cn(
                        "inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors",
                        active
                          ? "bg-selected text-foreground"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground",
                      )}
                    >
                      <span>{option.label}</span>
                      <span
                        className={cn(
                          "count-badge count-compact tabular-nums",
                          option.value === "pending_review" && count > 0 ? "count-unread" : "text-muted-foreground",
                        )}
                      >
                        {count > 99 ? "99+" : count}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : <div />}

            {showSearch ? (
              <ToolbarSearch
                query={search}
                onQueryChange={setSearch}
                label="Search skill reviews"
                placeholder="Search reviews…"
              />
            ) : null}
          </div>
        ) : null}
      </div>

      {visibleSkills.length === 0 ? (
        <div className="rounded-xl border border-border bg-card px-4 py-10 text-center text-sm text-muted-foreground">
          No skill reviews match your filter.
        </div>
      ) : splitGroups ? (
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2 px-1">
              <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Needs review
              </h3>
              <span className="count-badge count-compact count-unread tabular-nums">
                {statusCounts.pending_review > 99 ? "99+" : statusCounts.pending_review}
              </span>
            </div>
            <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
              {visiblePending.map(renderRow)}
            </ul>
            <p className="px-1 text-xs text-muted-foreground">
              Approving lets agents assigned to an app follow its skill instructions, including commands they describe.
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2 px-1">
              <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Reviewed
              </h3>
              <span className="count-badge count-compact tabular-nums text-muted-foreground">
                {orderedSkills.length - statusCounts.pending_review}
              </span>
            </div>
            <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
              {visibleReviewed.map(renderRow)}
            </ul>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {visibleSkills.map(renderRow)}
          </ul>
          {visibleSkills.some((skill) => skill.status === "pending_review" || skill.status === "declined") ? (
            <p className="px-1 text-xs text-muted-foreground">
              Approving lets agents assigned to an app follow its skill instructions, including commands they describe.
            </p>
          ) : null}
        </div>
      )}

      {hasOverflow ? (
        <div className="flex justify-center">
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? "Show less" : `Show all ${orderedSkills.length} skills`}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

/** Loads a company's connected-app skills and wires review actions. */
export function ConnectedAppSkills({
  companyId,
  showEmptyState = true,
  initialVisibleCount = 25,
  className,
}: {
  companyId: string | null | undefined;
  showEmptyState?: boolean;
  initialVisibleCount?: number;
  className?: string;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [previewId, setPreviewId] = useState<string | null>(null);
  const listQuery = useQuery({
    queryKey: queryKeys.mcpSkills.list(companyId ?? ""),
    queryFn: () => mcpSkillsApi.list(companyId!),
    enabled: Boolean(companyId),
  });
  const previewSkill = listQuery.data?.find((skill) => skill.id === previewId) ?? null;
  const contentQuery = useQuery({
    queryKey: queryKeys.mcpSkills.content(companyId ?? "", previewId ?? "", previewSkill?.manifestDigest ?? ""),
    queryFn: () => mcpSkillsApi.content(companyId!, previewId!),
    enabled: Boolean(companyId && previewSkill?.manifestDigest),
  });
  const reportError = (title: string) => (error: unknown) => {
    pushToast({ tone: "error", title, body: describeError(error).body });
    void queryClient.invalidateQueries({ queryKey: queryKeys.mcpSkills.list(companyId ?? "") });
  };
  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.mcpSkills.list(companyId ?? "") });
  const approve = useMutation({
    mutationFn: ({ skill, allowTools }: { skill: CompanyMcpSkill; allowTools: boolean }) =>
      mcpSkillsApi.approve(companyId!, skill.id, { manifestDigest: skill.manifestDigest!, allowTools }),
    onSuccess: refresh,
    onError: reportError("Couldn't approve the skill"),
  });
  const decline = useMutation({
    mutationFn: (skill: CompanyMcpSkill) => mcpSkillsApi.decline(companyId!, skill.id),
    onSuccess: refresh,
    onError: reportError("Couldn't update the skill"),
  });
  if (listQuery.isLoading && !listQuery.data) {
    return (
      <div className={cn("mx-auto flex w-full max-w-4xl flex-col gap-3", className)} role="status">
        <div className="h-5 w-48 animate-pulse rounded bg-muted" />
        <div className="h-28 animate-pulse rounded-xl border border-border bg-muted/40" />
        <div className="h-28 animate-pulse rounded-xl border border-border bg-muted/40" />
      </div>
    );
  }
  if (listQuery.error) {
    return (
      <div className={cn("mx-auto w-full max-w-4xl", className)}>
        <QueryErrorState
          error={listQuery.error}
          action="load skills from connected apps"
          onRetry={() => void listQuery.refetch()}
          retrying={listQuery.isFetching}
        />
      </div>
    );
  }
  const pendingSkillId = approve.isPending ? approve.variables?.skill.id : decline.isPending ? decline.variables?.id : null;
  return (
    <ConnectedAppSkillsList
      skills={listQuery.data ?? []}
      pendingSkillId={pendingSkillId ?? null}
      showEmptyState={showEmptyState}
      initialVisibleCount={initialVisibleCount}
      className={className}
      preview={previewId ? {
        skillId: previewId,
        manifestDigest: contentQuery.data?.manifestDigest,
        markdown: contentQuery.data?.markdown,
        loading: contentQuery.isLoading,
        error: contentQuery.error ? describeError(contentQuery.error).body : undefined,
      } : null}
      onPreview={(skill) => setPreviewId((current) => (current === skill.id ? null : skill.id))}
      onApprove={(skill, allowTools) => approve.mutate({ skill, allowTools })}
      onDecline={(skill) => decline.mutate(skill)}
    />
  );
}
