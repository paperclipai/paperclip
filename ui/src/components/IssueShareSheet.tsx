import { AgentAvatar } from "./AgentAvatar";
import { Identity } from "./Identity";
import { renderAccessIdentity, type AccessSelectOption } from "./AccessSelectIdentity";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  Folder,
  Lock,
  RotateCcw,
  UserPlus,
  Users,
} from "lucide-react";
import type {
  IssueAccessGrant,
  IssueAccessGrantSource,
  IssuePrivacyConstraints,
} from "@paperclipai/shared";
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
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { SearchableSelect, type SearchableSelectGroup } from "@/components/SearchableSelect";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { agentsApi } from "@/api/agents";
import { accessApi } from "@/api/access";
import { issuesApi } from "@/api/issues";
import { TeamBadge } from "@/components/teams/TeamBadge";
import { useToastActions } from "@/context/ToastContext";
import { useTeamsEnabled } from "@/hooks/useTeamsEnabled";
import { queryKeys } from "@/lib/queryKeys";
import {
  canShareWithTeam,
  isCompanyAdminAccess,
  teamsListQueryOptions,
} from "@/lib/teams-query";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";
import {
  agentVisibilityFromPermissions,
  currentBoardAccessQueryOptions,
  grantIsRevocable,
  isSharedAgentVisibility,
  issueAccessGrantsQueryOptions,
} from "@/lib/issuePrivacy";
import { getTrustPreset } from "@/lib/trust-policy-ui";

/**
 * A role-based principal that can read the task by virtue of *who they are*
 * (responsible user, creator, current assignee) rather than an explicit grant.
 * Implicit principals are shown with a muted role badge and have NO revoke —
 * you change their access by changing the role, not from the share sheet.
 * The caller derives these (it holds the agent/user directories); the sheet
 * only renders them.
 */
export interface ShareSheetImplicitPrincipal {
  id: string;
  displayName: string;
  roleLabel: string;
  subtitle?: string | null;
  avatarUrl?: string | null;
  initials?: string | null;
}

interface SourceBadgeSpec {
  label: string;
  icon: typeof UserPlus;
  className: string;
}

// Source labels and icons distinguish access reasons; colors use semantic tokens.
const SOURCE_BADGES: Record<IssueAccessGrantSource, SourceBadgeSpec> = {
  owner: { label: "task owner", icon: Lock, className: "border-border bg-muted text-muted-foreground" },
  explicit: {
    label: "shared directly",
    icon: UserPlus,
    className:
      "border-primary/30 bg-primary/10 text-primary",
  },
  assignment: {
    label: "via assignment",
    icon: Check,
    className:
      "border-border bg-secondary text-secondary-foreground",
  },
  project: {
    label: "via project",
    icon: Folder,
    className:
      "border-border bg-accent text-accent-foreground",
  },
  team: {
    label: "via team",
    icon: Users,
    className:
      "border-border bg-secondary text-secondary-foreground",
  },
};

function SourceBadge({ source }: { source: IssueAccessGrantSource }) {
  const spec = SOURCE_BADGES[source];
  const Icon = spec.icon;
  return (
    <span
      data-testid={`grant-source-badge-${source}`}
      data-source={source}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-(length:--text-nano) font-medium leading-tight",
        spec.className,
      )}
    >
      <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
      {spec.label}
    </span>
  );
}

function PrincipalAvatar({
  displayName,
  avatarUrl,
  initials,
}: {
  displayName: string;
  avatarUrl?: string | null;
  initials?: string | null;
}) {
  return (
    <Avatar size="sm" className="mt-0.5" aria-hidden="true">
      {avatarUrl ? <AvatarImage src={avatarUrl} alt="" /> : null}
      <AvatarFallback>{initials ?? displayName.slice(0, 2).toUpperCase()}</AvatarFallback>
    </Avatar>
  );
}

// The named type ladder in index.css explicitly prefers Tailwind text-xs and
// text-sm for its 12px and 14px tiers; these are the shared scale tokens.
function RowShell({
  avatar,
  title,
  subtitle,
  badge,
  action,
}: {
  avatar: React.ReactNode;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  badge?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex items-start gap-2.5 py-2">
      {avatar}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate text-sm font-medium">{title}</span>
          {badge}
        </div>
        {subtitle ? <div className="truncate text-xs text-muted-foreground">{subtitle}</div> : null}
      </div>
      {action ? <div className="shrink-0 self-center">{action}</div> : null}
    </div>
  );
}

