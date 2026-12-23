import { useState } from "react";
import { AlertTriangle, Globe, Lock, Plus, ShieldAlert, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { isTeamsDevUiEnabled } from "./featureFlag";
import { TeamBadge } from "./TeamBadge";
import type {
  ResourceAccessAudienceValue,
  TeamPlanEnforcement,
  TeamResourcePermission,
  TeamSummary,
} from "./types";

export interface ResourceAccessAudiencePickerProps {
  /** Plain-language label for the resource being configured (e.g. "sales@company.com Gmail grant"). */
  resourceLabel: string;
  /** Resource kind badge (e.g. "Project", "Connector grant", "Record database"). */
  resourceKindLabel: string;
  teams: TeamSummary[];
  value: ResourceAccessAudienceValue;
  onChange: (next: ResourceAccessAudienceValue) => void;
  planEnforcement?: TeamPlanEnforcement;
  disabled?: boolean;
  className?: string;
}

const COMPANY_WIDE_OWNER = "__company_wide__";

export function ResourceAccessAudiencePicker({
  resourceLabel,
  resourceKindLabel,
  teams,
  value,
  onChange,
  planEnforcement = { status: "active" },
  disabled = false,
  className,
}: ResourceAccessAudiencePickerProps) {
  const [teamToAdd, setTeamToAdd] = useState<string>("");
  const [permissionToAdd, setPermissionToAdd] = useState<TeamResourcePermission>("read");

  const isReadOnlyDowngraded = planEnforcement.status === "read_only_downgraded";
  const controlsDisabled = disabled || isReadOnlyDowngraded;

  const teamById = new Map(teams.map((t) => [t.id, t]));
  const ownerTeam = value.ownerTeamId ? teamById.get(value.ownerTeamId) ?? null : null;

  const alreadyIncludedIds = new Set<string>([
    ...(value.ownerTeamId ? [value.ownerTeamId] : []),
    ...value.sharedTeams.map((s) => s.teamId),
  ]);
  const availableToShare = teams.filter((t) => !alreadyIncludedIds.has(t.id));

  const handleOwnerChange = (nextOwner: string) => {
    const ownerTeamId = nextOwner === COMPANY_WIDE_OWNER ? null : nextOwner;
    const nextShared = ownerTeamId
      ? value.sharedTeams.filter((s) => s.teamId !== ownerTeamId)
      : value.sharedTeams;
    onChange({ ownerTeamId, sharedTeams: nextShared });
  };

  const handleAddSharedTeam = () => {
    if (!teamToAdd || controlsDisabled) return;
    onChange({
      ...value,
      sharedTeams: [...value.sharedTeams, { teamId: teamToAdd, permission: permissionToAdd }],
    });
    setTeamToAdd("");
    setPermissionToAdd("read");
  };

  const handleUpdatePermission = (teamId: string, permission: TeamResourcePermission) => {
    if (controlsDisabled) return;
    onChange({
      ...value,
      sharedTeams: value.sharedTeams.map((share) =>
        share.teamId === teamId ? { ...share, permission } : share,
      ),
    });
  };

  const handleRemoveSharedTeam = (teamId: string) => {
    if (controlsDisabled) return;
    onChange({
      ...value,
      sharedTeams: value.sharedTeams.filter((share) => share.teamId !== teamId),
    });
  };

  return (
    <div
      data-slot="resource-access-audience-picker"
      className={cn("space-y-4 rounded-lg border border-border bg-card p-4", className)}
    >
      {/* Context header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-foreground">{resourceLabel}</span>
            <Badge variant="outline" className="text-[11px] text-muted-foreground">
              {resourceKindLabel}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            Control which team owns this resource and which additional teams are granted access.
          </p>
        </div>

        <Badge variant="outline" className="gap-1 text-muted-foreground">
          {ownerTeam ? (
            <>
              <Lock className="size-3" />
              Team-scoped
            </>
          ) : (
            <>
              <Globe className="size-3" />
              Company-wide
            </>
          )}
        </Badge>
      </div>

      {/* Read-only downgraded notice */}
      {isReadOnlyDowngraded && (
        <div className="flex items-start gap-2.5 rounded-md border border-warning/30 bg-warning-surface px-3 py-2.5 text-xs">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <p className="text-foreground">
            <span className="font-medium">Read-only enforcement:</span> Existing team access rules remain active, but changing owner or shared teams is locked until you upgrade your workspace plan.
          </p>
        </div>
      )}

      {/* Owner Team selector */}
      <div className="space-y-1.5">
        <Label htmlFor="resource-owner-team">Owner team</Label>
        <Select
          value={value.ownerTeamId ?? COMPANY_WIDE_OWNER}
          onValueChange={handleOwnerChange}
          disabled={controlsDisabled}
        >
          <SelectTrigger id="resource-owner-team" className="w-full">
            <SelectValue placeholder="Select owner team" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={COMPANY_WIDE_OWNER}>
              Company-wide (no single owner team)
            </SelectItem>
            {teams.map((team) => (
              <SelectItem key={team.id} value={team.id}>
                {team.name}
                {team.defaultVisibility === "team_private" ? " · Team-private" : " · Company-open"}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          {ownerTeam
            ? `${ownerTeam.name} members have automatic access. Team leads receive break-glass notifications if a company admin inspects this resource.`
            : "Accessible according to company-wide defaults unless restricted to specific teams below."}
        </p>
      </div>

      {/* Shared Teams section */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <Label>Shared with additional teams</Label>
          <span className="text-xs text-muted-foreground">
            {value.sharedTeams.length} {value.sharedTeams.length === 1 ? "team" : "teams"}
          </span>
        </div>

        {value.sharedTeams.length === 0 ? (
          <div className="rounded-md border border-dashed border-border px-3 py-2.5 text-xs text-muted-foreground">
            Not shared with any other teams.
          </div>
        ) : (
          <div className="space-y-2">
            {value.sharedTeams.map((share) => {
              const team = teamById.get(share.teamId);
              if (!team) return null;
              return (
                <div
                  key={share.teamId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <TeamBadge icon={team.icon} color={team.color} size="sm" />
                    <span className="truncate text-xs font-medium text-foreground">
                      {team.name}
                    </span>
                    {team.isLowTrustPod && (
                      <Badge className="gap-1 border-warning/30 bg-warning-surface text-[11px] text-warning">
                        <ShieldAlert className="size-2.5" />
                        Low-trust
                      </Badge>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <Select
                      value={share.permission}
                      onValueChange={(next) =>
                        handleUpdatePermission(share.teamId, next as TeamResourcePermission)
                      }
                      disabled={controlsDisabled}
                    >
                      <SelectTrigger
                        className="h-7 w-24 text-xs"
                        aria-label={`Permission for ${team.name}`}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="read">Read</SelectItem>
                        <SelectItem value="write">Write</SelectItem>
                        <SelectItem value="admin">Admin</SelectItem>
                      </SelectContent>
                    </Select>

                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={controlsDisabled}
                      onClick={() => handleRemoveSharedTeam(share.teamId)}
                      aria-label={`Remove ${team.name} access`}
                      className="text-muted-foreground hover:text-destructive"
                    >
                      <X className="size-3.5" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Add team row */}
        {!controlsDisabled && availableToShare.length > 0 && (
          <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:items-center">
            <Select value={teamToAdd} onValueChange={setTeamToAdd}>
              <SelectTrigger className="h-8 flex-1 text-xs" aria-label="Choose a team to share with">
                <SelectValue placeholder="Share with another team..." />
              </SelectTrigger>
              <SelectContent>
                {availableToShare.map((team) => (
                  <SelectItem key={team.id} value={team.id}>
                    {team.name}
                    {team.isLowTrustPod ? " (Low-trust pod)" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select
              value={permissionToAdd}
              onValueChange={(next) => setPermissionToAdd(next as TeamResourcePermission)}
            >
              <SelectTrigger className="h-8 w-24 text-xs" aria-label="Permission level">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="read">Read</SelectItem>
                <SelectItem value="write">Write</SelectItem>
                <SelectItem value="admin">Admin</SelectItem>
              </SelectContent>
            </Select>

            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8"
              disabled={!teamToAdd}
              onClick={handleAddSharedTeam}
            >
              <Plus className="size-3.5" />
              Share
            </Button>
          </div>
        )}
      </div>
    </div>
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
