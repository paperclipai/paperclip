import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Globe, Lock, Plus, Share2, Users, X } from "lucide-react";
import type {
  Agent,
  CompanySecret,
  SecretAccessLevel,
  SecretAccessMember,
  SecretVisibility,
} from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { describeError } from "@/api/errors";
import { secretsApi } from "@/api/secrets";
import { companyUserDirectoryQueryOptions } from "@/lib/companyUserDirectoryQuery";
import { AgentAvatar } from "@/components/AgentAvatar";
import { AgentMultiSelect } from "@/components/AgentMultiSelect";
import { Identity } from "@/components/Identity";
import {
  ResourceAccessAudiencePicker,
  ResourceShareDialog,
} from "@/components/teams/ResourceAccessAudiencePicker";
import { TeamBadge } from "@/components/teams/TeamBadge";
import type {
  ResourceAccessCandidate,
  ResourceAccessEntity,
  ResourceAccessLevel,
  ResourceAccessValue,
} from "@/components/teams/types";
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
import { Checkbox } from "@/components/ui/checkbox";
import { RadioCardGroup } from "@/components/ui/radio-card";
import { useToastActions } from "@/context/ToastContext";
import { useTeamsEnabled } from "@/hooks/useTeamsEnabled";
import {
  agentVisibilityFromPermissions,
  currentBoardAccessQueryOptions,
  isSharedAgentVisibility,
} from "@/lib/issuePrivacy";
import { queryKeys } from "@/lib/queryKeys";
import { SECRETS_READ_QUERY_OPTIONS } from "@/lib/secrets-queries";
import { canShareWithTeam, isCompanyAdminAccess, teamsListQueryOptions } from "@/lib/teams-query";
import { ENV_KEY_PATTERN } from "./agent-secret-access";

export const SECRET_ACCESS_LEVEL_OPTIONS: ReadonlyArray<{
  value: ResourceAccessLevel;
  label: string;
}> = [
  { value: "use", label: "Can use" },
  { value: "manage", label: "Can manage" },
];

export const SECRET_SHARED_AGENT_WARNING =
  "This shared agent won't receive this secret when working for unauthorized people, but files or notes it writes in a shared workspace could persist across runs. Use a dedicated private agent or isolated workspace for high-sensitivity credentials.";

export function isCompanySecretRestricted(
  secret: Pick<CompanySecret, "visibility" | "scope">,
): boolean {
  return (
    secret.visibility === "private" ||
    secret.scope === "team" ||
    secret.scope === "restricted"
  );
}

export function formatSecretAccessSummary(secret: CompanySecret): {
  restricted: boolean;
  orphaned: boolean;
  label: string;
} {
  if (!isCompanySecretRestricted(secret)) {
    return {
      restricted: false,
      orphaned: false,
      label: "Open to company",
    };
  }

  if (secret.isOrphaned) {
    return {
      restricted: true,
      orphaned: true,
      label: "Restricted · Orphaned",
    };
  }

  const summary = secret.accessSummary;
  if (!summary) {
    return {
      restricted: true,
      orphaned: false,
      label: "Restricted",
    };
  }

  const parts: string[] = [];
  if (summary.teamCount === 1 && summary.ownerTeamName) {
    parts.push(summary.ownerTeamName);
  } else if (summary.teamCount > 0) {
    parts.push(`${summary.teamCount} ${summary.teamCount === 1 ? "team" : "teams"}`);
  }
  if (summary.userCount > 0) {
    parts.push(`${summary.userCount} ${summary.userCount === 1 ? "person" : "people"}`);
  }
  if (summary.agentCount > 0) {
    parts.push(`${summary.agentCount} ${summary.agentCount === 1 ? "agent" : "agents"}`);
  }

  return {
    restricted: true,
    orphaned: false,
    label: parts.length > 0 ? `Restricted · ${parts.join(" · ")}` : "Restricted",
  };
}

const EMPTY_EXCLUDED_USER_IDS: readonly string[] = [];

