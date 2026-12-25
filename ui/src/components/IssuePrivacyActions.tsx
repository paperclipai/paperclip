import { lazy, Suspense, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Globe, Lock, Users } from "lucide-react";
import type { Issue, IssuePrivacyConstraints, IssueVisibility } from "@paperclipai/shared";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { issuesApi } from "@/api/issues";
import { describeError } from "@/api/errors";
import { useToastActions } from "@/context/ToastContext";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { useQueryView } from "./QueryView";
import type { ShareSheetImplicitPrincipal } from "./IssueShareSheet";

const LazyIssueShareSheet = lazy(() =>
  import("./IssueShareSheet").then((m) => ({ default: m.IssueShareSheet })),
);

const MENU_ITEM_CLASS =
  "flex items-center gap-2 w-full px-2 py-1.5 text-xs rounded hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent";

export const NON_SETTER_TOOLTIP =
  "Only the task owner or an admin can change who can see this task.";

function formatNameList(names: string[]): string {
  const unique = [...new Set(names.filter(Boolean))];
  if (unique.length === 0) return "low-trust agents";
  if (unique.length === 1) return unique[0]!;
  if (unique.length === 2) return `${unique[0]} and ${unique[1]}`;
  return `${unique.slice(0, -1).join(", ")}, and ${unique[unique.length - 1]}`;
}

