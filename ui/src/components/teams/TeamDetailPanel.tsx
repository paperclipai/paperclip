import { useState } from "react";
import {
  AlertTriangle,
  Archive,
  Bot,
  CalendarClock,
  Cpu,
  Database,
  DollarSign,
  FolderKanban,
  Globe,
  Hash,
  KeyRound,
  Lock,
  Pencil,
  Plug,
  ShieldAlert,
  Trash2,
  User,
  UserPlus,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioCardGroup } from "@/components/ui/radio-card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { TeamBadge } from "./TeamBadge";
import { TeamBreakGlassBanner } from "./TeamBreakGlassDialog";
import type {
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
  canManageMembers?: boolean;
  canEditSettings?: boolean;
  planEnforcement?: TeamPlanEnforcement;
  breakGlassContext?: TeamBreakGlassContext | null;
  defaultTab?: "members" | "resources" | "settings";
  onAddMember?: () => void;
  onEditTeam?: () => void;
  onChangeMemberRole?: (memberId: string, role: TeamMemberRole) => void;
  onRemoveMember?: (memberId: string) => void;
  onSaveSettings?: (input: UpdateTeamInput) => void;
  onArchiveTeam?: () => void;
  onExitBreakGlass?: () => void;
  className?: string;
}

const RESOURCE_META: Record<TeamResourceKind, { label: string; Icon: typeof FolderKanban }> = {
  project: { label: "Project", Icon: FolderKanban },
  connector: { label: "Connector", Icon: Plug },
  secret: { label: "Secret", Icon: KeyRound },
  record_database: { label: "Record database", Icon: Database },
  routine: { label: "Routine", Icon: CalendarClock },
  environment: { label: "Environment", Icon: Cpu },
  budget: { label: "Budget", Icon: DollarSign },
  channel: { label: "Channel", Icon: Hash },
  task: { label: "Task", Icon: FolderKanban },
};

function formatUsd(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(cents / 100);
}

