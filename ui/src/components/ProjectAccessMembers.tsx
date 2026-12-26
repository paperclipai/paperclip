import { AgentAvatar } from "./AgentAvatar";
import { Identity } from "./Identity";
import { renderAccessIdentity, type AccessSelectOption } from "./AccessSelectIdentity";
import {
  agentVisibilityFromPermissions,
  currentBoardAccessQueryOptions,
  isSharedAgentVisibility,
} from "@/lib/issuePrivacy";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Bot, Globe, Trash2, UserPlus } from "lucide-react";
import type { Project } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { projectsApi } from "@/api/projects";
import { describeError } from "@/api/errors";
import { useQueryView } from "@/components/QueryView";
import { TeamBadge } from "@/components/teams/TeamBadge";
import { useToastActions } from "@/context/ToastContext";
import { useTeamsEnabled } from "@/hooks/useTeamsEnabled";
import { queryKeys } from "@/lib/queryKeys";
import {
  canShareWithTeam,
  isCompanyAdminAccess,
  teamsListQueryOptions,
} from "@/lib/teams-query";
import { getTrustPreset } from "@/lib/trust-policy-ui";
import { Button } from "@/components/ui/button";
import { SearchableSelect, type SearchableSelectGroup } from "@/components/SearchableSelect";