export function MakePublicAlertDialog({
  open,
  onOpenChange,
  constraints,
  publicBlockedReason,
  pending,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  constraints: IssuePrivacyConstraints | null | undefined;
  publicBlockedReason: string | null;
  pending: boolean;
  onConfirm: (options: { cascadePrivateSubtasks: boolean }) => void;
}) {
  const [cascadePrivateSubtasks, setCascadePrivateSubtasks] = useState(false);

  useEffect(() => {
    if (!open) setCascadePrivateSubtasks(false);
  }, [open]);

  const assignedLowTrustAgent = constraints?.assignedLowTrustAgent ?? null;
  const descendantLowTrustAssignees = constraints?.descendantLowTrustAssignees ?? [];
  const privateSubtaskCount = constraints?.privateSubtaskCount ?? 0;
  const linkedRestrictedDatabases = constraints?.linkedRestrictedDatabases ?? [];

  const affectedLowTrustNames = [
    ...(assignedLowTrustAgent ? [assignedLowTrustAgent.name] : []),
    ...(cascadePrivateSubtasks
      ? descendantLowTrustAssignees.map((entry) => entry.agentName)
      : []),
  ];
  const hasLowTrustImpact = affectedLowTrustNames.length > 0;

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Make this task public?</AlertDialogTitle>
          <AlertDialogDescription>
            Everyone in the company will be able to read this task, its comments, documents, and
            run history.{" "}
            {cascadePrivateSubtasks
              ? "Selected private subtasks will also become public. "
              : "Existing private subtasks keep their privacy. "}
            {constraints?.leavesPersonalProject
              ? "This task will also leave its personal project. " : null}
            <span className="font-semibold text-foreground">Content already seen by others cannot be taken back.</span>
          </AlertDialogDescription>
        </AlertDialogHeader>

        {hasLowTrustImpact ? (
          <div
            role="note"
            data-testid="make-public-low-trust-warning"
            className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-surface px-3 py-2 text-xs leading-relaxed text-foreground"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
            <span>
              Making this task public will lock{" "}
              <span className="font-semibold">{formatNameList(affectedLowTrustNames)}</span> out of
              writing and automatically unassign them.
            </span>
          </div>
        ) : null}

        {privateSubtaskCount > 0 ? (
          <label
            htmlFor="cascade-private-subtasks"
            className="flex items-start gap-2.5 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground cursor-pointer"
          >
            <Checkbox
              id="cascade-private-subtasks"
              checked={cascadePrivateSubtasks}
              onCheckedChange={(checked) => setCascadePrivateSubtasks(checked === true)}
              className="mt-0.5"
            />
            <span>
              Also make {privateSubtaskCount} private{" "}
              {privateSubtaskCount === 1 ? "subtask" : "subtasks"} public
            </span>
          </label>
        ) : null}

        {linkedRestrictedDatabases.length > 0 ? (
          <div
            role="note"
            data-testid="make-public-linked-databases-warning"
            className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-surface px-3 py-2 text-xs leading-relaxed text-foreground"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
            <span>
              Linked restricted{" "}
              {linkedRestrictedDatabases.length === 1 ? "database" : "databases"} (
              <span className="font-medium">
                {linkedRestrictedDatabases.map((db) => db.name).join(", ")}
              </span>
              ) will not be made public automatically. Granting a standard-trust agent access to
              them will block low-trust writes.
            </span>
          </div>
        ) : null}

        <AlertDialogFooter>
          <AlertDialogCancel>Keep private</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            onClick={(event) => {
              event.preventDefault();
              onConfirm({ cascadePrivateSubtasks });
            }}
            disabled={pending || Boolean(publicBlockedReason)}
          >
            {pending ? "Making public…" : "Make public"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * Privacy actions for the task `⋯` menu. Renders the menu buttons plus the
 * two dialogs. The render prop keeps this component outside the menu's
 * unmounting content, so dialogs survive the menu closing. `closeMenu` collapses the parent popover when an item that
 * opens a dialog is clicked.
 *
 * Setter rules (locked decision, server-gated via
 * `resolveManagedIssueForPrivacy`): only the responsible user + admins can
 * change visibility or grants. Non-setters see the items disabled with a
 * tooltip. Make-**public** always confirms (one-way disclosure); make-private
 * never does.
 */
export function IssuePrivacyActions({
  issue,
  companyId,
  canManage,
  closeMenu,
  implicitPrincipals = [],
  children,
}: {
  issue: Pick<Issue, "id" | "identifier" | "visibility"> & Partial<Pick<Issue, "privacyParentIssueId" | "projectId">>;
  companyId: string;
  canManage: boolean;
  closeMenu: () => void;
  implicitPrincipals?: ShareSheetImplicitPrincipal[];
  children: (menuItems: React.ReactNode) => React.ReactNode;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [shareOpen, setShareOpen] = useState(false);
  const [makePublicOpen, setMakePublicOpen] = useState(false);
  const isPrivate = issue.visibility === "private";
  const constraintsQuery = useQuery({
    queryKey: [...queryKeys.issues.privacyConstraints(issue.id), issue.privacyParentIssueId ?? null, issue.projectId ?? null],
    queryFn: () => issuesApi.privacyConstraints(issue.id),
    enabled: canManage && isPrivate,
  });
  const constraintsView = useQueryView(constraintsQuery);
  const publicBlockedReason = constraintsView.kind === "error"
    ? "Couldn't check task privacy. Retry before making this task public."
    : constraintsView.kind === "loading" || constraintsView.kind === "reconnecting" || constraintsView.isFetching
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
      // Privacy can change descendants and remove a task from a private project.
      queryClient.invalidateQueries({ queryKey: ["issues"] });
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all(companyId) });
      if (issue.identifier) {
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issue.identifier) });
      }
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.accessGrants(issue.id) });
      setMakePublicOpen(false);
      pushToast({
        title: variables.visibility === "private" ? "Task is now private" : "Task is now public",
        tone: "success",
      });
    },
    onError: (error) => {
      pushToast({ title: "Couldn't change visibility", body: describeError(error).body, tone: "error" });
    },
  });

  function withTooltip(node: React.ReactNode, blockedReason?: string | null) {
    if (canManage && !blockedReason) return node;
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="block w-full" tabIndex={0}>{node}</span>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs text-xs">{canManage ? blockedReason : NON_SETTER_TOOLTIP}</TooltipContent>
      </Tooltip>
    );
  }

  return (
    <TooltipProvider>
      {children(isPrivate ? (
        <>
          {withTooltip(
            <button
              type="button"
              className={MENU_ITEM_CLASS}
              disabled={!canManage}
              onClick={() => {
                closeMenu();
                setShareOpen(true);
              }}
            >
              <Users className="h-4 w-4" aria-hidden="true" /> Share…
            </button>,
          )}
          {withTooltip(
            <button
              type="button"
              className={cn(MENU_ITEM_CLASS, "text-destructive")}
              disabled={!canManage || Boolean(publicBlockedReason)}
              onClick={() => {
                closeMenu();
                setMakePublicOpen(true);
              }}
            >
              <Globe className="h-4 w-4" aria-hidden="true" /> Make public
            </button>,
            publicBlockedReason,
          )}
          {canManage && constraintsView.kind === "error" ? (
            <button type="button" className={MENU_ITEM_CLASS} onClick={() => {
              constraintsView.retry();
            }}>Retry access check</button>
          ) : null}
        </>
      ) : (
        withTooltip(
          <button
            type="button"
            className={MENU_ITEM_CLASS}
            disabled={!canManage || visibilityMutation.isPending}
            onClick={() => {
              closeMenu();
              visibilityMutation.mutate({ visibility: "private" });
            }}
          >
            <Lock className="h-4 w-4" aria-hidden="true" /> Make private
          </button>,
        )
      ))}

      {shareOpen ? (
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
