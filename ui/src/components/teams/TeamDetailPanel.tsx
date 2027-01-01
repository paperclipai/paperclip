import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CalendarClock,
  Cpu,
  Database,
  DollarSign,
  FolderKanban,
  Globe,
  Hash,
  KeyRound,
  Lock,
  Plug,
  ShieldAlert,
  Trash2,
  UserPlus,
} from "lucide-react";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { TeamBadge } from "./TeamBadge";
import { TeamBreakGlassBanner } from "./TeamBreakGlassDialog";
import { TeamPrivacyField } from "./TeamPrivacyField";
import type {
  AddablePrincipal,
  AddTeamMemberInput,
  ResourceAccessLevel,
  TeamBreakGlassContext,
  TeamDefaultVisibility,
  TeamDetail,
  TeamMember,
  TeamMemberRole,
  TeamPlanEnforcement,
  TeamResourceKind,
  UpdateTeamInput,
} from "./types";

export interface TeamDetailPanelProps {
  team: TeamDetail;
  addableCandidates?: AddablePrincipal[];
  canManageMembers?: boolean;
  canEditSettings?: boolean;
  canArchiveTeam?: boolean;
  showResourcesTab?: boolean;
  planEnforcement?: TeamPlanEnforcement;
  breakGlassContext?: TeamBreakGlassContext | null;
  defaultTab?: "members" | "resources" | "settings";
  onAddMember?: (input: AddTeamMemberInput) => void | TeamMember | Promise<void | TeamMember>;
  onChangeMemberRole?: (memberId: string, role: TeamMemberRole) => void | Promise<void>;
  onRemoveMember?: (memberId: string) => void | Promise<void>;
  onSaveSettings?: (input: UpdateTeamInput) => void | Promise<void>;
  onArchiveTeam?: () => void | Promise<void>;
  onExitBreakGlass?: () => void;
  className?: string;
}

const RESOURCE_META: Record<TeamResourceKind, { label: string; Icon: typeof FolderKanban }> = {
  project: { label: "Project", Icon: FolderKanban },
  connector: { label: "Connector", Icon: Plug },
  secret: { label: "Secret", Icon: KeyRound },
  record_database: { label: "Database", Icon: Database },
  routine: { label: "Routine", Icon: CalendarClock },
  environment: { label: "Environment", Icon: Cpu },
  budget: { label: "Budget", Icon: DollarSign },
  channel: { label: "Channel", Icon: Hash },
  task: { label: "Task", Icon: FolderKanban },
};

const ACCESS_LEVEL_LABELS: Record<ResourceAccessLevel, string> = {
  view: "Can view",
  edit: "Can edit",
  manage: "Can manage",
  use: "Can use",
};

function formatUsd(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(cents / 100);
}

const DETAIL_PAGE_SIZE = 25;