function formatAgentNameList(names: string[]): string {
  const unique = [...new Set(names.filter(Boolean))];
  if (unique.length === 0) return "low-trust agents";
  if (unique.length === 1) return unique[0]!;
  if (unique.length === 2) return `${unique[0]} and ${unique[1]}`;
  return `${unique.slice(0, -1).join(", ")}, and ${unique[unique.length - 1]}`;
}

export function IssueShareSheet({
  issueId,
  companyId,
  canManage,
  open,
  onOpenChange,
  aclDescription = "Sharing grants access to this task and its descendants, including comments, documents, and run history. Parents and siblings need separate access.",
  implicitPrincipals = [],
  constraints,
  initialView = "list",
  initialAddSelection = "",
}: {
  issueId: string;
  companyId: string;
  canManage: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  aclDescription?: string;
  implicitPrincipals?: ShareSheetImplicitPrincipal[];
  constraints?: IssuePrivacyConstraints | null;
  /** Initial panel — `add` opens straight into the add flow (stories/tests). */
  initialView?: "list" | "add";
  /** Pre-selected add subject (`type:id`), used by stories/tests to show the caution. */
  initialAddSelection?: string;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const { enabled: teamsEnabled } = useTeamsEnabled();
  const [view, setView] = useState<"list" | "add">(initialView);
  const [addSelection, setAddSelection] = useState<string>(initialAddSelection);
  const [selectedReferencedIssueIds, setSelectedReferencedIssueIds] = useState<string[]>([]);
  const [revokeTarget, setRevokeTarget] = useState<IssueAccessGrant | null>(null);

  const grantsQuery = useQuery(
    issueAccessGrantsQueryOptions({ issueId, enabled: open }),
  );
  const constraintsQuery = useQuery({
    queryKey: queryKeys.issues.privacyConstraints(issueId),
    queryFn: () => issuesApi.privacyConstraints(issueId),
    enabled: open && canManage && constraints === undefined && Boolean(issuesApi.privacyConstraints),
  });
  const effectiveConstraints = constraints ?? constraintsQuery.data ?? null;
  const directoryQuery = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId),
    queryFn: () => accessApi.listUserDirectory(companyId),
    enabled: open && view === "add" && canManage,
  });
  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: open && view === "add" && canManage,
  });
  const teamsQuery = useQuery({
    ...teamsListQueryOptions(companyId),
    enabled: open && view === "add" && canManage && teamsEnabled,
  });
  const boardAccessQuery = useQuery(
    currentBoardAccessQueryOptions({ enabled: open && view === "add" && canManage && teamsEnabled }),
  );
  const directoryView = useQueryView(directoryQuery);
  const agentsView = useQueryView(agentsQuery);
  const teamsView = useQueryView(teamsQuery);
  const isCompanyAdmin = useMemo(
    () => isCompanyAdminAccess(boardAccessQuery.data, companyId),
    [boardAccessQuery.data, companyId],
  );

  const activeGrants = useMemo(
    () => (grantsQuery.data ?? []).filter((grant) => grant.revokedAt === null),
    [grantsQuery.data],
  );
  const grantedSubjectKeys = useMemo(
    () => new Set(activeGrants.filter((grant) => !grant.inherited && grant.source !== "project")
      .map((grant) => `${grant.subjectType}:${grant.subjectId}`)),
    [activeGrants],
  );

  const addMutation = useMutation({
    mutationFn: (payload: {
      subjectType: "user" | "agent" | "team";
      subjectId: string;
      includeReferencedIssueIds?: string[];
    }) => issuesApi.createAccessGrant(issueId, payload),
    onSuccess: () => {
      // A task grant also changes descendant access and cached task discovery.
      queryClient.invalidateQueries({ queryKey: ["issues"] });
      setAddSelection("");
      setSelectedReferencedIssueIds([]);
      setView("list");
      pushToast({ title: "Access granted", tone: "success" });
    },
    onError: (error) => {
      pushToast({ title: "Couldn't add access", body: (error as Error).message, tone: "error" });
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (grant: IssueAccessGrant) => issuesApi.revokeAccessGrant(issueId, grant.id),
    onSuccess: () => {
      // A task grant also changes descendant access and cached task discovery.
      queryClient.invalidateQueries({ queryKey: ["issues"] });
      setRevokeTarget(null);
      pushToast({ title: "Access revoked", tone: "success" });
    },
    onError: (error) => {
      pushToast({ title: "Couldn't revoke access", body: (error as Error).message, tone: "error" });
    },
  });

  // Candidate subjects for the "Add someone" combobox, minus anyone who already
  // holds a direct grant on this task. Inherited/project access can be supplemented
  // with an independent child grant before broader access is removed. Value encodes both type and id: `type:id`.
  const addGroups = useMemo<SearchableSelectGroup<string, AccessSelectOption>[]>(() => {
    const users = (directoryQuery.data?.users ?? [])
      .filter((entry) => entry.user && !grantedSubjectKeys.has(`user:${entry.user.id}`))
      .map((entry) => ({
        key: `user:${entry.user!.id}`,
        value: `user:${entry.user!.id}`,
        label: entry.user!.name ?? entry.user!.email ?? "Unknown user",
        searchText: [entry.user!.name, entry.user!.email].filter(Boolean).join(" "),
        identity: <Identity name={entry.user!.name ?? entry.user!.email ?? "Unknown user"} avatarUrl={entry.user!.image} size="sm" />,
      }));
    const agents = (agentsQuery.data ?? [])
      .filter((agent) => !grantedSubjectKeys.has(`agent:${agent.id}`))
      .map((agent) => ({
        key: `agent:${agent.id}`,
        value: `agent:${agent.id}`,
        label: agent.name,
        searchText: agent.name,
        identity: <><AgentAvatar agent={agent} size={24} /><span className="truncate">{agent.name}</span></>,
      }));
    const teamOptions = teamsEnabled
      ? (teamsQuery.data?.teams ?? [])
          .filter(
            (team) =>
              canShareWithTeam(team, isCompanyAdmin) && !grantedSubjectKeys.has(`team:${team.id}`),
          )
          .map((team) => ({
            key: `team:${team.id}`,
            value: `team:${team.id}`,
            label: team.name,
            searchText: team.name,
            identity: <><TeamBadge size="sm" /><span className="truncate">{team.name}</span></>,
          }))
      : [];
    const groups: SearchableSelectGroup<string, AccessSelectOption>[] = [];
    if (teamOptions.length > 0) groups.push({ id: "teams", label: "Teams", options: teamOptions });
    if (users.length > 0) groups.push({ id: "people", label: "People", options: users });
    if (agents.length > 0) groups.push({ id: "agents", label: "Agents", options: agents });
    return groups;
  }, [directoryQuery.data, agentsQuery.data, isCompanyAdmin, teamsEnabled, teamsQuery.data?.teams, grantedSubjectKeys]);

  const selectedAgent = useMemo(() => {
    if (!addSelection.startsWith("agent:")) return null;
    const agentId = addSelection.slice("agent:".length);
    return (agentsQuery.data ?? []).find((candidate) => candidate.id === agentId) ?? null;
  }, [addSelection, agentsQuery.data]);

  const selectedTeam = useMemo(() => {
    if (!addSelection.startsWith("team:")) return null;
    const teamId = addSelection.slice("team:".length);
    return (teamsQuery.data?.teams ?? []).find((candidate) => candidate.id === teamId) ?? null;
  }, [addSelection, teamsQuery.data?.teams]);

  // Is the currently-selected add subject a *shared* agent? Drives the caution.
  const selectedSharedAgentName = useMemo(() => {
    if (!selectedAgent) return null;
    return isSharedAgentVisibility(agentVisibilityFromPermissions(selectedAgent.permissions))
      ? selectedAgent.name
      : null;
  }, [selectedAgent]);

  const isSelectedStandardTrustAgent = Boolean(
    selectedAgent && getTrustPreset(selectedAgent.permissions) === "standard",
  );
  const isSelectedStandardTrustTeam = Boolean(
    selectedTeam && (selectedTeam.standardTrustAgentCount ?? 0) > 0,
  );

  const affectedLowTrustNames = useMemo(() => {
    const names: string[] = [];
    if (effectiveConstraints?.assignedLowTrustAgent) {
      names.push(effectiveConstraints.assignedLowTrustAgent.name);
    }
    const shareDescendantNames = (
      effectiveConstraints as
        | (IssuePrivacyConstraints & { shareDescendantLowTrustAgentNames?: string[] })
        | null
    )?.shareDescendantLowTrustAgentNames;
    if (shareDescendantNames && shareDescendantNames.length > 0) {
      names.push(...shareDescendantNames);
    } else {
      for (const entry of effectiveConstraints?.descendantLowTrustAssignees ?? []) {
        names.push(entry.agentName);
      }
    }
    return [...new Set(names.filter(Boolean))];
  }, [effectiveConstraints]);

  const referencedPrivateIssues = effectiveConstraints?.referencedPrivateIssues ?? [];
  const linkedRestrictedDatabases = effectiveConstraints?.linkedRestrictedDatabases ?? [];

  const showLowTrustAutoUnassignWarning =
    affectedLowTrustNames.length > 0 &&
    (isSelectedStandardTrustAgent || isSelectedStandardTrustTeam || !addSelection);

  function resetAndClose(next: boolean) {
    if (!next) {
      setView("list");
      setAddSelection("");
      setSelectedReferencedIssueIds([]);
      setRevokeTarget(null);
    }
    onOpenChange(next);
  }

  function submitAdd() {
    if (!addSelection) return;
    const [subjectType, subjectId] = addSelection.split(/:(.+)/) as ["user" | "agent" | "team", string];
    if (!subjectId) return;
    addMutation.mutate({
      subjectType,
      subjectId,
      ...(selectedReferencedIssueIds.length > 0
        ? { includeReferencedIssueIds: selectedReferencedIssueIds }
        : {}),
    });
  }

  function toggleReferencedIssue(id: string, checked: boolean) {
    setSelectedReferencedIssueIds((current) =>
      checked
        ? current.includes(id) ? current : [...current, id]
        : current.filter((item) => item !== id),
    );
  }

  const grantsView = useQueryView(grantsQuery);
  const isLoading = grantsQuery.isLoading || grantsView.kind === "reconnecting";
  const loadFailed = grantsView.kind === "error";
  const isEmpty = !isLoading && !loadFailed && activeGrants.length === 0 && implicitPrincipals.length === 0;

  return (
    <Dialog open={open} onOpenChange={resetAndClose}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Lock className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            Who can access this task
          </DialogTitle>
          <DialogDescription>{aclDescription}</DialogDescription>
        </DialogHeader>

        {view === "list" ? (
          <div className="space-y-1">
            {isLoading ? (
              <div className="space-y-2 py-1" data-testid="share-sheet-loading">
                {[0, 1, 2].map((row) => (
                  <div key={row} className="flex items-center gap-2.5 py-1">
                    <Skeleton className="h-6 w-6 rounded-full" />
                    <div className="flex-1 space-y-1.5">
                      <Skeleton className="h-3 w-32" />
                      <Skeleton className="h-2.5 w-20" />
                    </div>
                  </div>
                ))}
              </div>
            ) : loadFailed ? (
              <div data-testid="share-sheet-error">
                <QueryErrorState
                  error={grantsQuery.error}
                  action="load access"
                  onRetry={grantsView.retry}
                  retrying={grantsView.isFetching}
                />
              </div>
            ) : isEmpty ? (
              <p className="py-3 text-sm text-muted-foreground" data-testid="share-sheet-empty">
                Only you can see this task.
              </p>
            ) : (
              <div className="divide-y divide-border/60">
                {implicitPrincipals.filter(principal => !activeGrants.some(grant => grant.subjectId === principal.id || `${grant.subjectType}:${grant.subjectId}` === principal.id)).map((principal) => (
                  <RowShell
                    key={`implicit:${principal.id}`}
                    avatar={
                      <PrincipalAvatar
                        displayName={principal.displayName}
                        avatarUrl={principal.avatarUrl}
                        initials={principal.initials}
                      />
                    }
                    title={principal.displayName}
                    subtitle={principal.subtitle ?? undefined}
                    badge={
                      <span className="inline-flex shrink-0 items-center rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-(length:--text-nano) font-medium text-muted-foreground">
                        {principal.roleLabel}
                      </span>
                    }
                  />
                ))}
                {activeGrants.map((grant) => {
                  const displayName = grant.subjectDisplayName ?? "Unknown";
                  const implicitPrincipal = implicitPrincipals.find(principal =>
                    principal.id === `${grant.subjectType}:${grant.subjectId}`);
                  const revocable = canManage && !grant.inherited && grantIsRevocable(grant.source);
                  const granter = grant.source === "explicit" ? "Shared" : "Granted";
                  return (
                    <RowShell
                      key={grant.id}
                      avatar={
                        grant.subjectType === "team" ? (
                          <TeamBadge size="sm" className="mt-0.5" />
                        ) : (
                          <PrincipalAvatar
                            displayName={displayName}
                            avatarUrl={grant.subjectAvatarUrl}
                            initials={grant.subjectInitials}
                          />
                        )
                      }
                      title={displayName}
                      subtitle={implicitPrincipal ? `${implicitPrincipal.roleLabel} — access remains while this role applies` : grant.inherited ? "Inherited access — managed at its source" : `${granter} ${timeAgo(grant.createdAt)}`}
                      badge={<SourceBadge source={grant.source} />}
                      action={
                        revocable ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="text-muted-foreground hover:text-destructive"
                            onClick={() => setRevokeTarget(grant)}
                          >
                            {implicitPrincipal ? "Remove saved grant" : "Revoke"}
                          </Button>
                        ) : grant.source === "project" ? (
                          <span className="text-(length:--text-nano) text-muted-foreground">
                            project-managed
                          </span>
                        ) : null
                      }
                    />
                  );
                })}
              </div>
            )}

            {canManage ? (
              <div className="pt-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full"
                  onClick={() => setView("add")}
                  disabled={isLoading}
                >
                  <UserPlus className="h-3.5 w-3.5" aria-hidden="true" /> Add someone
                </Button>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="space-y-3">
            {directoryView.kind === "error" ||
            agentsView.kind === "error" ||
            (teamsEnabled && teamsView.kind === "error") ? (
              <div className="flex items-center justify-between gap-2 text-xs text-destructive">
                <span>
                  {teamsEnabled && teamsView.kind === "error" && directoryView.kind !== "error" && agentsView.kind !== "error"
                    ? "Couldn't load teams."
                    : "Couldn't load the company directory."}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    if (directoryView.kind === "error") directoryView.retry();
                    if (agentsView.kind === "error") agentsView.retry();
                    if (teamsEnabled && teamsView.kind === "error") teamsView.retry();
                  }}
                >
                  Retry
                </Button>
              </div>
            ) : null}
            <SearchableSelect
              value={addSelection}
              groups={addGroups}
              renderValue={(option) => option ? renderAccessIdentity(option) : teamsEnabled ? "Choose a person, agent, or team…" : "Choose a person or agent…"}
              renderOption={renderAccessIdentity}
              onValueChange={(value) => setAddSelection(value)}
              placeholder={teamsEnabled ? "Choose a person, agent, or team…" : "Choose a person or agent…"}
              searchPlaceholder={teamsEnabled ? "Search people, agents, and teams…" : "Search people and agents…"}
              loading={directoryQuery.isLoading || agentsQuery.isLoading || (teamsEnabled && teamsQuery.isLoading)}
              loadingMessage="Loading directory…"
              emptyMessage="No one left to add."
              triggerClassName="w-full"
            />

            {addSelection || affectedLowTrustNames.length > 0 ? (
              <div
                role="note"
                data-testid="whole-thread-exposure-notice"
                className="flex items-start gap-2 rounded-md border border-border bg-muted/60 px-3 py-2 text-xs leading-relaxed text-foreground"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
                <span>
                  Sharing exposes the full thread, comments, documents, attachments, and run history.
                </span>
              </div>
            ) : null}

            {showLowTrustAutoUnassignWarning ? (
              <div
                role="note"
                aria-label="Low-trust agent write-lock warning"
                data-testid="low-trust-share-warning"
                className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-surface px-3 py-2 text-xs leading-relaxed text-foreground"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
                <span>
                  {isSelectedStandardTrustTeam && selectedTeam ? (
                    <>
                      Sharing with <span className="font-semibold">{selectedTeam.name}</span>{" "}
                      (which includes standard-trust agents) will lock{" "}
                      <span className="font-semibold">{formatAgentNameList(affectedLowTrustNames)}</span>{" "}
                      out of writing and automatically unassign them.
                    </>
                  ) : (
                    <>
                      Sharing with a standard-trust agent will lock{" "}
                      <span className="font-semibold">{formatAgentNameList(affectedLowTrustNames)}</span>{" "}
                      out of writing and automatically unassign them.
                    </>
                  )}
                </span>
              </div>
            ) : null}

            {selectedSharedAgentName ? (
              <div
                role="note"
                aria-label="Shared agent caution"
                data-testid="shared-agent-caution"
                className="flex items-start gap-2 rounded-md border border-border bg-muted px-3 py-2 text-xs leading-relaxed text-foreground"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  <span className="font-semibold">Shared agent.</span> {selectedSharedAgentName}'s
                  memory &amp; workspace may carry residual private context from this task into its
                  later runs for other people. Grant only if that's acceptable.
                </span>
              </div>
            ) : null}

            {referencedPrivateIssues.length > 0 ? (
              <div
                data-testid="referenced-private-issues-section"
                className="space-y-1.5 rounded-md border border-border bg-muted/30 px-3 py-2.5"
              >
                <div className="text-xs font-medium text-foreground">
                  Also share referenced private tasks
                </div>
                <div className="space-y-1.5">
                  {referencedPrivateIssues.map((refIssue) => {
                    const checked = selectedReferencedIssueIds.includes(refIssue.id);
                    const checkboxId = `share-referenced-issue-${refIssue.id}`;
                    return (
                      <label
                        key={refIssue.id}
                        htmlFor={checkboxId}
                        className="flex items-start gap-2 text-xs text-foreground cursor-pointer"
                      >
                        <Checkbox
                          id={checkboxId}
                          checked={checked}
                          onCheckedChange={(next) => toggleReferencedIssue(refIssue.id, next === true)}
                          className="mt-0.5"
                        />
                        <span className="min-w-0 leading-snug">
                          {refIssue.identifier ? (
                            <span className="font-mono text-muted-foreground mr-1.5">
                              {refIssue.identifier}
                            </span>
                          ) : null}
                          <span>{refIssue.title}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {linkedRestrictedDatabases.length > 0 ? (
              <div
                role="note"
                data-testid="linked-restricted-databases-warning"
                className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-surface px-3 py-2 text-xs leading-relaxed text-foreground"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
                <span>
                  Linked restricted{" "}
                  {linkedRestrictedDatabases.length === 1 ? "database" : "databases"} (
                  <span className="font-medium">
                    {linkedRestrictedDatabases.map((db) => db.name).join(", ")}
                  </span>
                  ) are not shared automatically. Granting a standard-trust agent access to them
                  will block low-trust writes.
                </span>
              </div>
            ) : null}

            <div className="flex items-center justify-between gap-2 pt-1">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setView("list");
                  setAddSelection("");
                  setSelectedReferencedIssueIds([]);
                }}
              >
                Back
              </Button>
              <Button size="sm" onClick={submitAdd} disabled={!addSelection || addMutation.isPending}>
                {addMutation.isPending ? "Adding…" : "Add"}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>

      <AlertDialog
        open={revokeTarget !== null}
        onOpenChange={(next) => {
          if (!next) setRevokeTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove {revokeTarget?.subjectDisplayName ?? "this subject"}'s saved grant?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This removes this grant and the access it supplies to this task's descendants.
              Ownership, current assignment, project membership, inherited access, or another grant
              can still provide access. Revoking access does <span className="font-semibold">not</span> erase
              content already seen or retained in an agent's memory.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(event) => {
                event.preventDefault();
                if (revokeTarget) revokeMutation.mutate(revokeTarget);
              }}
              disabled={revokeMutation.isPending}
            >
              {revokeMutation.isPending ? "Removing…" : "Remove grant"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  );
}