export function ProjectAccessMembers({ project, canManage }: { project: Project; canManage: boolean }) {
  const [selection, setSelection] = useState("");
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const { enabled: teamsEnabled } = useTeamsEnabled();
  const membersKey = queryKeys.projects.accessMembers(project.id);
  const membersQuery = useQuery({
    queryKey: membersKey,
    queryFn: () => projectsApi.listAccessMembers(project.id, project.companyId),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const directoryQuery = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(project.companyId),
    queryFn: () => accessApi.listUserDirectory(project.companyId),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(project.companyId),
    queryFn: () => agentsApi.list(project.companyId),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const teamsQuery = useQuery({
    ...teamsListQueryOptions(project.companyId),
    enabled: teamsEnabled,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const boardAccessQuery = useQuery(
    currentBoardAccessQueryOptions({ enabled: teamsEnabled }),
  );
  const isCompanyAdmin = useMemo(
    () => isCompanyAdminAccess(boardAccessQuery.data, project.companyId),
    [boardAccessQuery.data, project.companyId],
  );
  // Read all through the shared view: cached data stays usable during a
  // transient refetch failure, and a no-data failure drops into readable copy.

  const membersView = useQueryView(membersQuery);
  const directoryView = useQueryView(directoryQuery);
  const agentsView = useQueryView(agentsQuery);
  const teamsView = useQueryView(teamsQuery);
  const membersWaiting = ["loading", "reconnecting"].includes(membersView.kind);
  const activeKeys = useMemo(
    () => new Set((membersQuery.data ?? []).map((member) => `${member.subjectType}:${member.subjectId}`)),
    [membersQuery.data],
  );
  const usersById = useMemo(() => {
    const map = new Map<string, { name: string; image: string | null }>();
    for (const entry of directoryQuery.data?.users ?? []) {
      if (!entry.user) continue;
      map.set(entry.user.id, {
        name: entry.user.name ?? entry.user.email ?? "Unknown user",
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
  const groups = useMemo<SearchableSelectGroup<string, AccessSelectOption>[]>(() => {
    const people = (directoryQuery.data?.users ?? [])
      .filter((entry) => entry.user && !activeKeys.has(`user:${entry.user.id}`))
      .map((entry) => ({
        key: `user:${entry.user!.id}`,
        value: `user:${entry.user!.id}`,
        label: entry.user!.name ?? entry.user!.email ?? "Unknown user",
        searchText: entry.user!.email ?? "",
        identity: <Identity name={entry.user!.name ?? entry.user!.email ?? "Unknown user"} avatarUrl={entry.user!.image} size="sm" />,
      }));
    const agentOptions = (agentsQuery.data ?? [])
      .filter((agent) => !activeKeys.has(`agent:${agent.id}`))
      .map((agent) => ({
        key: `agent:${agent.id}`,
        value: `agent:${agent.id}`,
        label: agent.name,
        identity: <><AgentAvatar agent={agent} size={24} /><span className="truncate">{agent.name}</span></>,
      }));
    const teamOptions = teamsEnabled
      ? (teamsQuery.data?.teams ?? [])
          .filter(
            (team) => canShareWithTeam(team, isCompanyAdmin) && !activeKeys.has(`team:${team.id}`),
          )
          .map((team) => ({
            key: `team:${team.id}`,
            value: `team:${team.id}`,
            label: team.name,
            identity: <><TeamBadge size="sm" /><span className="truncate">{team.name}</span></>,
          }))
      : [];
    return [
      ...(teamOptions.length ? [{ id: "teams", label: "Teams", options: teamOptions }] : []),
      ...(people.length ? [{ id: "people", label: "People", options: people }] : []),
      ...(agentOptions.length ? [{ id: "agents", label: "Agents", options: agentOptions }] : []),
    ];
  }, [activeKeys, agentsQuery.data, directoryQuery.data, isCompanyAdmin, teamsEnabled, teamsQuery.data?.teams]);
  const selectedAgent = selection.startsWith("agent:")
    ? agentsById.get(selection.slice("agent:".length)) ?? null : null;
  const selectedTeam = selection.startsWith("team:")
    ? teamsQuery.data?.teams?.find((team) => team.id === selection.slice("team:".length)) ?? null
    : null;
  const sharingWithSharedAgent = project.visibility === "private"
    && selectedAgent
    && isSharedAgentVisibility(agentVisibilityFromPermissions(selectedAgent.permissions));
  const selectedGrantsStandardTrustRead = Boolean(
    project.visibility === "private" &&
      ((selectedAgent && getTrustPreset(selectedAgent.permissions) === "standard") ||
        (selectedTeam && (selectedTeam.standardTrustAgentCount ?? 0) > 0)),
  );
  const addMember = useMutation({
    mutationFn: async () => {
      const [subjectType, subjectId] = selection.split(/:(.+)/) as ["user" | "agent" | "team", string];
      return projectsApi.addAccessMember(project.id, { subjectType, subjectId }, project.companyId);
    },
    onSuccess: () => {
      setSelection("");
      queryClient.invalidateQueries({ queryKey: membersKey });
      // Project membership changes task access, descendants and cached discovery.
      queryClient.invalidateQueries({ queryKey: ["issues"] });
      pushToast({ title: "Project access added", tone: "success" });
    },
    onError: (error) => pushToast({ title: "Couldn't add project access", body: describeError(error).body, tone: "error" }),
  });
  const removeMember = useMutation({
    mutationFn: (memberId: string) => projectsApi.removeAccessMember(project.id, memberId, project.companyId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: membersKey });
      // Project membership changes task access, descendants and cached discovery.
      queryClient.invalidateQueries({ queryKey: ["issues"] });
      pushToast({ title: "Project access removed", tone: "success" });
    },
    onError: (error) => pushToast({ title: "Couldn't remove project access", body: describeError(error).body, tone: "error" }),
  });

  const placeholderText = teamsEnabled ? "Add a person, agent, or team" : "Add a person or agent";
  const members = membersQuery.data ?? [];

  return (
    <div className="space-y-3" data-testid="project-access-members">
      {directoryView.kind === "error" ||
      agentsView.kind === "error" ||
      (teamsEnabled && teamsView.kind === "error") ? (
        <div className="flex items-center justify-between gap-2 text-sm text-destructive">
          <span>
            {teamsEnabled && teamsView.kind === "error" && directoryView.kind !== "error" && agentsView.kind !== "error"
              ? "Couldn't load teams."
              : "Couldn't load the company access directory."}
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

      <div className="flex items-center gap-2">
        <SearchableSelect
          value={selection}
          groups={groups}
          renderValue={(option) => option ? renderAccessIdentity(option) : placeholderText}
          renderOption={renderAccessIdentity}
          onValueChange={(value) => setSelection(value)}
          placeholder={placeholderText}
          triggerAriaLabel={placeholderText}
          searchPlaceholder={teamsEnabled ? "Search people, agents, and teams" : "Search people and agents"}
          emptyMessage="No more company members to add"
          loading={[directoryView.kind, agentsView.kind, ...(teamsEnabled ? [teamsView.kind] : [])].some(kind => ["loading", "reconnecting"].includes(kind))}
          disabled={!canManage}
          className="min-w-0 flex-1"
        />
        <Button size="sm" disabled={!canManage || !selection || addMember.isPending} onClick={() => addMember.mutate()}>
          <UserPlus className="h-3.5 w-3.5" aria-hidden="true" /> Add
        </Button>
      </div>

      {selectedGrantsStandardTrustRead ? (
        <div
          role="alert"
          data-testid="project-low-trust-share-warning"
          className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning-surface px-3 py-2 text-xs leading-relaxed text-foreground"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
          <span>
            Granting{" "}
            <span className="font-semibold">
              {selectedTeam
                ? `${selectedTeam.name} (which includes standard-trust agents)`
                : selectedAgent?.name ?? "a standard-trust agent"}
            </span>{" "}
            access to this private project will automatically unassign any low-trust agents on
            tasks in this project and block them from writing to those tasks.
          </span>
        </div>
      ) : null}

      {sharingWithSharedAgent ? (
        <p className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-foreground">
          This agent can retain private project context in its memory and workspace for later runs.
          Removing access cannot erase what it has already learned.
        </p>
      ) : null}

      <div aria-label="Project access members" className="divide-y divide-border/60">
        {project.visibility !== "private" ? (
          <div className="flex items-center justify-between gap-3 py-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-muted-foreground">
                <Globe className="size-3.5" aria-hidden="true" />
              </span>
              <span className="truncate text-sm font-medium text-foreground">Everyone in the company</span>
            </div>
            <span className="shrink-0 text-xs text-muted-foreground">Open</span>
          </div>
        ) : null}

        {members.map((member) => {
          const isPersonalOwner =
            member.subjectType === "user" &&
            [project.personalOwnerUserId, project.privacyOwnerUserId].includes(member.subjectId);
          const displayName = member.subjectDisplayName ?? "Unknown member";
          const agent = member.subjectType === "agent" ? agentsById.get(member.subjectId) : undefined;
          const user = member.subjectType === "user" ? usersById.get(member.subjectId) : undefined;
          const roleLabel = isPersonalOwner
            ? "Owner"
            : member.subjectType === "agent"
              ? "Agent"
              : member.subjectType === "team"
                ? "Team"
                : "Person";

          return (
            <div key={member.id} className="flex items-center justify-between gap-3 py-2">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {member.subjectType === "team" ? (
                  <>
                    <TeamBadge size="sm" />
                    <span className="truncate text-sm font-medium text-foreground">{displayName}</span>
                  </>
                ) : member.subjectType === "agent" ? (
                  <>
                    {agent ? (
                      <AgentAvatar agent={agent} size={24} />
                    ) : (
                      <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-muted-foreground">
                        <Bot className="size-3.5" aria-hidden="true" />
                      </span>
                    )}
                    <span className="truncate text-sm font-medium text-foreground">{displayName}</span>
                  </>
                ) : (
                  <Identity
                    name={displayName}
                    avatarUrl={member.subjectAvatarUrl ?? user?.image ?? null}
                    size="sm"
                  />
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="text-xs text-muted-foreground">{roleLabel}</span>
                {!isPersonalOwner ? (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove ${displayName}`}
                    disabled={!canManage || removeMember.isPending}
                    onClick={() => removeMember.mutate(member.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
            </div>
          );
        })}

        {membersWaiting ? <p className="py-3 text-sm text-muted-foreground">Loading access…</p> : null}
        {membersView.kind === "error" ? (
          <p className="py-3 text-sm text-destructive">Couldn&apos;t load project access members.</p>
        ) : null}
      </div>
    </div>
  );
}
