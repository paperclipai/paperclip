import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Bot, Globe, Lock, Trash2, UserPlus } from "lucide-react";
import type {
  RecordDatabase,
  RecordDatabaseAccessMode,
  RecordDatabaseLowTrustWriteLockWarning,
  RecordDatabasePermission,
  RecordDatabasePermissionGrantDto,
} from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { recordsApi } from "@/api/records";
import {
  renderAccessIdentity,
  type AccessSelectOption,
} from "@/components/AccessSelectIdentity";
import { AgentAvatar } from "@/components/AgentAvatar";
import { Identity } from "@/components/Identity";
import { TeamBadge } from "@/components/teams/TeamBadge";
import { useTeamsEnabled } from "@/hooks/useTeamsEnabled";
import { useQueryView } from "@/components/QueryView";
import {
  SearchableSelect,
  type SearchableSelectGroup,
} from "@/components/SearchableSelect";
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
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/select";
import { useToastActions } from "@/context/ToastContext";
import {
  agentVisibilityFromPermissions,
  currentBoardAccessQueryOptions,
  isSharedAgentVisibility,
} from "@/lib/issuePrivacy";
import { getTrustPreset } from "@/lib/trust-policy-ui";
import { queryKeys } from "@/lib/queryKeys";
import {
  canShareWithTeam,
  isCompanyAdminAccess,
  teamsListQueryOptions,
} from "@/lib/teams-query";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

export type DatabaseShareLevel = "view" | "edit" | "manage";

const SHARE_LEVEL_LABELS: Record<DatabaseShareLevel, string> = {
  view: "Can view",
  edit: "Can edit",
  manage: "Can manage",
};

export function permissionToShareLevel(
  perm: Pick<
    RecordDatabasePermission,
    "canCreate" | "canUpdate" | "canDelete" | "canManageSchema"
  >,
): DatabaseShareLevel {
  if (perm.canManageSchema) return "manage";
  if (perm.canUpdate || perm.canCreate || perm.canDelete) return "edit";
  return "view";
}

export function shareLevelToGrantFlags(level: DatabaseShareLevel): Pick<
  RecordDatabasePermissionGrantDto,
  "canRead" | "canCreate" | "canUpdate" | "canDelete" | "canManageSchema"
> {
  if (level === "manage") {
    return {
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      canManageSchema: true,
    };
  }
  if (level === "edit") {
    return {
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      canManageSchema: false,
    };
  }
  return {
    canRead: true,
    canCreate: false,
    canUpdate: false,
    canDelete: false,
    canManageSchema: false,
  };
}

export function permissionRowToGrantDto(
  perm: Pick<
    RecordDatabasePermission,
    | "principalType"
    | "principalId"
    | "canRead"
    | "canCreate"
    | "canUpdate"
    | "canDelete"
    | "canManageSchema"
  >,
): RecordDatabasePermissionGrantDto {
  return {
    principalType: perm.principalType,
    principalId: perm.principalId,
    canRead: perm.canRead,
    canCreate: perm.canCreate,
    canUpdate: perm.canUpdate,
    canDelete: perm.canDelete,
    canManageSchema: perm.canManageSchema,
  };
}

const HUMAN_ONLY_ROLE_IDS = new Set(["user", "owner", "admin", "operator", "member", "viewer"]);

function formatLowTrustAgentNames(warning: RecordDatabaseLowTrustWriteLockWarning): string {
  const list =
    warning.affectedLowTrustAgentNames.length > 0
      ? warning.affectedLowTrustAgentNames
      : warning.affectedLowTrustAgentIds;
  const unique = [...new Set(list.filter(Boolean))];
  if (unique.length === 0) return "low-trust agents";
  if (unique.length === 1) return unique[0]!;
  if (unique.length === 2) return `${unique[0]} and ${unique[1]}`;
  return `${unique.slice(0, -1).join(", ")}, and ${unique[unique.length - 1]}`;
}