export function TeamDetailPanel({
  team,
  canManageMembers = true,
  canEditSettings = true,
  planEnforcement = { status: "active" },
  breakGlassContext = null,
  defaultTab = "members",
  onAddMember,
  onEditTeam,
  onChangeMemberRole,
  onRemoveMember,
  onSaveSettings,
  onArchiveTeam,
  onExitBreakGlass,
  className,
}: TeamDetailPanelProps) {
  const [members, setMembers] = useState<TeamMember[]>(team.members);
  const [memberFilter, setMemberFilter] = useState<"all" | "user" | "agent">("all");
  const [name, setName] = useState(team.name);
  const [slug, setSlug] = useState(team.slug);
  const [description, setDescription] = useState(team.description ?? "");
  const [defaultVisibility, setDefaultVisibility] = useState<TeamDefaultVisibility>(
    team.defaultVisibility,
  );
  const [savedNotice, setSavedNotice] = useState(false);

  const isReadOnlyDowngraded = planEnforcement.status === "read_only_downgraded";
  const membersReadOnly = !canManageMembers || isReadOnlyDowngraded;
  const settingsReadOnly = !canEditSettings || isReadOnlyDowngraded;

  const visibleMembers = members.filter((m) =>
    memberFilter === "all" ? true : m.principalType === memberFilter,
  );
  const humanMembers = members.filter((m) => m.principalType === "user");
  const agentMembers = members.filter((m) => m.principalType === "agent");
  const lowTrustAgents = agentMembers.filter((m) => m.trustLevel === "low_trust_review");

  const handleRoleChange = (memberId: string, role: TeamMemberRole) => {
    setMembers((prev) => prev.map((m) => (m.id === memberId ? { ...m, role } : m)));
    onChangeMemberRole?.(memberId, role);
  };

  const handleRemove = (memberId: string) => {
    setMembers((prev) => prev.filter((m) => m.id !== memberId));
    onRemoveMember?.(memberId);
  };

  const handleSaveSettings = (e: React.FormEvent) => {
    e.preventDefault();
    if (settingsReadOnly) return;
    onSaveSettings?.({
      name: name.trim(),
      slug: slug.trim(),
      description: description.trim() || null,
      defaultVisibility,
    });
    setSavedNotice(true);
    setTimeout(() => setSavedNotice(false), 2500);
  };

  const budgetPercent =
    team.monthlyBudgetCents && team.monthlyBudgetCents > 0
      ? Math.min(100, Math.round(((team.spentMonthlyCents ?? 0) / team.monthlyBudgetCents) * 100))
      : null;

  return (
    <div className={cn("mx-auto flex w-full max-w-4xl flex-col gap-5", className)}>
      {/* Active break-glass banner */}
      {breakGlassContext && (
        <TeamBreakGlassBanner context={breakGlassContext} onExit={onExitBreakGlass} />
      )}

      {/* Read-only downgraded notice */}
      {isReadOnlyDowngraded && (
        <div className="flex items-start gap-2.5 rounded-lg border border-warning/30 bg-warning-surface px-4 py-3 text-xs">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
          <p className="text-foreground">
            <span className="font-medium">Read-only enforcement:</span> Existing team isolation remains active, but adding members or editing team settings requires upgrading your workspace plan.
          </p>
        </div>
      )}

      {/* Team header */}
      <div className="flex flex-col gap-4 rounded-lg border border-border bg-card p-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex items-start gap-3.5">
          <TeamBadge icon={team.icon} color={team.color} size="lg" />
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold text-foreground">{team.name}</h2>
              <span className="font-mono text-xs text-muted-foreground">{team.slug}</span>
              {team.defaultVisibility === "team_private" ? (
                <Badge variant="outline" className="gap-1 text-muted-foreground">
                  <Lock className="size-3" />
                  Team-private
                </Badge>
              ) : (
                <Badge variant="outline" className="gap-1 text-muted-foreground">
                  <Globe className="size-3" />
                  Company-open
                </Badge>
              )}
              {team.isLowTrustPod && (
                <Badge className="gap-1 border-warning/30 bg-warning-surface text-warning">
                  <ShieldAlert className="size-3" />
                  Low-trust quarantine pod
                </Badge>
              )}
            </div>
            {team.description && (
              <p className="max-w-2xl text-sm text-muted-foreground">{team.description}</p>
            )}
            <div className="flex flex-wrap items-center gap-3 pt-0.5 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <User className="size-3.5" />
                {humanMembers.length} {humanMembers.length === 1 ? "human" : "humans"}
              </span>
              <span className="inline-flex items-center gap-1">
                <Bot className="size-3.5" />
                {agentMembers.length} {agentMembers.length === 1 ? "agent" : "agents"}
              </span>
              {lowTrustAgents.length > 0 && (
                <span className="inline-flex items-center gap-1 text-warning">
                  <ShieldAlert className="size-3.5" />
                  {lowTrustAgents.length} single-team low-trust
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={settingsReadOnly}
            onClick={onEditTeam}
          >
            <Pencil className="size-3.5" />
            Edit
          </Button>
          <Button
            variant="cta"
            size="sm"
            disabled={membersReadOnly}
            onClick={onAddMember}
          >
            <UserPlus className="size-3.5" />
            Add member
          </Button>
        </div>
      </div>

      {/* Tabs: Members, Shared Resources, Settings */}
      <Tabs defaultValue={defaultTab} className="w-full gap-4">
        <TabsList variant="line" className="w-full justify-start border-b border-border pb-0">
          <TabsTrigger value="members" className="flex-none px-3">
            Members
            <Badge variant="secondary" className="ml-1">
              {members.length}
            </Badge>
          </TabsTrigger>
          <TabsTrigger value="resources" className="flex-none px-3">
            Shared resources
            <Badge variant="secondary" className="ml-1">
              {team.sharedResources.length}
            </Badge>
          </TabsTrigger>
          <TabsTrigger value="settings" className="flex-none px-3">
            Settings
          </TabsTrigger>
        </TabsList>

        {/* MEMBERS TAB */}
        <TabsContent value="members" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1" role="group" aria-label="Filter members">
              {(
                [
                  { id: "all", label: `All (${members.length})` },
                  { id: "user", label: `Humans (${humanMembers.length})` },
                  { id: "agent", label: `Agents (${agentMembers.length})` },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setMemberFilter(item.id)}
                  aria-pressed={memberFilter === item.id}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                    memberFilter === item.id
                      ? "bg-selected text-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  {item.label}
                </button>
              ))}
            </div>

            {lowTrustAgents.length > 0 && (
              <p className="text-xs text-muted-foreground">
                Low-trust agents are locked to one team and cannot read resources outside it.
              </p>
            )}
          </div>

          <div className="overflow-hidden rounded-lg border border-border bg-card">
            <div className="divide-y divide-border">
              {visibleMembers.map((member) => (
                <div
                  key={member.id}
                  className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span
                      className={cn(
                        "inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-border text-xs font-semibold",
                        member.principalType === "agent"
                          ? "bg-info-surface text-info"
                          : "bg-muted text-foreground",
                      )}
                    >
                      {member.principalType === "agent" ? (
                        <Bot className="size-4" />
                      ) : (
                        member.avatarInitials
                      )}
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {member.displayName}
                        </span>
                        <Badge variant="outline" className="text-[11px] text-muted-foreground">
                          {member.principalType === "agent" ? "Agent" : "Human"}
                        </Badge>
                        {member.trustLevel === "low_trust_review" && (
                          <Badge className="gap-1 border-warning/30 bg-warning-surface text-warning">
                            <ShieldAlert className="size-3" />
                            Low-Trust · Single-Team
                          </Badge>
                        )}
                      </div>
                      <p className="truncate text-xs text-muted-foreground">{member.subtitle}</p>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2 pl-11 sm:pl-0">
                    <Select
                      value={member.role}
                      onValueChange={(value) => handleRoleChange(member.id, value as TeamMemberRole)}
                      disabled={membersReadOnly}
                    >
                      <SelectTrigger className="h-8 w-28 text-xs" aria-label={`Role for ${member.displayName}`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="lead">Lead</SelectItem>
                        <SelectItem value="member">Member</SelectItem>
                      </SelectContent>
                    </Select>

                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={membersReadOnly}
                      onClick={() => handleRemove(member.id)}
                      aria-label={`Remove ${member.displayName} from team`}
                      className="text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </TabsContent>

        {/* SHARED RESOURCES TAB */}
        <TabsContent value="resources" className="space-y-4">
          {team.monthlyBudgetCents != null && team.monthlyBudgetCents > 0 && (
            <div className="rounded-lg border border-border bg-card p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <DollarSign className="size-4 text-muted-foreground" />
                  <span className="text-sm font-medium text-foreground">Team monthly budget</span>
                </div>
                <span className="font-mono text-xs text-foreground">
                  {formatUsd(team.spentMonthlyCents ?? 0)} / {formatUsd(team.monthlyBudgetCents)}
                </span>
              </div>
              {budgetPercent !== null && (
                <div className="mt-2.5 space-y-1">
                  <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        "h-full rounded-full transition-all",
                        budgetPercent >= 90 ? "bg-destructive" : "bg-foreground",
                      )}
                      style={{ width: `${budgetPercent}%` }}
                    />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {budgetPercent}% of monthly team spend limit used
                  </p>
                </div>
              )}
            </div>
          )}

          <div className="overflow-hidden rounded-lg border border-border bg-card">
            <div className="divide-y divide-border">
              {team.sharedResources.map((resource) => {
                const meta = RESOURCE_META[resource.kind];
                const Icon = meta.Icon;
                return (
                  <div
                    key={resource.id}
                    className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="flex min-w-0 items-start gap-3">
                      <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
                        <Icon className="size-4" />
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate text-sm font-medium text-foreground">
                            {resource.name}
                          </span>
                          <Badge variant="outline" className="text-[11px] text-muted-foreground">
                            {meta.label}
                          </Badge>
                        </div>
                        <p className="truncate text-xs text-muted-foreground">
                          {resource.subtitle}
                          {resource.scopeNote ? ` · ${resource.scopeNote}` : ""}
                        </p>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2 pl-11 sm:pl-0">
                      <Badge variant={resource.ownership === "owner" ? "secondary" : "outline"}>
                        {resource.ownership === "owner" ? "Owner team" : "Shared"}
                      </Badge>
                      <Badge variant="outline" className="capitalize">
                        {resource.permission}
                      </Badge>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </TabsContent>

        {/* SETTINGS TAB */}
        <TabsContent value="settings" className="space-y-5">
          <form
            onSubmit={handleSaveSettings}
            className="space-y-4 rounded-lg border border-border bg-card p-5"
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="team-settings-name">Team name</Label>
                <Input
                  id="team-settings-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  disabled={settingsReadOnly}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="team-settings-slug">Slug</Label>
                <Input
                  id="team-settings-slug"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  disabled={settingsReadOnly}
                  className="font-mono"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="team-settings-description">Description</Label>
              <Textarea
                id="team-settings-description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                disabled={settingsReadOnly}
                rows={3}
              />
            </div>

            <div className="space-y-2">
              <Label>Default visibility for new team resources</Label>
              <RadioCardGroup
                ariaLabel="Default visibility"
                value={defaultVisibility}
                onValueChange={(v) => setDefaultVisibility(v as TeamDefaultVisibility)}
                disabled={settingsReadOnly}
                className="grid gap-2.5 sm:grid-cols-2"
                options={[
                  {
                    value: "team_private",
                    title: "Team-private",
                    description:
                      "Only team members can see team-owned projects, tasks, secrets, and records. Admins require audited break-glass.",
                    icon: <Lock className="size-4" />,
                  },
                  {
                    value: "company_open",
                    title: "Company-open",
                    description:
                      "Visible across the company by default while still grouping ownership, connectors, and budgets under this team.",
                    icon: <Globe className="size-4" />,
                  },
                ]}
              />
            </div>

            <div className="flex items-center justify-between border-t border-border pt-4">
              <span className="text-xs text-success">
                {savedNotice ? "Team settings saved." : ""}
              </span>
              <Button type="submit" variant="cta" size="sm" disabled={settingsReadOnly}>
                Save changes
              </Button>
            </div>
          </form>

          {/* Archive danger zone */}
          <div className="flex flex-col gap-3 rounded-lg border border-destructive/30 bg-danger-surface p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-0.5">
              <p className="text-sm font-medium text-foreground">Archive team</p>
              <p className="text-xs text-muted-foreground">
                Archiving hides this team from active pickers while preserving audit history and existing resource ownership records.
              </p>
            </div>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={settingsReadOnly}
              onClick={onArchiveTeam}
              className="shrink-0"
            >
              <Archive className="size-3.5" />
              Archive team
            </Button>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