export function TeamDetailPanel({
  team,
  addableCandidates = [],
  canManageMembers = true,
  canEditSettings = true,
  canArchiveTeam,
  showResourcesTab = true,
  planEnforcement = { status: "active" },
  breakGlassContext = null,
  defaultTab = "members",
  onAddMember,
  onChangeMemberRole,
  onRemoveMember,
  onSaveSettings,
  onArchiveTeam,
  onExitBreakGlass,
  className,
}: TeamDetailPanelProps) {
  const [members, setMembers] = useState<TeamMember[]>(team.members);
  const [visibleMemberCount, setVisibleMemberCount] = useState(DETAIL_PAGE_SIZE);
  const [visibleResourceCount, setVisibleResourceCount] = useState(DETAIL_PAGE_SIZE);
  const [selection, setSelection] = useState("");
  const [inviteRole, setInviteRole] = useState<TeamMemberRole>("member");
  const [name, setName] = useState(team.name);
  const [defaultVisibility, setDefaultVisibility] = useState<TeamDefaultVisibility>(
    team.defaultVisibility,
  );
  const [savedNotice, setSavedNotice] = useState(false);
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [isAddingMember, setIsAddingMember] = useState(false);
  const [pendingMemberId, setPendingMemberId] = useState<string | null>(null);
  const [memberError, setMemberError] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);

  useEffect(() => {
    setMembers(team.members);
  }, [team.members]);

  useEffect(() => {
    setName(team.name);
    setDefaultVisibility(team.defaultVisibility);
  }, [team.id, team.name, team.defaultVisibility]);

  const isReadOnlyDowngraded = planEnforcement.status === "read_only_downgraded";
  const membersReadOnly = !canManageMembers || isReadOnlyDowngraded;
  const settingsReadOnly = !canEditSettings || isReadOnlyDowngraded;
  const archiveReadOnly = !(canArchiveTeam ?? canEditSettings) || isReadOnlyDowngraded;

  const activeMemberKeys = useMemo(
    () => new Set(members.map((m) => `${m.principalType}:${m.principalId}`)),
    [members],
  );

  const pickerGroups = useMemo<SearchableSelectGroup<string, AccessSelectOption>[]>(() => {
    const people = addableCandidates
      .filter(
        (candidate) =>
          candidate.principalType === "user" &&
          !activeMemberKeys.has(`user:${candidate.principalId}`),
      )
      .map((candidate) => ({
        key: `user:${candidate.principalId}`,
        value: `user:${candidate.principalId}`,
        label: candidate.displayName,
        searchText: candidate.email ?? "",
        identity: (
          <Identity
            name={candidate.displayName}
            avatarUrl={candidate.avatarUrl}
            initials={candidate.avatarInitials}
            size="sm"
          />
        ),
      }));

    const agents = addableCandidates
      .filter(
        (candidate) =>
          candidate.principalType === "agent" &&
          !activeMemberKeys.has(`agent:${candidate.principalId}`),
      )
      .map((candidate) => ({
        key: `agent:${candidate.principalId}`,
        value: `agent:${candidate.principalId}`,
        label: candidate.displayName,
        identity: (
          <>
            <AgentAvatar
              agent={{
                id: candidate.principalId,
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
      ...(people.length > 0 ? [{ id: "people", label: "People", options: people }] : []),
      ...(agents.length > 0 ? [{ id: "agents", label: "Agents", options: agents }] : []),
    ];
  }, [activeMemberKeys, addableCandidates]);

  const humanCount = members.filter((m) => m.principalType === "user").length;
  const agentCount = members.filter((m) => m.principalType === "agent").length;
  const lowTrustAgentCount = members.filter(
    (m) => m.principalType === "agent" && m.trustLevel === "low_trust_review",
  ).length;
  const standardTrustAgentCount = agentCount - lowTrustAgentCount;
  const teamTrustPosture =
    standardTrustAgentCount === 0 && lowTrustAgentCount === 0
      ? "empty"
      : standardTrustAgentCount > 0 && lowTrustAgentCount > 0
        ? "mixed"
        : lowTrustAgentCount > 0
          ? "low_trust"
          : "standard";

  const selectedCandidate = useMemo(
    () =>
      addableCandidates.find(
        (candidate) => `${candidate.principalType}:${candidate.principalId}` === selection,
      ) ?? null,
    [addableCandidates, selection],
  );

  const selectedIsLowTrustAgent =
    selectedCandidate?.principalType === "agent" &&
    selectedCandidate.trustLevel === "low_trust_review";

  useEffect(() => {
    if (selectedIsLowTrustAgent && inviteRole === "lead") {
      setInviteRole("member");
    }
  }, [selectedIsLowTrustAgent, inviteRole]);

  const mixedTrustConflictMessage = useMemo(() => {
    if (!selectedCandidate || selectedCandidate.principalType !== "agent") return null;
    if (selectedCandidate.trustLevel === "low_trust_review" && standardTrustAgentCount > 0) {
      return "Low-trust agents can't join a team with standard-trust agents. Create a separate team for low-trust agents.";
    }
    if (selectedCandidate.trustLevel !== "low_trust_review" && lowTrustAgentCount > 0) {
      return "Standard-trust agents can't join a team with low-trust agents. Share reviewed tasks with them instead.";
    }
    return null;
  }, [selectedCandidate, standardTrustAgentCount, lowTrustAgentCount]);

  const hasSingleTeamConflict = Boolean(
    selectedCandidate?.singleTeamOnly && selectedCandidate.existingTeamNames.length > 0,
  );
  const hasMixedTrustConflict = Boolean(mixedTrustConflictMessage);

  const handleAddInline = async () => {
    if (
      membersReadOnly ||
      !selectedCandidate ||
      hasSingleTeamConflict ||
      hasMixedTrustConflict ||
      isAddingMember
    ) {
      return;
    }
    setMemberError(null);
    setIsAddingMember(true);
    try {
      const created = onAddMember
        ? await onAddMember({
            principalType: selectedCandidate.principalType,
            principalId: selectedCandidate.principalId,
            role: inviteRole,
          })
        : undefined;
      const nextMember: TeamMember = {
        id: created?.id ?? `tm-local-${selectedCandidate.principalType}-${selectedCandidate.principalId}`,
        teamId: team.id,
        principalType: selectedCandidate.principalType,
        principalId: selectedCandidate.principalId,
        displayName: selectedCandidate.displayName,
        email: selectedCandidate.email,
        avatarUrl: selectedCandidate.avatarUrl,
        avatarInitials: selectedCandidate.avatarInitials,
        appearance: selectedCandidate.appearance,
        role: created?.role ?? inviteRole,
        trustLevel: selectedCandidate.trustLevel,
        singleTeamOnly: selectedCandidate.singleTeamOnly,
        joinedAt: created?.joinedAt ?? new Date().toISOString(),
      };
      setMembers((prev) =>
        prev.some(
          (m) =>
            m.id === nextMember.id ||
            (m.principalType === nextMember.principalType && m.principalId === nextMember.principalId),
        )
          ? prev
          : [...prev, nextMember],
      );
      setSelection("");
    } catch (err) {
      setMemberError(err instanceof Error ? err.message : "Failed to add member.");
    } finally {
      setIsAddingMember(false);
    }
  };

  const handleRoleChange = async (memberId: string, role: TeamMemberRole) => {
    if (membersReadOnly || pendingMemberId === memberId) return;
    setMemberError(null);
    setPendingMemberId(memberId);
    try {
      if (onChangeMemberRole) {
        await onChangeMemberRole(memberId, role);
      }
      setMembers((prev) => prev.map((m) => (m.id === memberId ? { ...m, role } : m)));
    } catch (err) {
      setMemberError(err instanceof Error ? err.message : "Failed to update member role.");
    } finally {
      setPendingMemberId(null);
    }
  };

  const handleRemove = async (memberId: string) => {
    if (membersReadOnly || pendingMemberId === memberId) return;
    setMemberError(null);
    setPendingMemberId(memberId);
    try {
      if (onRemoveMember) {
        await onRemoveMember(memberId);
      }
      setMembers((prev) => prev.filter((m) => m.id !== memberId));
    } catch (err) {
      setMemberError(err instanceof Error ? err.message : "Failed to remove member.");
    } finally {
      setPendingMemberId(null);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (settingsReadOnly || !name.trim() || isSavingSettings || !onSaveSettings) return;
    setSettingsError(null);
    setSavedNotice(false);
    setIsSavingSettings(true);
    try {
      await onSaveSettings({
        name: name.trim(),
        defaultVisibility,
      });
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2500);
    } catch (err) {
      setSettingsError(err instanceof Error ? err.message : "Failed to save team settings.");
    } finally {
      setIsSavingSettings(false);
    }
  };

  const visibleMembers = useMemo(
    () => members.slice(0, visibleMemberCount),
    [members, visibleMemberCount],
  );
  const visibleResources = useMemo(
    () => team.sharedResources.slice(0, visibleResourceCount),
    [team.sharedResources, visibleResourceCount],
  );

  const budgetPercent =
    team.monthlyBudgetCents && team.monthlyBudgetCents > 0
      ? Math.min(100, Math.round(((team.spentMonthlyCents ?? 0) / team.monthlyBudgetCents) * 100))
      : null;

  return (
    <div className={cn("flex min-w-0 w-full max-w-6xl flex-col gap-5", className)}>
      {breakGlassContext && (
        <TeamBreakGlassBanner context={breakGlassContext} onExit={onExitBreakGlass} />
      )}

      {isReadOnlyDowngraded && (
        <div className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning-surface px-3.5 py-2.5 text-xs text-foreground">
          <AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
          <span>Teams are read-only on your current plan. Existing access rules stay enforced.</span>
        </div>
      )}

      {/* Clean header */}
      <div className="flex items-center gap-3">
        <TeamBadge size="md" />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="truncate text-lg font-semibold text-foreground">{name}</h1>
            {teamTrustPosture === "low_trust" ? (
              <Badge
                variant="outline"
                data-testid="team-low-trust-badge"
                className="border-warning/30 bg-warning-surface text-xs text-warning"
              >
                Low-trust
              </Badge>
            ) : teamTrustPosture === "mixed" ? (
              <Badge
                variant="outline"
                data-testid="team-mixed-trust-badge"
                className="border-destructive/40 bg-destructive/10 text-xs text-destructive"
              >
                Mixed trust
              </Badge>
            ) : null}
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              {defaultVisibility === "team_private" ? (
                <>
                  <Lock className="size-3" aria-hidden="true" />
                  Private
                </>
              ) : (
                <>
                  <Globe className="size-3" aria-hidden="true" />
                  Open to company
                </>
              )}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {humanCount} {humanCount === 1 ? "person" : "people"}
              {agentCount > 0 ? ` · ${agentCount} ${agentCount === 1 ? "agent" : "agents"}` : ""}
            </span>
          </div>
        </div>
      </div>

      {/* Tabs */}
      <Tabs defaultValue={defaultTab} className="w-full gap-4">
        <TabsList variant="line" className="w-full justify-start border-b border-border pb-0">
          <TabsTrigger value="members" className="flex-none px-3">
            Members
            <span className="ml-1.5 text-xs text-muted-foreground">{members.length}</span>
          </TabsTrigger>
          {showResourcesTab ? (
            <TabsTrigger value="resources" className="flex-none px-3">
              Resources
              <span className="ml-1.5 text-xs text-muted-foreground">
                {team.sharedResources.length}
              </span>
            </TabsTrigger>
          ) : null}
          <TabsTrigger value="settings" className="flex-none px-3">
            Settings
          </TabsTrigger>
        </TabsList>

        {/* MEMBERS TAB */}
        <TabsContent value="members" className="space-y-3">
          {!membersReadOnly && addableCandidates.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <SearchableSelect
                  value={selection}
                  groups={pickerGroups}
                  renderValue={(option) =>
                    option ? renderAccessIdentity(option) : "Add a person or agent"
                  }
                  renderOption={renderAccessIdentity}
                  onValueChange={setSelection}
                  placeholder="Add a person or agent"
                  triggerAriaLabel="Add a person or agent"
                  searchPlaceholder="Search people and agents"
                  emptyMessage="No more members to add"
                  disablePortal
                  className="min-w-0 flex-1"
                />
                <NativeSelect
                  aria-label="Member role"
                  value={selectedIsLowTrustAgent ? "member" : inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as TeamMemberRole)}
                  className="h-9 w-auto shrink-0 py-1 text-base whitespace-nowrap md:text-xs"
                >
                  <option value="member">Member</option>
                  <option value="lead" disabled={selectedIsLowTrustAgent}>
                    Lead
                  </option>
                </NativeSelect>
                <Button
                  type="button"
                  size="sm"
                  disabled={!selection || hasSingleTeamConflict || hasMixedTrustConflict || isAddingMember}
                  onClick={() => void handleAddInline()}
                >
                  <UserPlus className="size-3.5" aria-hidden="true" />
                  {isAddingMember ? "Adding…" : "Add"}
                </Button>
              </div>

              {memberError && (
                <div role="alert" className="text-xs text-destructive">
                  {memberError}
                </div>
              )}

              {mixedTrustConflictMessage && (
                <div
                  role="alert"
                  data-testid="team-mixed-trust-conflict"
                  className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-foreground"
                >
                  <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
                  <span>{mixedTrustConflictMessage}</span>
                </div>
              )}

              {hasSingleTeamConflict && selectedCandidate && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-surface px-3 py-2 text-xs text-foreground"
                >
                  <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
                  <span>
                    <span className="font-medium">{selectedCandidate.displayName}</span> is already
                    in <span className="font-medium">{selectedCandidate.existingTeamNames.join(", ")}</span>.
                    Low-trust agents can only belong to one team — remove it there first.
                  </span>
                </div>
              )}
            </div>
          )}

          <div className="divide-y divide-border/60">
            {visibleMembers.map((member) => {
              const subtitle =
                member.principalType === "agent"
                  ? member.trustLevel === "low_trust_review"
                    ? "Agent · Low-trust"
                    : "Agent"
                  : "Person";

              return (
                <div
                  key={member.id}
                  className="flex items-center justify-between gap-2 py-2.5"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    {member.principalType === "agent" ? (
                      <AgentAvatar
                        agent={{
                          id: member.principalId,
                          name: member.displayName,
                          appearance: member.appearance,
                        }}
                        size={24}
                      />
                    ) : (
                      <Avatar size="sm" aria-hidden="true">
                        {member.avatarUrl ? <AvatarImage src={member.avatarUrl} alt="" /> : null}
                        <AvatarFallback>
                          {member.avatarInitials ?? deriveInitials(member.displayName)}
                        </AvatarFallback>
                      </Avatar>
                    )}

                    <div className="min-w-0">
                      <div className="truncate text-sm text-foreground">{member.displayName}</div>
                      <div className="text-xs text-muted-foreground">{subtitle}</div>
                    </div>
                  </div>

                  {!membersReadOnly ? (
                    <div className="flex shrink-0 items-center gap-1">
                      <NativeSelect
                        aria-label={`Role for ${member.displayName}`}
                        value={member.role}
                        disabled={pendingMemberId === member.id}
                        onChange={(e) =>
                          void handleRoleChange(member.id, e.target.value as TeamMemberRole)
                        }
                        className="h-7 w-auto shrink-0 py-0.5 text-base whitespace-nowrap md:text-xs"
                      >
                        <option value="member">Member</option>
                        <option
                          value="lead"
                          disabled={
                            member.principalType === "agent" &&
                            member.trustLevel === "low_trust_review"
                          }
                        >
                          Lead
                        </option>
                      </NativeSelect>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Remove ${member.displayName}`}
                        disabled={pendingMemberId === member.id}
                        onClick={() => void handleRemove(member.id)}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  ) : (
                    <span className="shrink-0 text-xs capitalize text-muted-foreground">
                      {member.role}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          {members.length > visibleMembers.length && (
            <div className="flex justify-center pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setVisibleMemberCount((prev) => prev + DETAIL_PAGE_SIZE)}
              >
                Show more ({members.length - visibleMembers.length} remaining)
              </Button>
            </div>
          )}
        </TabsContent>

        {/* RESOURCES TAB */}
        {showResourcesTab ? (
        <TabsContent value="resources" className="space-y-4">
          {team.monthlyBudgetCents != null && team.monthlyBudgetCents > 0 && (
            <div className="space-y-2 rounded-md border border-border bg-muted/30 px-3.5 py-3">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-medium text-foreground">Monthly budget</span>
                <span className="font-mono text-muted-foreground">
                  {formatUsd(team.spentMonthlyCents ?? 0)} / {formatUsd(team.monthlyBudgetCents)}
                </span>
              </div>
              {budgetPercent !== null && (
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className={cn(
                      "h-full rounded-full transition-all",
                      budgetPercent >= 90 ? "bg-destructive" : "bg-foreground",
                    )}
                    style={{ width: `${budgetPercent}%` }}
                  />
                </div>
              )}
            </div>
          )}

          {visibleResources.length === 0 ? (
            <p className="py-4 text-sm text-muted-foreground">No shared resources yet.</p>
          ) : (
            <div className="divide-y divide-border/60">
              {visibleResources.map((resource) => {
                const meta = RESOURCE_META[resource.kind];
                const Icon = meta.Icon;
                return (
                  <div
                    key={resource.id}
                    className="flex items-center justify-between gap-3 py-2.5"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        aria-hidden="true"
                        className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground"
                      >
                        <Icon className="size-3.5" />
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-sm text-foreground">{resource.name}</div>
                        <div className="text-xs text-muted-foreground">{meta.label}</div>
                      </div>
                    </div>

                    <span className="shrink-0 text-xs text-muted-foreground">
                      {ACCESS_LEVEL_LABELS[resource.accessLevel]}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
          {team.sharedResources.length > visibleResources.length && (
            <div className="flex justify-center pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setVisibleResourceCount((prev) => prev + DETAIL_PAGE_SIZE)}
              >
                Show more ({team.sharedResources.length - visibleResources.length} remaining)
              </Button>
            </div>
          )}
        </TabsContent>
        ) : null}

        {/* SETTINGS TAB */}
        <TabsContent value="settings" className="space-y-6">
          <form onSubmit={handleSaveSettings} className="max-w-md space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="team-settings-name">Name</Label>
              <Input
                id="team-settings-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={settingsReadOnly}
                required
              />
            </div>

            <TeamPrivacyField
              value={defaultVisibility}
              onValueChange={setDefaultVisibility}
              disabled={settingsReadOnly}
            />

            {settingsError && (
              <div role="alert" className="text-xs text-destructive">
                {settingsError}
              </div>
            )}

            <div className="flex items-center justify-between pt-2">
              <span className="text-xs text-success">
                {savedNotice ? "Saved" : ""}
              </span>
              <Button
                type="submit"
                size="sm"
                disabled={settingsReadOnly || !name.trim() || isSavingSettings || !onSaveSettings}
              >
                {isSavingSettings ? "Saving…" : "Save changes"}
              </Button>
            </div>
          </form>

          <div className="flex max-w-md items-center justify-between gap-4 border-t border-border pt-5">
            <div className="min-w-0">
              <div className="text-sm font-medium text-foreground">Archive team</div>
              <div className="text-xs text-muted-foreground">
                Hide from pickers and keep audit history.
              </div>
            </div>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={archiveReadOnly || !onArchiveTeam}
              onClick={onArchiveTeam}
              className="shrink-0"
            >
              Archive
            </Button>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
