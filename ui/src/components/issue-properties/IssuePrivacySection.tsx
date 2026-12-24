import { lazy, Suspense, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Globe, Lock, Users } from "lucide-react";
import type { Issue, IssueVisibility } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { describeError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useOptionalToastActions } from "@/context/ToastContext";
import { canManageIssuePrivacy } from "@/lib/issuePrivacy";
import { queryKeys } from "@/lib/queryKeys";
import { MakePublicAlertDialog, NON_SETTER_TOOLTIP } from "../IssuePrivacyActions";
import type { ShareSheetImplicitPrincipal } from "../IssueShareSheet";
import { useQueryView } from "../QueryView";
import { PropertyRow, PropertySection } from "./primitives";

const LazyIssueShareSheet = lazy(() =>
  import("../IssueShareSheet").then((m) => ({ default: m.IssueShareSheet })),
);

interface IssuePrivacySectionProps {
  issue: Issue;
  companyId: string | null | undefined;
  currentUserId: string | null | undefined;
  implicitPrincipals?: ShareSheetImplicitPrincipal[];
  streamlined?: boolean;
  isPanelSurfaceVisible?: boolean;
}

interface SummaryPrincipal {
  key: string;
  displayName: string;
  avatarUrl?: string | null;
  initials?: string | null;
}