function isNonHumanRoleId(roleId: string): boolean {
  const normalized = roleId.trim().toLowerCase();
  return normalized === "*" || normalized === "agent" || !HUMAN_ONLY_ROLE_IDS.has(normalized);
}

export function LowTrustWriteLockWarningBanner({
  warning,
  scopeLabel = "this database",
}: {
  warning: RecordDatabaseLowTrustWriteLockWarning;
  scopeLabel?: string;
}) {
  return (
    <div
      role="alert"
      data-testid="db-low-trust-write-lock-warning"
      className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-surface px-3 py-2 text-xs leading-relaxed text-foreground"
    >
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
      <span>
        Granting a standard-trust agent read access will block{" "}
        <span className="font-semibold">{formatLowTrustAgentNames(warning)}</span> from writing to{" "}
        {scopeLabel}.
      </span>
    </div>
  );
}

export interface OpenDatabaseConfirmDialogProps {
  databaseName: string;
  title?: string;
  description?: string;
  notice?: string | null;
  open: boolean;
  pending?: boolean;
  lowTrustWriteLockWarning?: RecordDatabaseLowTrustWriteLockWarning;
  lowTrustScopeLabel?: string;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

export function OpenDatabaseConfirmDialog({
  databaseName,
  title,
  description,
  notice = null,
  open,
  pending = false,
  lowTrustWriteLockWarning,
  lowTrustScopeLabel,
  onOpenChange,
  onConfirm,
}: OpenDatabaseConfirmDialogProps) {
  const showLowTrustWarning = Boolean(
    lowTrustWriteLockWarning && lowTrustWriteLockWarning.affectedLowTrustAgentIds.length > 0,
  );
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className={ANALYTICS_WORK_CONTENT_CLASS}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title ?? `Open ${databaseName} to the company?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {description ??
              "Everyone in the company and its agents will be able to browse and edit records in this database."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {notice ? (
          <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            {notice}
          </p>
        ) : null}
        {showLowTrustWarning && lowTrustWriteLockWarning ? (
          <LowTrustWriteLockWarningBanner
            warning={lowTrustWriteLockWarning}
            scopeLabel={lowTrustScopeLabel}
          />
        ) : null}
        <AlertDialogFooter className="sm:justify-between">
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction disabled={pending} onClick={onConfirm}>
            {pending ? "Opening…" : "Open to company"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export interface DatabaseShareDialogProps {
  companyId: string;
  database:
    | (Pick<
        RecordDatabase,
        | "id"
        | "path"
        | "name"
        | "accessMode"
        | "createdByUserId"
        | "effectivePermissions"
      > & {
        createdByAgentId?: string | null;
      })
    | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function DatabaseShareDialog({
  companyId,
  database,
  open,
  onOpenChange,
}: DatabaseShareDialogProps) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const { enabled: teamsEnabled } = useTeamsEnabled();

  const [selection, setSelection] = useState("");
  const [inviteLevel, setInviteLevel] = useState<DatabaseShareLevel>("edit");
  const [confirmOpenCompany, setConfirmOpenCompany] = useState(false);

  const dbId = database?.id ?? "";
  const permissionsKey = queryKeys.records.permissions(companyId, dbId);

  const permissionsQuery = useQuery({
    queryKey: permissionsKey,
    queryFn: () => recordsApi.getPermissions(companyId, dbId),
    enabled: Boolean(open && companyId && dbId),
  });
  const directoryQuery = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId || "__none__"),
    queryFn: () => accessApi.listUserDirectory(companyId),
    enabled: Boolean(open && companyId),
  });
  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(companyId || "__none__"),
    queryFn: () => agentsApi.list(companyId),
    enabled: Boolean(open && companyId),
  });
  const teamsQuery = useQuery({
    ...teamsListQueryOptions(companyId || "__none__"),
    enabled: Boolean(open && companyId && teamsEnabled),
  });
  const boardAccessQuery = useQuery(
    currentBoardAccessQueryOptions({ enabled: Boolean(open && companyId && teamsEnabled) }),
  );
  const isCompanyAdmin = useMemo(
    () => isCompanyAdminAccess(boardAccessQuery.data, companyId),
    [boardAccessQuery.data, companyId],
  );

  const permissionsView = useQueryView(permissionsQuery);
  const directoryView = useQueryView(directoryQuery);
  const agentsView = useQueryView(agentsQuery);
  const teamsView = useQueryView(teamsQuery);

  const accessMode: RecordDatabaseAccessMode =
    permissionsQuery.data?.accessMode ?? database?.accessMode ?? "company_open";
  const isPrivate = accessMode === "restricted";
  const effectivePermissions =
    permissionsQuery.data?.effectivePermissions ?? database?.effectivePermissions;
  const canManage = effectivePermissions?.manage_schema !== false;
  const canEditRecords = Boolean(
    effectivePermissions?.create ||
      effectivePermissions?.update ||
      effectivePermissions?.delete,
  );
  const permissions = permissionsQuery.data?.permissions ?? [];
  const ownerUserId = database?.createdByUserId ?? null;
  const createdByAgentId = database?.createdByAgentId ?? null;

  const usersById = useMemo(() => {
    const map = new Map<
      string,
      { id: string; name: string; email: string | null; image: string | null }
    >();
    for (const entry of directoryQuery.data?.users ?? []) {
      if (!entry.user) continue;
      map.set(entry.user.id, {
        id: entry.user.id,
        name: entry.user.name ?? entry.user.email ?? entry.user.id,
        email: entry.user.email ?? null,
        image: entry.user.image ?? null,
      });
    }
    return map;
  }, [directoryQuery.data?.users]);

  const agentsById = useMemo(() => {
    const map = new Map<string, NonNullable<typeof agentsQuery.data>[number]>();
    for (const agent of agentsQuery.data ?? []) {
      map.set(agent.id, agent);
    }
    return map;
  }, [agentsQuery.data]);

  const teamsById = useMemo(() => {
    const map = new Map<string, NonNullable<typeof teamsQuery.data>["teams"][number]>();
    for (const team of teamsQuery.data?.teams ?? []) {
      map.set(team.id, team);
    }
    return map;
  }, [teamsQuery.data?.teams]);

  const activePrincipalKeys = useMemo(() => {
    const keys = new Set(
      permissions.map((perm) => `${perm.principalType}:${perm.principalId}`),
    );
    if (ownerUserId) {
      keys.add(`user:${ownerUserId}`);
    }
    return keys;
  }, [ownerUserId, permissions]);

  const pickerGroups = useMemo<
    SearchableSelectGroup<string, AccessSelectOption>[]
  >(() => {
    const people = (directoryQuery.data?.users ?? [])
      .filter(
        (entry) =>
          entry.user && !activePrincipalKeys.has(`user:${entry.user.id}`),
      )
      .map((entry) => {
        const displayName =
          entry.user!.name ?? entry.user!.email ?? "Unknown user";
        return {
          key: `user:${entry.user!.id}`,
          value: `user:${entry.user!.id}`,
          label: displayName,
          searchText: entry.user!.email ?? "",
          identity: (
            <Identity
              name={displayName}
              avatarUrl={entry.user!.image}
              size="sm"
            />
          ),
        };
      });

    const agentOptions = (agentsQuery.data ?? [])
      .filter((agent) => !activePrincipalKeys.has(`agent:${agent.id}`))
      .map((agent) => ({
        key: `agent:${agent.id}`,
        value: `agent:${agent.id}`,
        label: agent.name,
        identity: (
          <>
            <AgentAvatar agent={agent} size={24} />
            <span className="truncate">{agent.name}</span>
          </>
        ),
      }));

    const teamOptions = teamsEnabled
      ? (teamsQuery.data?.teams ?? [])
          .filter(
            (team) =>
              canShareWithTeam(team, isCompanyAdmin) && !activePrincipalKeys.has(`team:${team.id}`),
          )
          .map((team) => ({
            key: `team:${team.id}`,
            value: `team:${team.id}`,
            label: team.name,
            identity: (
              <>
                <TeamBadge size="sm" />
                <span className="truncate">{team.name}</span>
              </>
            ),
          }))
      : [];

    return [
      ...(teamOptions.length
        ? [{ id: "teams", label: "Teams", options: teamOptions }]
        : []),
      ...(people.length
        ? [{ id: "people", label: "People", options: people }]
        : []),
      ...(agentOptions.length
        ? [{ id: "agents", label: "Agents", options: agentOptions }]
        : []),
    ];
  }, [activePrincipalKeys, agentsQuery.data, directoryQuery.data?.users, isCompanyAdmin, teamsEnabled, teamsQuery.data?.teams]);

  const selectedAgent = selection.startsWith("agent:")
    ? agentsById.get(selection.slice("agent:".length)) ?? null
    : null;
  const selectedTeam = selection.startsWith("team:")
    ? teamsById.get(selection.slice("team:".length)) ?? null
    : null;
  const selectedRoleId = selection.startsWith("role:")
    ? selection.slice("role:".length)
    : null;
  const sharingWithSharedAgent = Boolean(
    isPrivate &&
      selectedAgent &&
      isSharedAgentVisibility(
        agentVisibilityFromPermissions(selectedAgent.permissions),
      ),
  );
  const lowTrustWriteLockWarning = permissionsQuery.data?.lowTrustWriteLockWarning;
  const selectedGrantsStandardTrustRead = Boolean(
    (selectedAgent && getTrustPreset(selectedAgent.permissions) === "standard") ||
      (selectedTeam && (selectedTeam.standardTrustAgentCount ?? 0) > 0) ||
      (selectedRoleId !== null && isNonHumanRoleId(selectedRoleId)),
  );
  const showAddLowTrustWriteLockWarning = Boolean(
    isPrivate &&
      lowTrustWriteLockWarning &&
      lowTrustWriteLockWarning.affectedLowTrustAgentIds.length > 0 &&
      selectedGrantsStandardTrustRead,
  );

  const savePermissionsMutation = useMutation({
    mutationFn: ({
      nextAccessMode,
      nextGrants,
    }: {
      nextAccessMode: RecordDatabaseAccessMode;
      nextGrants: RecordDatabasePermissionGrantDto[];
      toastTitle?: string;
    }) =>
      recordsApi.putPermissions(companyId, dbId, {
        accessMode: nextAccessMode,
        permissions: nextGrants,
      }),
    onSuccess: async (_result, variables) => {
      await queryClient.invalidateQueries({ queryKey: permissionsKey });
      await queryClient.invalidateQueries({
        queryKey: queryKeys.records.all(companyId),
      });
      if (variables.toastTitle) {
        pushToast({ title: variables.toastTitle, tone: "success" });
      }
    },
    onError: (err) => {
      pushToast({
        title: "Couldn't update database access",
        body: describeError(err).body,
        tone: "error",
      });
    },
  });

  if (!database) return null;

  const permissionsReady = permissionsQuery.isSuccess;
  const permissionsMutationDisabled =
    !permissionsReady || savePermissionsMutation.isPending;
  const currentGrants = permissions.map(permissionRowToGrantDto);

  const handleMakePrivate = () => {
    if (!permissionsReady) return;
    savePermissionsMutation.mutate({
      nextAccessMode: "restricted",
      nextGrants: currentGrants,
      toastTitle: `${database.name} is now private`,
    });
  };

  const handleConfirmOpenCompany = () => {
    if (!permissionsReady) return;
    savePermissionsMutation.mutate(
      {
        nextAccessMode: "company_open",
        nextGrants: currentGrants,
        toastTitle: `${database.name} is now open to the company`,
      },
      {
        onSuccess: () => {
          setConfirmOpenCompany(false);
        },
      },
    );
  };

  const handleAddMember = () => {
    if (!permissionsReady || !selection) return;
    const colonIdx = selection.indexOf(":");
    if (colonIdx <= 0) return;
    const principalType = selection.slice(0, colonIdx) as "user" | "agent" | "team";
    const principalId = selection.slice(colonIdx + 1);
    const nextGrants: RecordDatabasePermissionGrantDto[] = [
      ...currentGrants.filter(
        (g) =>
          !(g.principalType === principalType && g.principalId === principalId),
      ),
      {
        principalType,
        principalId,
        ...shareLevelToGrantFlags(inviteLevel),
      },
    ];
    savePermissionsMutation.mutate(
      {
        nextAccessMode: "restricted",
        nextGrants,
        toastTitle: "Database access updated",
      },
      {
        onSuccess: () => {
          setSelection("");
        },
      },
    );
  };

  const handleChangeMemberLevel = (
    perm: RecordDatabasePermission,
    nextLevel: DatabaseShareLevel,
  ) => {
    if (!permissionsReady) return;
    const nextGrants = currentGrants.map((g) =>
      g.principalType === perm.principalType &&
      g.principalId === perm.principalId
        ? {
            principalType: g.principalType,
            principalId: g.principalId,
            ...shareLevelToGrantFlags(nextLevel),
          }
        : g,
    );
    savePermissionsMutation.mutate({
      nextAccessMode: accessMode,
      nextGrants,
    });
  };

  const handleRemoveMember = (perm: RecordDatabasePermission) => {
    if (!permissionsReady) return;
    const nextGrants = currentGrants.filter(
      (g) =>
        !(
          g.principalType === perm.principalType &&
          g.principalId === perm.principalId
        ),
    );
    savePermissionsMutation.mutate({
      nextAccessMode: accessMode,
      nextGrants,
      toastTitle: "Access removed",
    });
  };

  const ownerUser = ownerUserId ? usersById.get(ownerUserId) : undefined;
  const ownerDisplayName = ownerUser?.name ?? "Workspace owner";
  const creatorAgent = createdByAgentId ? agentsById.get(createdByAgentId) : undefined;
  const nonOwnerPermissions = permissions.filter(
    (perm) => !(perm.principalType === "user" && perm.principalId === ownerUserId),
  );

  const directoryLoading = [
    directoryView.kind,
    agentsView.kind,
    ...(teamsEnabled ? [teamsView.kind] : []),
  ].some((kind) => ["loading", "reconnecting"].includes(kind));
  const permissionsWaiting = ["loading", "reconnecting"].includes(
    permissionsView.kind,
  );

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setSelection("");
          }
          onOpenChange(nextOpen);
        }}
      >
        <DialogContent className={cn("sm:max-w-md", ANALYTICS_WORK_CONTENT_CLASS)}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {isPrivate ? (
                <Lock
                  className="size-4 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
              ) : (
                <Globe
                  className="size-4 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
              )}
              <span className="truncate">Share {database.name}</span>
            </DialogTitle>
            <DialogDescription className="sr-only">
              Manage who can view or edit {database.name}.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/30 px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">
                  {isPrivate ? "Private" : "Open to company"}
                </div>
                <div className="text-xs text-muted-foreground">
                  {isPrivate
                    ? teamsEnabled
                      ? "Only invited people, agents, and teams"
                      : "Only invited people and agents"
                    : "Everyone in the company can access"}
                </div>
              </div>

              {canManage ? (
                isPrivate ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={permissionsMutationDisabled}
                    onClick={() => setConfirmOpenCompany(true)}
                  >
                    <Globe className="size-3.5" aria-hidden="true" />
                    Open to company…
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={permissionsMutationDisabled}
                    onClick={handleMakePrivate}
                  >
                    <Lock className="size-3.5" aria-hidden="true" />
                    Make private
                  </Button>
                )
              ) : null}
            </div>

            {!canManage ? (
              <p
                data-testid="db-share-readonly-notice"
                className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
              >
                {canEditRecords
                  ? "You have edit access. Ask an owner or manager of this database to change permissions."
                  : "You have view-only access. Ask an owner or manager of this database to change permissions."}
              </p>
            ) : null}

            {!isPrivate &&
            permissionsQuery.data?.parentNamespaceAccessMode === "restricted" &&
            permissionsQuery.data.parentNamespacePath ? (
              <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                This database is open to the company, overriding the private{" "}
                <span className="font-mono text-foreground">
                  {permissionsQuery.data.parentNamespacePath}
                </span>{" "}
                namespace.
              </p>
            ) : null}

            {isPrivate ? (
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

                {canManage ? (
                  <div className="flex items-center gap-1.5">
                    <SearchableSelect
                      value={selection}
                      groups={pickerGroups}
                      renderValue={(option) =>
                        option
                          ? renderAccessIdentity(option)
                          : teamsEnabled
                            ? "Add a person, agent, or team"
                            : "Add a person or agent"
                      }
                      renderOption={renderAccessIdentity}
                      onValueChange={setSelection}
                      placeholder={teamsEnabled ? "Add a person, agent, or team" : "Add a person or agent"}
                      triggerAriaLabel={teamsEnabled ? "Add a person, agent, or team" : "Add a person or agent"}
                      searchPlaceholder={teamsEnabled ? "Search people, agents, and teams" : "Search people and agents"}
                      emptyMessage="No more members to add"
                      loading={directoryLoading}
                      disablePortal
                      className="min-w-0 flex-1"
                    />
                    <NativeSelect
                      aria-label="Invite access level"
                      value={inviteLevel}
                      onChange={(e) =>
                        setInviteLevel(e.target.value as DatabaseShareLevel)
                      }
                      className="h-9 w-auto shrink-0 py-1 text-base whitespace-nowrap md:text-xs"
                    >
                      <option value="edit">Can edit</option>
                      <option value="view">Can view</option>
                      <option value="manage">Can manage</option>
                    </NativeSelect>
                    <Button
                      type="button"
                      size="sm"
                      disabled={
                        !selection || permissionsMutationDisabled
                      }
                      onClick={handleAddMember}
                    >
                      <UserPlus className="size-3.5" aria-hidden="true" />
                      Add
                    </Button>
                  </div>
                ) : null}

                {showAddLowTrustWriteLockWarning && lowTrustWriteLockWarning ? (
                  <LowTrustWriteLockWarningBanner warning={lowTrustWriteLockWarning} />
                ) : null}

                {sharingWithSharedAgent ? (
                  <p className="rounded-md border border-border bg-muted px-3 py-2 text-xs text-foreground">
                    This shared agent can retain private database context in its
                    memory and workspace for later runs. Removing access cannot
                    erase what it has already learned.
                  </p>
                ) : null}

                {!ownerUserId ? (
                  <p
                    data-testid="db-share-no-human-owner"
                    className="text-xs text-muted-foreground"
                  >
                    {creatorAgent
                      ? `Created by ${creatorAgent.name} · No human owner`
                      : createdByAgentId
                        ? "Created by an agent · No human owner"
                        : "No human owner"}
                  </p>
                ) : null}

                <div
                  aria-label="Database access members"
                  className="divide-y divide-border/60"
                >
                  {ownerUserId ? (
                    <div className="flex items-center justify-between gap-3 py-2">
                      <div className="min-w-0 flex-1">
                        <Identity
                          name={ownerDisplayName}
                          avatarUrl={ownerUser?.image ?? null}
                          size="sm"
                        />
                      </div>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        Owner
                      </span>
                    </div>
                  ) : null}

                  {nonOwnerPermissions.map((perm) => {
                    const level = permissionToShareLevel(perm);
                    const user =
                      perm.principalType === "user"
                        ? usersById.get(perm.principalId)
                        : undefined;
                    const agent =
                      perm.principalType === "agent"
                        ? agentsById.get(perm.principalId)
                        : undefined;
                    const team =
                      perm.principalType === "team"
                        ? teamsById.get(perm.principalId)
                        : undefined;
                    const displayLabel =
                      perm.principalType === "user"
                        ? (user?.name ?? perm.principalId)
                        : perm.principalType === "agent"
                          ? (agent?.name ?? perm.principalId)
                          : perm.principalType === "team"
                            ? (team?.name ?? "Team")
                            : `${perm.principalId} role`;

                    return (
                      <div
                        key={perm.id}
                        className="flex items-center justify-between gap-2 py-2"
                      >
                        <div className="min-w-0 flex-1">
                          {perm.principalType === "user" ? (
                            <Identity
                              name={displayLabel}
                              avatarUrl={user?.image ?? null}
                              size="sm"
                            />
                          ) : perm.principalType === "agent" ? (
                            <div className="flex min-w-0 items-center gap-2">
                              {agent ? (
                                <AgentAvatar agent={agent} size={24} />
                              ) : (
                                <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-muted-foreground">
                                  <Bot className="size-3.5" aria-hidden="true" />
                                </span>
                              )}
                              <div className="min-w-0">
                                <div className="truncate text-sm text-foreground">
                                  {displayLabel}
                                </div>
                                <div className="text-xs text-muted-foreground">
                                  Agent
                                </div>
                              </div>
                            </div>
                          ) : perm.principalType === "team" ? (
                            <div className="flex min-w-0 items-center gap-2">
                              <TeamBadge size="sm" />
                              <div className="min-w-0">
                                <div className="truncate text-sm text-foreground">
                                  {displayLabel}
                                </div>
                                <div className="text-xs text-muted-foreground">
                                  Team
                                </div>
                              </div>
                            </div>
                          ) : (
                            <div className="min-w-0">
                              <div className="truncate text-sm font-medium capitalize text-foreground">
                                {perm.principalId}
                              </div>
                              <div className="text-xs text-muted-foreground">
                                Company role
                              </div>
                            </div>
                          )}
                        </div>

                        {canManage ? (
                          <div className="flex shrink-0 items-center gap-1">
                            <NativeSelect
                              aria-label={`Access level for ${displayLabel}`}
                              value={level}
                              disabled={permissionsMutationDisabled}
                              onChange={(e) =>
                                handleChangeMemberLevel(
                                  perm,
                                  e.target.value as DatabaseShareLevel,
                                )
                              }
                              className="h-7 w-auto shrink-0 py-0.5 text-base whitespace-nowrap md:text-xs"
                            >
                              <option value="edit">Can edit</option>
                              <option value="view">Can view</option>
                              <option value="manage">Can manage</option>
                            </NativeSelect>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`Remove ${displayLabel}`}
                              disabled={permissionsMutationDisabled}
                              onClick={() => handleRemoveMember(perm)}
                            >
                              <Trash2 className="size-3.5" aria-hidden="true" />
                            </Button>
                          </div>
                        ) : (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {SHARE_LEVEL_LABELS[level]}
                          </span>
                        )}
                      </div>
                    );
                  })}

                  {permissionsWaiting ? (
                    <p className="py-2.5 text-xs text-muted-foreground">
                      Loading access…
                    </p>
                  ) : null}

                  {permissionsView.kind === "error" ? (
                    <p className="py-2.5 text-xs text-destructive">
                      Couldn&apos;t load database access.
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>

      <OpenDatabaseConfirmDialog
        databaseName={database.name}
        notice={
          permissionsQuery.data?.parentNamespaceAccessMode === "restricted" &&
          permissionsQuery.data.parentNamespacePath
            ? `This database is inside the private ${permissionsQuery.data.parentNamespacePath} namespace. Opening it overrides namespace privacy for this database only.`
            : null
        }
        open={confirmOpenCompany}
        pending={savePermissionsMutation.isPending}
        lowTrustWriteLockWarning={lowTrustWriteLockWarning}
        onOpenChange={setConfirmOpenCompany}
        onConfirm={handleConfirmOpenCompany}
      />
    </>
  );
}
