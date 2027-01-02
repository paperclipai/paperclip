import { useMemo, useState, type ReactNode } from "react";
import { AlertTriangle, Globe, Lock, Trash2, UserPlus } from "lucide-react";
import {
  renderAccessIdentity,
  type AccessSelectOption,
} from "@/components/AccessSelectIdentity";
import { AgentAvatar } from "@/components/AgentAvatar";
import { deriveInitials, Identity } from "@/components/Identity";
import {
  SearchableSelect,
  type SearchableSelectGroup,
} from "@/components/SearchableSelect";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { isTeamsDevUiEnabled } from "./featureFlag";
import { TeamBadge } from "./TeamBadge";
import type {
  ResourceAccessCandidate,
  ResourceAccessEntity,
  ResourceAccessLevel,
  ResourceAccessValue,
  TeamPlanEnforcement,
} from "./types";

const ACCESS_LEVEL_LABELS: Record<ResourceAccessLevel, string> = {
  view: "Can view",
  edit: "Can edit",
  manage: "Can manage",
  use: "Can use",
};

const DEFAULT_ACCESS_LEVEL_OPTIONS: ReadonlyArray<{
  value: ResourceAccessLevel;
  label: string;
}> = [
  { value: "edit", label: "Can edit" },
  { value: "view", label: "Can view" },
  { value: "manage", label: "Can manage" },
];

function entitySubtitle(entity: ResourceAccessEntity): string {
  if (entity.entityType === "agent") return "Agent";
  if (entity.entityType === "team") {
    const parts = ["Team"];
    if (typeof entity.memberCount === "number") {
      parts.push(`${entity.memberCount} ${entity.memberCount === 1 ? "member" : "members"}`);
    }
    if (entity.isLowTrustPod) {
      parts.push("Low-trust");
    }
    return parts.join(" · ");
  }
  return "Person";
}

function EntityRowAvatar({ entity }: { entity: ResourceAccessEntity }) {
  if (entity.entityType === "team") {
    return <TeamBadge size="sm" />;
  }
  if (entity.entityType === "agent") {
    return (
      <AgentAvatar
        agent={{
          id: entity.entityId,
          name: entity.displayName,
          appearance: entity.appearance,
        }}
        size={24}
      />
    );
  }
  return (
    <Avatar size="sm" aria-hidden="true">
      {entity.avatarUrl ? <AvatarImage src={entity.avatarUrl} alt="" /> : null}
      <AvatarFallback>{deriveInitials(entity.displayName)}</AvatarFallback>
    </Avatar>
  );
}

export interface ResourceAccessAudiencePickerProps {
  /** Resource name shown when rendered as a standalone dialog or accessible label. */
  resourceName: string;
  candidates: ResourceAccessCandidate[];
  value: ResourceAccessValue;
  onChange: (next: ResourceAccessValue) => void;
  /** Whether each row has Can edit / Can view / Can manage controls (default true). */
  showAccessLevels?: boolean;
  /** Custom access level choices (e.g. Can use / Can manage for secrets). */
  accessLevelOptions?: ReadonlyArray<{ value: ResourceAccessLevel; label: string }>;
  /** Default invite level when adding a principal. */
  defaultInviteLevel?: ResourceAccessLevel;
  /** When set, agent principals are locked to this access level (e.g. "use"). */
  lockAgentAccessLevel?: ResourceAccessLevel;
  /** When false, omits "team" from picker placeholder copy (e.g. when Teams flag is off). */
  includeTeamsInCopy?: boolean;
  /** Custom warning shown when a shared agent is selected or granted access on a private resource. */
  sharedAgentWarning?: ReactNode;
  /** Optional extra controls rendered below an access row (e.g. team-wide env delivery toggle). */
  renderEntityExtra?: (entity: ResourceAccessEntity) => ReactNode;
  /** Hide the Private / Open to company toggle strip for always-scoped resources (e.g. connectors, secrets). */
  hideVisibilityToggle?: boolean;
  /** Show the add-member selector while Open to company so adding the first entity restricts and adds in one step. */
  allowDirectAddWhenOpen?: boolean;
  /** Can the current actor manage access (default true). */
  canManage?: boolean;
  planEnforcement?: TeamPlanEnforcement;
  disabled?: boolean;
  className?: string;
}

/**
 * Unified Person, Agent, and Team access control matching Paperclip's native
 * share dialog (`DatabaseShareDialog`). Every principal type is added through
 * one picker and configured in the same entity row list.
 */