export function IssuePrivacySection({
  issue,
  companyId,
  currentUserId,
  implicitPrincipals = [],
  streamlined = false,
  isPanelSurfaceVisible = true,
}: IssuePrivacySectionProps) {
  const queryClient = useQueryClient();
  const toastActions = useOptionalToastActions();
  const [shareOpen, setShareOpen] = useState(false);
  const [makePublicOpen, setMakePublicOpen] = useState(false);

  const isPrivate = issue.visibility === "private";

  const { data: boardAccess } = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () =>
      typeof accessApi.getCurrentBoardAccess === "function"
        ? accessApi.getCurrentBoardAccess()
        : Promise.resolve(undefined),
    enabled: Boolean(companyId),
  });

  const canManage = canManageIssuePrivacy(issue, currentUserId ?? null, boardAccess);

  const grantsQuery = useQuery({
    queryKey: queryKeys.issues.accessGrants(issue.id),
    queryFn: () => issuesApi.listAccessGrants(issue.id),
    enabled:
      canManage &&
      isPrivate &&
      isPanelSurfaceVisible &&
      typeof issuesApi.listAccessGrants === "function",
  });
  const grantsView = useQueryView(grantsQuery);

  const constraintsQuery = useQuery({
    queryKey: [
      ...queryKeys.issues.privacyConstraints(issue.id),
      issue.privacyParentIssueId ?? null,
      issue.projectId ?? null,
    ],
    queryFn: () => issuesApi.privacyConstraints(issue.id),
    enabled:
      canManage &&
      isPrivate &&
      isPanelSurfaceVisible &&
      typeof issuesApi.privacyConstraints === "function",
  });
  const constraintsView = useQueryView(constraintsQuery);

  const publicBlockedReason =
    constraintsView.kind === "error"
      ? "Couldn't check task privacy. Retry before making this task public."
      : constraintsView.kind === "loading" ||
          constraintsView.kind === "reconnecting" ||
          constraintsView.isFetching
        ? "Checking task privacy…"
        : constraintsView.data?.publicBlockedBy === "parent"
          ? "Move this task out of its private parent before making it public."
          : constraintsView.data?.publicBlockedBy === "project"
            ? "Move this task out of its private project before making it public."
            : null;

  const visibilityMutation = useMutation({
    mutationFn: ({
      visibility,
      cascadePrivateSubtasks,
    }: {
      visibility: IssueVisibility;
      cascadePrivateSubtasks?: boolean;
    }) =>
      cascadePrivateSubtasks
        ? issuesApi.setVisibility(issue.id, visibility, { cascadePrivateSubtasks: true })
        : issuesApi.setVisibility(issue.id, visibility),
    onSuccess: (_result, variables) => {
      queryClient.invalidateQueries({ queryKey: ["issues"] });
      if (companyId) {
        queryClient.invalidateQueries({ queryKey: queryKeys.projects.all(companyId) });
      }
      if (issue.identifier) {
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issue.identifier) });
      }
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.accessGrants(issue.id) });
      setMakePublicOpen(false);
      toastActions?.pushToast({
        title: variables.visibility === "private" ? "Task is now private" : "Task is now public",
        tone: "success",
      });
    },
    onError: (error) => {
      toastActions?.pushToast({
        title: "Couldn't change visibility",
        body: describeError(error).body,
        tone: "error",
      });
    },
  });

  const activeGrants = useMemo(
    () => (grantsQuery.data ?? []).filter((grant) => grant.revokedAt === null),
    [grantsQuery.data],
  );

  const explicitGrantCount = useMemo(
    () => activeGrants.filter((grant) => grant.source === "explicit").length,
    [activeGrants],
  );

  const summaryPrincipals = useMemo<SummaryPrincipal[]>(() => {
    const items: SummaryPrincipal[] = [];
    const seen = new Set<string>();
    for (const principal of implicitPrincipals) {
      if (seen.has(principal.id)) continue;
      seen.add(principal.id);
      items.push({
        key: principal.id,
        displayName: principal.displayName,
        avatarUrl: principal.avatarUrl,
        initials: principal.initials,
      });
    }
    for (const grant of activeGrants) {
      const key = `${grant.subjectType}:${grant.subjectId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        key,
        displayName: grant.subjectDisplayName ?? "Unknown",
        avatarUrl: grant.subjectAvatarUrl,
        initials: grant.subjectInitials,
      });
    }
    return items;
  }, [activeGrants, implicitPrincipals]);

  const accessSummaryText = useMemo(() => {
    if (summaryPrincipals.length === 0) return "Only you";
    const totalLabel =
      summaryPrincipals.length === 1
        ? summaryPrincipals[0]!.displayName
        : `${summaryPrincipals.length} with access`;
    if (explicitGrantCount > 0) {
      return `${totalLabel} · ${explicitGrantCount} shared`;
    }
    return totalLabel;
  }, [explicitGrantCount, summaryPrincipals]);

  function withTooltip(node: React.ReactNode, blockedReason?: string | null) {
    if (canManage && !blockedReason) return node;
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex" tabIndex={0}>
            {node}
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs text-xs">
          {canManage ? blockedReason : NON_SETTER_TOOLTIP}
        </TooltipContent>
      </Tooltip>
    );
  }

  return (
    <TooltipProvider>
      <PropertySection title="Privacy" streamlined={streamlined}>
        <PropertyRow label="Visibility" wrap>
          <div className="flex w-full min-w-0 flex-col gap-1.5" data-testid="issue-privacy-section">
            <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
              {isPrivate ? (
                <>
                  <Lock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span>Private</span>
                </>
              ) : (
                <>
                  <Globe className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span>Public</span>
                </>
              )}
            </div>

            {isPrivate ? (
              <>
                {canManage ? (
                  grantsView.kind === "error" ? (
                    <div
                      className="flex items-center gap-1.5 min-w-0 text-xs text-destructive"
                      data-testid="issue-privacy-access-unavailable"
                    >
                      <span className="truncate">Access list unavailable</span>
                      <button
                        type="button"
                        className="shrink-0 underline underline-offset-2 hover:text-foreground"
                        onClick={() => grantsView.retry()}
                      >
                        Retry
                      </button>
                    </div>
                  ) : grantsView.kind === "loading" || grantsView.kind === "reconnecting" ? (
                    <div
                      className="text-xs text-muted-foreground"
                      data-testid="issue-privacy-access-loading"
                    >
                      Loading access…
                    </div>
                  ) : (
                    <div
                      className="flex items-center gap-1.5 min-w-0 text-xs text-muted-foreground"
                      data-testid="issue-privacy-access-summary"
                    >
                      {summaryPrincipals.length > 0 ? (
                        <div className="flex -space-x-1 shrink-0" aria-hidden="true">
                          {summaryPrincipals.slice(0, 3).map((principal) => (
                            <Avatar
                              key={principal.key}
                              size="sm"
                              className="size-4 ring-1 ring-background"
                            >
                              {principal.avatarUrl ? (
                                <AvatarImage src={principal.avatarUrl} alt="" />
                              ) : null}
                              <AvatarFallback className="text-(length:--text-nano)">
                                {principal.initials ?? principal.displayName.slice(0, 2).toUpperCase()}
                              </AvatarFallback>
                            </Avatar>
                          ))}
                        </div>
                      ) : null}
                      <span className="truncate">{accessSummaryText}</span>
                    </div>
                  )
                ) : (
                  <div
                    className="text-xs text-muted-foreground"
                    data-testid="issue-privacy-access-restricted"
                  >
                    Restricted to owner and invited members
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  {withTooltip(
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={!canManage}
                      onClick={() => setShareOpen(true)}
                    >
                      <Users className="h-3 w-3" aria-hidden="true" />
                      Share…
                    </Button>,
                  )}
                  {withTooltip(
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="text-destructive hover:text-destructive"
                      disabled={!canManage || Boolean(publicBlockedReason)}
                      onClick={() => setMakePublicOpen(true)}
                    >
                      <Globe className="h-3 w-3" aria-hidden="true" />
                      Make public
                    </Button>,
                    publicBlockedReason,
                  )}
                </div>
              </>
            ) : canManage ? (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={visibilityMutation.isPending}
                  onClick={() => visibilityMutation.mutate({ visibility: "private" })}
                >
                  <Lock className="h-3 w-3" aria-hidden="true" />
                  Make private
                </Button>
              </div>
            ) : null}
          </div>
        </PropertyRow>
      </PropertySection>

      {shareOpen && companyId ? (
        <Suspense fallback={null}>
          <LazyIssueShareSheet
            issueId={issue.id}
            companyId={companyId}
            canManage={canManage}
            open={shareOpen}
            onOpenChange={setShareOpen}
            implicitPrincipals={implicitPrincipals}
            constraints={constraintsQuery.data}
          />
        </Suspense>
      ) : null}

      <MakePublicAlertDialog
        open={makePublicOpen}
        onOpenChange={setMakePublicOpen}
        constraints={constraintsQuery.data}
        publicBlockedReason={publicBlockedReason}
        pending={visibilityMutation.isPending}
        onConfirm={({ cascadePrivateSubtasks }) => {
          visibilityMutation.mutate({
            visibility: "open",
            cascadePrivateSubtasks,
          });
        }}
      />
    </TooltipProvider>
  );
}