function useSecretAccessCandidates({
  companyId,
  agents,
  active,
  excludeUserIds = EMPTY_EXCLUDED_USER_IDS,
}: {
  companyId: string;
  agents: readonly Agent[];
  active: boolean;
  excludeUserIds?: readonly string[];
}) {
  const { enabled: teamsEnabled } = useTeamsEnabled();

  const boardAccessQuery = useQuery({
    ...currentBoardAccessQueryOptions({ enabled: Boolean(companyId && active) }),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const baseDirectoryOptions = companyUserDirectoryQueryOptions(companyId || undefined, {
    enabled: Boolean(companyId && active),
  });
  const directoryQuery = useQuery({
    ...baseDirectoryOptions,
    queryFn: (ctx) =>
      typeof accessApi.listUserDirectory === "function"
        ? baseDirectoryOptions.queryFn!(ctx)
        : Promise.resolve({ users: [] }),
  });

  const teamsQuery = useQuery({
    ...teamsListQueryOptions(companyId),
    enabled: Boolean(companyId && active && teamsEnabled),
  });

  const currentUserId = boardAccessQuery.data?.userId ?? null;
  const currentUserDisplayName =
    boardAccessQuery.data?.user?.name?.trim() ||
    boardAccessQuery.data?.user?.email?.trim() ||
    "You";
  const currentUserAvatarUrl = boardAccessQuery.data?.user?.image ?? null;
  const isCompanyAdmin = useMemo(
    () => isCompanyAdminAccess(boardAccessQuery.data, companyId),
    [boardAccessQuery.data, companyId],
  );

  const candidates = useMemo<ResourceAccessCandidate[]>(() => {
    const excludedUsers = new Set(excludeUserIds);
    const peopleCandidates: ResourceAccessCandidate[] = (directoryQuery.data?.users ?? [])
      .filter((entry) => entry.status === "active" && !excludedUsers.has(entry.principalId))
      .map((entry) => {
        const displayName =
          entry.user?.name?.trim() || entry.user?.email?.trim() || entry.principalId;
        return {
          entityType: "user" as const,
          entityId: entry.principalId,
          displayName,
          searchText: [entry.user?.name, entry.user?.email].filter(Boolean).join(" "),
          avatarUrl: entry.user?.image ?? null,
        };
      });

    const agentCandidates: ResourceAccessCandidate[] = agents
      .filter((agent) => agent.status !== "terminated")
      .map((agent) => ({
        entityType: "agent" as const,
        entityId: agent.id,
        displayName: agent.name,
        appearance: agent.appearance ?? null,
        isSharedAgent: isSharedAgentVisibility(
          agentVisibilityFromPermissions(agent.permissions),
        ),
      }));

    const teamCandidates: ResourceAccessCandidate[] = teamsEnabled
      ? (teamsQuery.data?.teams ?? [])
          .filter((team) => !team.archivedAt && canShareWithTeam(team, isCompanyAdmin))
          .map((team) => ({
            entityType: "team" as const,
            entityId: team.id,
            displayName: team.name,
            memberCount: team.humanCount + team.agentCount,
            isLowTrustPod: team.isLowTrustPod,
          }))
      : [];

    return [...teamCandidates, ...peopleCandidates, ...agentCandidates];
  }, [agents, directoryQuery.data?.users, excludeUserIds, isCompanyAdmin, teamsEnabled, teamsQuery.data?.teams]);

  return {
    teamsEnabled,
    currentUserId,
    currentUserDisplayName,
    currentUserAvatarUrl,
    isCompanyAdmin,
    candidates,
    teams: teamsQuery.data?.teams ?? [],
    directoryUsers: directoryQuery.data?.users ?? [],
  };
}

export interface CreateSecretAccessSectionProps {
  companyId: string;
  secretName: string;
  envKey: string;
  agents: readonly Agent[];
  agentsLoading: boolean;
  visibility: SecretVisibility;
  onVisibilityChange: (visibility: SecretVisibility) => void;
  draftEntities: ResourceAccessEntity[];
  onDraftEntitiesChange: (entities: ResourceAccessEntity[]) => void;
  draftTeamEnvDelivery: Readonly<Record<string, boolean>>;
  onToggleTeamEnvDelivery: (teamId: string, deliver: boolean) => void;
  openAgentIds: Set<string>;
  onOpenAgentIdsChange: (next: Set<string>) => void;
  disabled?: boolean;
  accessError?: string | null;
}

export function CreateSecretAccessSection({
  companyId,
  secretName,
  envKey,
  agents,
  agentsLoading,
  visibility,
  onVisibilityChange,
  draftEntities,
  onDraftEntitiesChange,
  draftTeamEnvDelivery,
  onToggleTeamEnvDelivery,
  openAgentIds,
  onOpenAgentIdsChange,
  disabled = false,
  accessError,
}: CreateSecretAccessSectionProps) {
  const {
    teamsEnabled,
    currentUserId,
    currentUserDisplayName,
    currentUserAvatarUrl,
    candidates,
  } = useSecretAccessCandidates({
    companyId,
    agents,
    active: true,
  });

  const filteredCandidates = useMemo(
    () =>
      currentUserId
        ? candidates.filter(
            (candidate) =>
              !(candidate.entityType === "user" && candidate.entityId === currentUserId),
          )
        : candidates,
    [candidates, currentUserId],
  );

  const ownerEntity = useMemo<ResourceAccessEntity>(
    () => ({
      id: `owner:user:${currentUserId ?? "self"}`,
      entityType: "user",
      entityId: currentUserId ?? "self",
      displayName: currentUserDisplayName === "You" ? "You" : `${currentUserDisplayName} (you)`,
      avatarUrl: currentUserAvatarUrl,
      isOwner: true,
      ownerLabel: "Owner · Can manage",
      accessLevel: "manage",
    }),
    [currentUserAvatarUrl, currentUserDisplayName, currentUserId],
  );

  const pickerValue = useMemo<ResourceAccessValue>(
    () => ({
      visibility: "private",
      entities: [ownerEntity, ...draftEntities],
    }),
    [draftEntities, ownerEntity],
  );

  const previewEnvKey = envKey || "SECRET_KEY";

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <p className="text-sm font-medium">Who can access it</p>
        <RadioCardGroup
          ariaLabel="Who can access it"
          className="grid-cols-1 sm:grid-cols-2"
          disabled={disabled}
          value={visibility}
          onValueChange={(next) => onVisibilityChange(next as SecretVisibility)}
          options={[
            {
              value: "private",
              title: "Restricted",
              description: teamsEnabled
                ? "Only you and the people, agents, or teams you choose."
                : "Only you and the people or agents you choose.",
              icon: <Lock className="h-4 w-4" />,
            },
            {
              value: "open",
              title: "Open to company",
              description: "Any member can view metadata and bind it to agents.",
              icon: <Globe className="h-4 w-4" />,
            },
          ]}
        />
      </div>

      {visibility === "private" ? (
        <div className="rounded-md border border-border p-3">
          <ResourceAccessAudiencePicker
            resourceName={secretName.trim() || "New secret"}
            candidates={filteredCandidates}
            value={pickerValue}
            onChange={(next) => {
              onDraftEntitiesChange(next.entities.filter((entity) => !entity.isOwner));
            }}
            hideVisibilityToggle
            accessLevelOptions={SECRET_ACCESS_LEVEL_OPTIONS}
            defaultInviteLevel="use"
            lockAgentAccessLevel="use"
            includeTeamsInCopy={teamsEnabled}
            sharedAgentWarning={SECRET_SHARED_AGENT_WARNING}
            disabled={disabled}
            renderEntityExtra={(entity) => {
              if (entity.isOwner) return null;
              if (entity.entityType === "team") {
                const checked = Boolean(draftTeamEnvDelivery[entity.entityId]);
                return (
                  <label className="mt-1.5 flex cursor-pointer items-center gap-2 pl-8 text-xs text-muted-foreground">
                    <Checkbox
                      checked={checked}
                      disabled={disabled}
                      onCheckedChange={(next) =>
                        onToggleTeamEnvDelivery(entity.entityId, next === true)
                      }
                    />
                    <span>
                      Deliver as <code className="font-mono text-foreground">{previewEnvKey}</code>{" "}
                      to all agents in this team
                    </span>
                  </label>
                );
              }
              if (entity.entityType === "agent") {
                return (
                  <p className="mt-1 pl-8 text-xs text-muted-foreground">
                    Receives <code className="font-mono text-foreground">{previewEnvKey}</code> when
                    working for authorized people.
                  </p>
                );
              }
              return null;
            }}
          />
          {accessError ? (
            <p className="mt-2 text-xs text-destructive" role="alert">
              {accessError}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <p className="text-sm font-medium">
            Agents that can use it{" "}
            <span className="font-normal text-muted-foreground">(optional)</span>
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {agents
              .filter((agent) => openAgentIds.has(agent.id))
              .map((agent) => (
                <span
                  key={agent.id}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border pl-1.5 pr-1 text-sm"
                >
                  <AgentAvatar agent={agent} size={20} />
                  {agent.name}
                  <button
                    type="button"
                    className="rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
                    aria-label={`Remove ${agent.name}`}
                    onClick={() => {
                      const next = new Set(openAgentIds);
                      next.delete(agent.id);
                      onOpenAgentIdsChange(next);
                    }}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </span>
              ))}
            <AgentMultiSelect
              agents={agents.filter((agent) => agent.status !== "terminated")}
              selectedAgentIds={openAgentIds}
              onChange={onOpenAgentIdsChange}
              loading={agentsLoading}
              disabled={disabled}
              triggerLabel="Add agent"
              triggerIcon={<Plus className="h-3.5 w-3.5" />}
              triggerVariant="outline"
              triggerSize="sm"
              contentAlign="start"
              emptyMessage="No agents yet."
              showSelectionPreview={false}
            />
          </div>
          {accessError ? (
            <p className="text-xs text-destructive" role="alert">
              {accessError}
            </p>
          ) : openAgentIds.size === 0 ? (
            <p className="text-xs text-muted-foreground">
              You can also give access later from the secret or from an agent&apos;s settings.
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}

function mapSecretAccessMemberToEntity(
  member: SecretAccessMember,
  agentsById: ReadonlyMap<string, Agent>,
): ResourceAccessEntity {
  const matchedAgent =
    member.subjectType === "agent" ? agentsById.get(member.subjectId) : undefined;
  return {
    id: member.id,
    entityType: member.subjectType,
    entityId: member.subjectId,
    displayName: member.displayName || matchedAgent?.name || member.subjectId,
    avatarUrl: member.avatarUrl ?? null,
    appearance: matchedAgent?.appearance ?? null,
    memberCount: member.memberCount ?? undefined,
    isLowTrustPod: member.isLowTrustPod,
    isSharedAgent: member.isSharedAgent,
    isOwner: member.isOwner,
    ownerLabel: member.isOwner
      ? member.subjectType === "team"
        ? "Owner team · Can manage"
        : "Owner · Can manage"
      : undefined,
    accessLevel: member.accessLevel,
  };
}

export function SecretDetailAccessSection({
  companyId,
  secret,
  defaultEnvKey,
  agents,
  onInvalidated,
}: {
  companyId: string;
  secret: CompanySecret;
  defaultEnvKey: string;
  agents: readonly Agent[];
  onInvalidated: (secretId: string) => void;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [shareOpen, setShareOpen] = useState(false);
  const [confirmOpenPublic, setConfirmOpenPublic] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const accessQuery = useQuery({
    queryKey: queryKeys.secrets.access(secret.id),
    queryFn: ({ signal }) => secretsApi.access(secret.id, { signal }),
    enabled: Boolean(secret.id && !Boolean(secret.isOrphaned && !secret.canManage) && typeof secretsApi.access === "function"),
    ...SECRETS_READ_QUERY_OPTIONS,
  });

  const restricted = accessQuery.data
    ? accessQuery.data.visibility === "private"
    : isCompanySecretRestricted(secret);
  const canManage =
    (secret.canManageAccess ?? accessQuery.data?.canManage ?? secret.canManage !== false) &&
    !secret.isOrphaned;

  const { teamsEnabled, candidates } = useSecretAccessCandidates({
    companyId,
    agents,
    active: shareOpen,
  });

  const agentsById = useMemo(
    () => new Map(agents.map((agent) => [agent.id, agent])),
    [agents],
  );

  const entities = useMemo<ResourceAccessEntity[]>(
    () =>
      (accessQuery.data?.members ?? []).map((member) =>
        mapSecretAccessMemberToEntity(member, agentsById),
      ),
    [accessQuery.data?.members, agentsById],
  );

  const teamBindingsByTeamId = useMemo(() => {
    const map = new Map<string, { id: string; configPath: string }>();
    for (const binding of accessQuery.data?.teamBindings ?? []) {
      map.set(binding.targetId, { id: binding.id, configPath: binding.configPath });
    }
    return map;
  }, [accessQuery.data?.teamBindings]);

  function refreshAccess() {
    void queryClient.invalidateQueries({ queryKey: queryKeys.secrets.access(secret.id) });
    onInvalidated(secret.id);
  }

  const visibilityMutation = useMutation({
    mutationFn: (nextVisibility: SecretVisibility) =>
      secretsApi.update(secret.id, { visibility: nextVisibility }),
    onSuccess: (updated) => {
      setActionError(null);
      setConfirmOpenPublic(false);
      pushToast({
        title:
          updated.visibility === "private"
            ? "Secret is now restricted"
            : "Secret is now open to the company",
        body: updated.name,
        tone: "success",
      });
      refreshAccess();
    },
    onError: (error) => setActionError(describeError(error).body),
  });

  const addMemberMutation = useMutation({
    mutationFn: (payload: {
      subjectType: "user" | "agent" | "team";
      subjectId: string;
      accessLevel: SecretAccessLevel;
    }) => secretsApi.addAccessMember(secret.id, payload),
    onSuccess: () => {
      setActionError(null);
      refreshAccess();
    },
    onError: (error) => setActionError(describeError(error).body),
  });

  const updateMemberMutation = useMutation({
    mutationFn: (payload: { memberId: string; accessLevel: SecretAccessLevel }) =>
      secretsApi.updateAccessMember(secret.id, payload.memberId, {
        accessLevel: payload.accessLevel,
      }),
    onSuccess: () => {
      setActionError(null);
      refreshAccess();
    },
    onError: (error) => setActionError(describeError(error).body),
  });

  const removeMemberMutation = useMutation({
    mutationFn: (memberId: string) => secretsApi.removeAccessMember(secret.id, memberId),
    onSuccess: () => {
      setActionError(null);
      refreshAccess();
    },
    onError: (error) => setActionError(describeError(error).body),
  });

  const toggleTeamBindingMutation = useMutation({
    mutationFn: async ({
      teamId,
      enabled,
      existingBindingId,
    }: {
      teamId: string;
      enabled: boolean;
      existingBindingId?: string;
    }) => {
      if (enabled) {
        const keyToUse = ENV_KEY_PATTERN.test(defaultEnvKey) ? defaultEnvKey : "SECRET_VALUE";
        return secretsApi.addTeamBinding(secret.id, { teamId, envKey: keyToUse });
      }
      if (existingBindingId) {
        return secretsApi.removeTeamBinding(secret.id, existingBindingId);
      }
      return null;
    },
    onSuccess: () => {
      setActionError(null);
      refreshAccess();
    },
    onError: (error) => setActionError(describeError(error).body),
  });

  const busy =
    visibilityMutation.isPending ||
    addMemberMutation.isPending ||
    updateMemberMutation.isPending ||
    removeMemberMutation.isPending ||
    toggleTeamBindingMutation.isPending;

  const pickerValue: ResourceAccessValue = {
    visibility: restricted ? "private" : "company_open",
    entities,
  };

  function handlePickerChange(next: ResourceAccessValue) {
    const currentVisibility = restricted ? "private" : "company_open";
    const prevById = new Map(entities.map((entity) => [entity.id, entity]));
    const nextIds = new Set(next.entities.map((entity) => entity.id));

    for (const entity of next.entities) {
      const existing = prevById.get(entity.id);
      if (!existing) {
        const level: SecretAccessLevel =
          entity.entityType === "agent"
            ? "use"
            : entity.accessLevel === "manage"
              ? "manage"
              : "use";
        addMemberMutation.mutate({
          subjectType: entity.entityType,
          subjectId: entity.entityId,
          accessLevel: level,
        });
        return;
      }
      if (existing.accessLevel !== entity.accessLevel && entity.entityType !== "agent") {
        updateMemberMutation.mutate({
          memberId: entity.id,
          accessLevel: entity.accessLevel === "manage" ? "manage" : "use",
        });
        return;
      }
    }

    if (next.visibility !== currentVisibility) {
      if (next.visibility === "company_open") {
        setConfirmOpenPublic(true);
      } else {
        visibilityMutation.mutate("private");
      }
      return;
    }

    for (const entity of entities) {
      if (!entity.isOwner && !nextIds.has(entity.id)) {
        removeMemberMutation.mutate(entity.id);
        return;
      }
    }
  }

  const summary = formatSecretAccessSummary(secret);

  return (
    <section className="flex flex-col gap-2" aria-label="Who can access it">
      <div className="flex min-h-7 items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">Who can access it</h3>
        {!secret.isOrphaned ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => {
              setActionError(null);
              setShareOpen(true);
            }}
          >
            <Share2 className="size-3.5" aria-hidden="true" />
            {canManage ? "Share" : "View access"}
          </Button>
        ) : null}
      </div>

      {secret.isOrphaned ? (
        <div
          className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-foreground"
          role="status"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
          <span>
            No active manager remains on this restricted secret. Company administrators can disable
            or delete it, never read or rebind its value.
          </span>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2">
          <div className="flex min-w-0 items-center gap-2 text-sm">
            {restricted ? (
              <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : (
              <Globe className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span className="truncate font-medium text-foreground">{summary.label}</span>
          </div>
          {restricted && secret.viewerAccessLevel ? (
            <span className="shrink-0 text-xs text-muted-foreground">
              {secret.viewerAccessLevel === "manage" ? "Can manage" : "Can use"}
            </span>
          ) : null}
        </div>
      )}

      {restricted && entities.length > 0 ? (
        <ul className="flex flex-col divide-y divide-border/60">
          {entities.slice(0, 6).map((entity) => {
            const teamBinding =
              entity.entityType === "team" ? teamBindingsByTeamId.get(entity.entityId) : undefined;
            return (
              <li key={entity.id} className="flex flex-col gap-1 py-1.5">
                <div className="flex items-center justify-between gap-2 text-sm">
                  <div className="flex min-w-0 items-center gap-2">
                    {entity.entityType === "team" ? (
                      <>
                        <TeamBadge size="sm" />
                        <span className="truncate">{entity.displayName}</span>
                      </>
                    ) : entity.entityType === "agent" ? (
                      <>
                        <AgentAvatar
                          agent={{
                            id: entity.entityId,
                            name: entity.displayName,
                            appearance: entity.appearance,
                          }}
                          size={20}
                        />
                        <span className="truncate">{entity.displayName}</span>
                      </>
                    ) : (
                      <Identity
                        name={entity.displayName}
                        avatarUrl={entity.avatarUrl}
                        size="sm"
                      />
                    )}
                  </div>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {entity.isOwner
                      ? "Owner"
                      : entity.accessLevel === "manage"
                        ? "Can manage"
                        : "Can use"}
                  </span>
                </div>
                {teamBinding ? (
                  <span className="pl-7 text-xs text-muted-foreground">
                    Delivered to team agents as{" "}
                    <code className="font-mono text-foreground">
                      {teamBinding.configPath.replace(/^env\./, "")}
                    </code>
                  </span>
                ) : null}
              </li>
            );
          })}
          {entities.length > 6 ? (
            <li className="pt-1.5 text-xs text-muted-foreground">
              +{entities.length - 6} more in Share
            </li>
          ) : null}
        </ul>
      ) : null}

      {actionError ? (
        <p className="text-xs text-destructive" role="alert">
          {actionError}
        </p>
      ) : null}

      <ResourceShareDialog
        open={shareOpen}
        onOpenChange={setShareOpen}
        resourceName={secret.name}
        headerContent={
          actionError ? (
            <p className="text-xs text-destructive" role="alert">
              {actionError}
            </p>
          ) : undefined
        }
        candidates={candidates}
        value={pickerValue}
        onChange={handlePickerChange}
        accessLevelOptions={SECRET_ACCESS_LEVEL_OPTIONS}
        defaultInviteLevel="use"
        lockAgentAccessLevel="use"
        includeTeamsInCopy={teamsEnabled}
        allowDirectAddWhenOpen
        sharedAgentWarning={SECRET_SHARED_AGENT_WARNING}
        canManage={canManage}
        disabled={busy}
        renderEntityExtra={(entity) => {
          if (entity.entityType !== "team") return null;
          const existing = teamBindingsByTeamId.get(entity.entityId);
          const envVarLabel = existing
            ? existing.configPath.replace(/^env\./, "")
            : ENV_KEY_PATTERN.test(defaultEnvKey)
              ? defaultEnvKey
              : "SECRET_VALUE";
          if (!canManage && !existing) return null;
          return (
            <label className="mt-1.5 flex cursor-pointer items-center gap-2 pl-8 text-xs text-muted-foreground">
              <Checkbox
                checked={Boolean(existing)}
                disabled={!canManage || busy}
                onCheckedChange={(checked) =>
                  toggleTeamBindingMutation.mutate({
                    teamId: entity.entityId,
                    enabled: checked === true,
                    existingBindingId: existing?.id,
                  })
                }
              />
              <span className="inline-flex items-center gap-1">
                <Users className="size-3 shrink-0" aria-hidden="true" />
                Deliver as <code className="font-mono text-foreground">{envVarLabel}</code> to all
                agents in this team
              </span>
            </label>
          );
        }}
      />

      <AlertDialog open={confirmOpenPublic} onOpenChange={setConfirmOpenPublic}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Open {secret.name} to the company?</AlertDialogTitle>
            <AlertDialogDescription>
              Every active non-viewer member in the company will be able to see this secret&apos;s
              metadata and bind it to agents, projects, and routines. Its plaintext value remains
              hidden.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={visibilityMutation.isPending}>
              Keep restricted
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={visibilityMutation.isPending}
              onClick={(event) => {
                event.preventDefault();
                visibilityMutation.mutate("open");
              }}
            >
              {visibilityMutation.isPending ? "Updating…" : "Open to company"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