export function ResourceAccessAudiencePicker({
  resourceName,
  candidates,
  value,
  onChange,
  showAccessLevels = true,
  accessLevelOptions = DEFAULT_ACCESS_LEVEL_OPTIONS,
  defaultInviteLevel,
  lockAgentAccessLevel,
  includeTeamsInCopy = true,
  sharedAgentWarning,
  renderEntityExtra,
  hideVisibilityToggle = false,
  allowDirectAddWhenOpen = false,
  canManage = true,
  planEnforcement = { status: "active" },
  disabled = false,
  className,
}: ResourceAccessAudiencePickerProps) {
  const [selection, setSelection] = useState("");
  const [inviteLevel, setInviteLevel] = useState<ResourceAccessLevel>(
    defaultInviteLevel ?? accessLevelOptions[0]?.value ?? "edit",
  );

  const isReadOnlyDowngraded = planEnforcement.status === "read_only_downgraded";
  const showTeamsCopy = includeTeamsInCopy && !isReadOnlyDowngraded;
  const isPrivate = hideVisibilityToggle || value.visibility === "private";
  const controlsDisabled = disabled || !canManage;

  const activeKeys = useMemo(
    () => new Set(value.entities.map((entity) => `${entity.entityType}:${entity.entityId}`)),
    [value.entities],
  );

  const pickerGroups = useMemo<SearchableSelectGroup<string, AccessSelectOption>[]>(() => {
    const teamOptions = isReadOnlyDowngraded
      ? []
      : candidates
          .filter(
            (candidate) =>
              candidate.entityType === "team" && !activeKeys.has(`team:${candidate.entityId}`),
          )
          .map((candidate) => ({
            key: `team:${candidate.entityId}`,
            value: `team:${candidate.entityId}`,
            label: candidate.displayName,
            searchText: candidate.searchText ?? "",
            identity: (
              <>
                <TeamBadge size="sm" />
                <span className="truncate">{candidate.displayName}</span>
              </>
            ),
          }));

    const peopleOptions = candidates
      .filter(
        (candidate) =>
          candidate.entityType === "user" && !activeKeys.has(`user:${candidate.entityId}`),
      )
      .map((candidate) => ({
        key: `user:${candidate.entityId}`,
        value: `user:${candidate.entityId}`,
        label: candidate.displayName,
        searchText: candidate.searchText ?? "",
        identity: (
          <Identity
            name={candidate.displayName}
            avatarUrl={candidate.avatarUrl}
            size="sm"
          />
        ),
      }));

    const agentOptions = candidates
      .filter(
        (candidate) =>
          candidate.entityType === "agent" && !activeKeys.has(`agent:${candidate.entityId}`),
      )
      .map((candidate) => ({
        key: `agent:${candidate.entityId}`,
        value: `agent:${candidate.entityId}`,
        label: candidate.displayName,
        searchText: candidate.searchText ?? "",
        identity: (
          <>
            <AgentAvatar
              agent={{
                id: candidate.entityId,
                name: candidate.displayName,
                appearance: candidate.appearance,
              }}
              size={24}
            />
            <span className="truncate">{candidate.displayName}</span>
          </>
        ),
      }));

    return [
      ...(teamOptions.length > 0 ? [{ id: "teams", label: "Teams", options: teamOptions }] : []),
      ...(peopleOptions.length > 0 ? [{ id: "people", label: "People", options: peopleOptions }] : []),
      ...(agentOptions.length > 0 ? [{ id: "agents", label: "Agents", options: agentOptions }] : []),
    ];
  }, [activeKeys, candidates, isReadOnlyDowngraded]);

  const selectedCandidate = useMemo(
    () =>
      candidates.find(
        (candidate) => `${candidate.entityType}:${candidate.entityId}` === selection,
      ) ?? null,
    [candidates, selection],
  );

  const sharingWithSharedAgent = Boolean(
    isPrivate &&
      ((selectedCandidate?.entityType === "agent" && selectedCandidate.isSharedAgent) ||
        value.entities.some(
          (entity) => entity.entityType === "agent" && entity.isSharedAgent,
        )),
  );

  const effectiveInviteLevel =
    selectedCandidate?.entityType === "agent" && lockAgentAccessLevel
      ? lockAgentAccessLevel
      : inviteLevel;

  const visibilityToggleLocked = controlsDisabled || isReadOnlyDowngraded;

  const handleToggleVisibility = () => {
    if (visibilityToggleLocked) return;
    onChange({
      ...value,
      visibility: isPrivate ? "company_open" : "private",
    });
  };

  const handleAddEntity = () => {
    if (controlsDisabled || !selectedCandidate) return;
    const nextEntity: ResourceAccessEntity = {
      id: `${selectedCandidate.entityType}:${selectedCandidate.entityId}`,
      entityType: selectedCandidate.entityType,
      entityId: selectedCandidate.entityId,
      displayName: selectedCandidate.displayName,
      avatarUrl: selectedCandidate.avatarUrl,
      appearance: selectedCandidate.appearance,
      memberCount: selectedCandidate.memberCount,
      isLowTrustPod: selectedCandidate.isLowTrustPod,
      isSharedAgent: selectedCandidate.isSharedAgent,
      accessLevel: effectiveInviteLevel,
    };
    onChange({
      ...value,
      visibility: "private",
      entities: [...value.entities, nextEntity],
    });
    setSelection("");
  };

  const handleChangeLevel = (entityId: string, accessLevel: ResourceAccessLevel) => {
    if (controlsDisabled) return;
    onChange({
      ...value,
      entities: value.entities.map((entity) =>
        entity.id === entityId ? { ...entity, accessLevel } : entity,
      ),
    });
  };

  const handleRemoveEntity = (entityId: string) => {
    if (controlsDisabled) return;
    onChange({
      ...value,
      entities: value.entities.filter((entity) => entity.id !== entityId),
    });
  };

  const [visibleMemberCount, setVisibleMemberCount] = useState(25);
  const owners = value.entities.filter((entity) => entity.isOwner);
  const members = value.entities.filter((entity) => !entity.isOwner);
  const visibleMembers = members.slice(0, visibleMemberCount);

  return (
    <div
      data-slot="resource-access-audience-picker"
      className={cn("space-y-4", className)}
    >
      {!hideVisibilityToggle && (
        <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/30 px-3 py-2.5">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">
              {isPrivate ? "Private" : "Open to company"}
            </div>
            <div className="text-xs text-muted-foreground">
              {isPrivate
                ? showTeamsCopy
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
                disabled={visibilityToggleLocked}
                onClick={handleToggleVisibility}
              >
                <Globe className="size-3.5" aria-hidden="true" />
                Open to company…
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={visibilityToggleLocked}
                onClick={handleToggleVisibility}
              >
                <Lock className="size-3.5" aria-hidden="true" />
                Make private
              </Button>
            )
          ) : null}
        </div>
      )}

      {isReadOnlyDowngraded && (
        <div className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-foreground">
          <AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
          <span>Team access is read-only on your current plan. Existing rules stay enforced.</span>
        </div>
      )}

      {isPrivate || allowDirectAddWhenOpen ? (
        <div className="space-y-3">
          {canManage && !disabled ? (
            <div className="flex items-center gap-1.5">
              <SearchableSelect
                value={selection}
                groups={pickerGroups}
                renderValue={(option) =>
                  option
                    ? renderAccessIdentity(option)
                    : !showTeamsCopy
                      ? "Add a person or agent"
                      : "Add a person, agent, or team"
                }
                renderOption={renderAccessIdentity}
                onValueChange={setSelection}
                placeholder={
                  !showTeamsCopy
                    ? "Add a person or agent"
                    : "Add a person, agent, or team"
                }
                triggerAriaLabel={
                  !showTeamsCopy
                    ? "Add a person or agent"
                    : "Add a person, agent, or team"
                }
                searchPlaceholder={
                  !showTeamsCopy
                    ? "Search people and agents"
                    : "Search people, agents, and teams"
                }
                emptyMessage="No one left to add"
                disablePortal
                className="min-w-0 flex-1"
              />
              {showAccessLevels && (
                <NativeSelect
                  aria-label="Invite access level"
                  value={effectiveInviteLevel}
                  disabled={Boolean(
                    selectedCandidate?.entityType === "agent" && lockAgentAccessLevel,
                  )}
                  onChange={(e) => setInviteLevel(e.target.value as ResourceAccessLevel)}
                  className="h-9 w-auto shrink-0 py-1 text-base whitespace-nowrap md:text-xs"
                >
                  {accessLevelOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </NativeSelect>
              )}
              <Button
                type="button"
                size="sm"
                disabled={!selection}
                onClick={handleAddEntity}
              >
                <UserPlus className="size-3.5" aria-hidden="true" />
                Add
              </Button>
            </div>
          ) : null}

          {sharingWithSharedAgent && (
            <p className="rounded-md border border-border bg-muted px-3 py-2 text-xs text-foreground">
              {sharedAgentWarning ??
                "This shared agent can retain private context in its memory and workspace for later runs. Removing access cannot erase what it has already learned."}
            </p>
          )}

          <div
            aria-label={`${resourceName} access members`}
            className="divide-y divide-border/60"
          >
            {owners.map((owner) => {
              const extra = renderEntityExtra?.(owner);
              return (
                <div key={owner.id} className="py-2">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <EntityRowAvatar entity={owner} />
                      <div className="min-w-0">
                        <div className="truncate text-sm text-foreground">{owner.displayName}</div>
                        <div className="text-xs text-muted-foreground">{entitySubtitle(owner)}</div>
                      </div>
                    </div>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {owner.ownerLabel ?? "Owner"}
                    </span>
                  </div>
                  {extra}
                </div>
              );
            })}

            {visibleMembers.map((entity) => {
              const rowReadOnly =
                controlsDisabled || (isReadOnlyDowngraded && entity.entityType === "team");
              const levelLocked = Boolean(
                entity.entityType === "agent" && lockAgentAccessLevel,
              );
              const extra = renderEntityExtra?.(entity);

              return (
                <div key={entity.id} className="py-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <EntityRowAvatar entity={entity} />
                      <div className="min-w-0">
                        <div className="truncate text-sm text-foreground">
                          {entity.displayName}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {entitySubtitle(entity)}
                        </div>
                      </div>
                    </div>

                    {!rowReadOnly ? (
                      <div className="flex shrink-0 items-center gap-1">
                        {showAccessLevels &&
                          (levelLocked ? (
                            <span className="px-1.5 text-xs text-muted-foreground">
                              {ACCESS_LEVEL_LABELS[entity.accessLevel]}
                            </span>
                          ) : (
                            <NativeSelect
                              aria-label={`Access level for ${entity.displayName}`}
                              value={entity.accessLevel}
                              onChange={(e) =>
                                handleChangeLevel(entity.id, e.target.value as ResourceAccessLevel)
                              }
                              className="h-7 w-auto shrink-0 py-0.5 text-base whitespace-nowrap md:text-xs"
                            >
                              {accessLevelOptions.map((option) => (
                                <option key={option.value} value={option.value}>
                                  {option.label}
                                </option>
                              ))}
                            </NativeSelect>
                          ))}
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`Remove ${entity.displayName}`}
                          onClick={() => handleRemoveEntity(entity.id)}
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        </Button>
                      </div>
                    ) : showAccessLevels ? (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {ACCESS_LEVEL_LABELS[entity.accessLevel]}
                      </span>
                    ) : null}
                  </div>
                  {extra}
                </div>
              );
            })}
          </div>
          {members.length > visibleMembers.length && (
            <div className="flex justify-center pt-1">
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => setVisibleMemberCount((prev) => prev + 25)}
              >
                Show more ({members.length - visibleMembers.length} remaining)
              </Button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

export interface ResourceShareDialogProps extends ResourceAccessAudiencePickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Optional banner (such as an error state with retry) rendered above the picker. */
  headerContent?: ReactNode;
}

export function ResourceShareDialog({
  open,
  onOpenChange,
  resourceName,
  headerContent,
  ...pickerProps
}: ResourceShareDialogProps) {
  const isPrivate = pickerProps.hideVisibilityToggle || pickerProps.value.visibility === "private";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-lg"
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {isPrivate ? (
              <Lock className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : (
              <Globe className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span className="truncate">Share {resourceName}</span>
          </DialogTitle>
          <DialogDescription className="sr-only">
            Manage which people, agents, and teams can access {resourceName}.
          </DialogDescription>
        </DialogHeader>

        {headerContent}
        <ResourceAccessAudiencePicker resourceName={resourceName} {...pickerProps} />
      </DialogContent>
    </Dialog>
  );
}

/**
 * Devserver-gated mount helper for the `resourceAccessAudience` plugin UI slot.
 * Renders nothing on production and staging stacks.
 */
export function ResourceAccessAudienceSlotAdapter(
  props: ResourceAccessAudiencePickerProps,
) {
  if (!isTeamsDevUiEnabled()) return null;
  return <ResourceAccessAudiencePicker {...props} />;
}
