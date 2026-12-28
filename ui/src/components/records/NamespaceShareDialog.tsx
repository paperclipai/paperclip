import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Globe, Lock, Trash2, UserPlus } from "lucide-react";
import type {
  RecordDatabaseAccessMode,
  RecordDatabaseNamespacePermission,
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
import {
  LowTrustWriteLockWarningBanner,
  OpenDatabaseConfirmDialog,
  permissionRowToGrantDto,
  permissionToShareLevel,
  shareLevelToGrantFlags,
  type DatabaseShareLevel,
} from "./DatabaseShareDialog";

const SHARE_LEVEL_LABELS: Record<DatabaseShareLevel, string> = {
  view: "Can view",
  edit: "Can edit",
  manage: "Can manage",
};

const HUMAN_ONLY_ROLE_IDS = new Set([
  "user",
  "owner",
  "admin",
  "operator",
  "member",
  "viewer",
]);

function isNonHumanRoleId(roleId: string): boolean {
  const normalized = roleId.trim().toLowerCase();
  return normalized === "*" || normalized === "agent" || !HUMAN_ONLY_ROLE_IDS.has(normalized);
}

export interface NamespaceShareDialogProps {
  companyId: string;
  folderPrefix: string | null;
  initialAccessMode?: RecordDatabaseAccessMode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function NamespaceShareDialog({
  companyId,
  folderPrefix,
  initialAccessMode = "company_open",
  open,
  onOpenChange,
}: NamespaceShareDialogProps) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const { enabled: teamsEnabled } = useTeamsEnabled();

  const [selection, setSelection] = useState("");
  const [inviteLevel, setInviteLevel] = useState<DatabaseShareLevel>("edit");
  const [confirmOpenCompany, setConfirmOpenCompany] = useState(false);

  const prefix = folderPrefix ?? "";
  const permissionsKey = queryKeys.records.folderPermissions(companyId, prefix);

  const permissionsQuery = useQuery({
    queryKey: permissionsKey,
    queryFn: () => recordsApi.getFolderPermissions(companyId, prefix),
    enabled: Boolean(open && companyId && prefix),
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
    permissionsQuery.data?.accessMode ?? initialAccessMode;
  const isPrivate = accessMode === "restricted";
  const canManage = permissionsQuery.data?.canManage ?? true;
  const permissions = permissionsQuery.data?.permissions ?? [];
  const managedDatabaseCount = permissionsQuery.data?.managedDatabaseCount ?? 0;
  const customDatabaseCount = permissionsQuery.data?.customDatabaseCount ?? 0;
  const ownerUserId = permissionsQuery.data?.createdByUserId ?? null;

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
              canShareWithTeam(team, isCompanyAdmin) &&
              !activePrincipalKeys.has(`team:${team.id}`),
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
  }, [
    activePrincipalKeys,
    agentsQuery.data,
    directoryQuery.data?.users,
    isCompanyAdmin,
    teamsEnabled,
    teamsQuery.data?.teams,
  ]);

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
      recordsApi.putFolderPermissions(companyId, {
        prefix,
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
        title: "Couldn't update namespace access",
        body: describeError(err).body,
        tone: "error",
      });
    },
  });

  if (!folderPrefix) return null;

  const permissionsReady = permissionsQuery.isSuccess;
  const permissionsMutationDisabled =
    !permissionsReady || savePermissionsMutation.isPending;
  const currentGrants = permissions.map(permissionRowToGrantDto);

  const handleMakePrivate = () => {
    if (!permissionsReady) return;
    savePermissionsMutation.mutate({
      nextAccessMode: "restricted",
      nextGrants: currentGrants,
      toastTitle: `${folderPrefix} is now private`,
    });
  };

  const handleConfirmOpenCompany = () => {
    if (!permissionsReady) return;
    savePermissionsMutation.mutate(
      {
        nextAccessMode: "company_open",
        nextGrants: currentGrants,
        toastTitle: `${folderPrefix} is now open to the company`,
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
        toastTitle: "Namespace access updated",
      },
      {
        onSuccess: () => {
          setSelection("");
        },
      },
    );
  };

  const handleChangeMemberLevel = (
    perm: RecordDatabaseNamespacePermission,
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

  const handleRemoveMember = (perm: RecordDatabaseNamespacePermission) => {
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

  const scopeLabel =
    managedDatabaseCount === 1
      ? `Applies to 1 database in ${folderPrefix} and any new databases created here.`
      : `Applies to all ${managedDatabaseCount} databases in ${folderPrefix} and any new databases created here.`;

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
              <span className="truncate font-mono text-base">{folderPrefix}</span>
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              {permissionsReady ? scopeLabel : `Manage who can access databases in ${folderPrefix}.`}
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

            {permissionsReady && customDatabaseCount > 0 ? (
              <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                {customDatabaseCount === 1
                  ? `1 database in ${folderPrefix} has custom access. Changes here will sync all ${managedDatabaseCount} databases in this namespace.`
                  : `${customDatabaseCount} databases in ${folderPrefix} have custom access. Changes here will sync all ${managedDatabaseCount} databases in this namespace.`}
              </p>
            ) : null}

            {isPrivate ? (
              <div className="space-y-3">
                {directoryView.kind === "error" ||
                agentsView.kind === "error" ||
                (teamsEnabled && teamsView.kind === "error") ? (
                  <div className="flex items-center justify-between gap-2 text-xs text-destructive">
                    <span>
                      {teamsEnabled &&
                      teamsView.kind === "error" &&
                      directoryView.kind !== "error" &&
                      agentsView.kind !== "error"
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
                      placeholder={
                        teamsEnabled
                          ? "Add a person, agent, or team"
                          : "Add a person or agent"
                      }
                      triggerAriaLabel={
                        teamsEnabled
                          ? "Add a person, agent, or team"
                          : "Add a person or agent"
                      }
                      searchPlaceholder={
                        teamsEnabled
                          ? "Search people, agents, and teams"
                          : "Search people and agents"
                      }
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
                      disabled={!selection || permissionsMutationDisabled}
                      onClick={handleAddMember}
                    >
                      <UserPlus className="size-3.5" aria-hidden="true" />
                      Add
                    </Button>
                  </div>
                ) : null}

                {showAddLowTrustWriteLockWarning && lowTrustWriteLockWarning ? (
                  <LowTrustWriteLockWarningBanner
                    warning={lowTrustWriteLockWarning}
                    scopeLabel="databases in this namespace"
                  />
                ) : null}

                {sharingWithSharedAgent ? (
                  <p className="rounded-md border border-border bg-muted px-3 py-2 text-xs text-foreground">
                    This shared agent can retain private database context in its
                    memory and workspace for later runs. Removing access cannot
                    erase what it has already learned.
                  </p>
                ) : null}

                <div
                  aria-label="Namespace access members"
                  className="divide-y divide-border/60"
                >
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
                      Couldn&apos;t load namespace access.
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>

      <OpenDatabaseConfirmDialog
        databaseName={folderPrefix}
        title={`Open ${folderPrefix} to the company?`}
        description={`Everyone in the company and its agents will be able to browse and edit databases in ${folderPrefix}.`}
        open={confirmOpenCompany}
        pending={savePermissionsMutation.isPending}
        lowTrustWriteLockWarning={lowTrustWriteLockWarning}
        lowTrustScopeLabel="databases in this namespace"
        onOpenChange={setConfirmOpenCompany}
        onConfirm={handleConfirmOpenCompany}
      />
    </>
  );
}
