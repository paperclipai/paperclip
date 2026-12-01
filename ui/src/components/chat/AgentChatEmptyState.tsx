import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { CircleAlert, Compass, History, Lightbulb, ListTodo, Zap, type LucideIcon } from "lucide-react";
import type { Agent } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { companySkillsApi } from "@/api/companySkills";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";
import {
  agentChatSubline,
  humanizeSkillKey,
  pickAgentChatStarters,
  type AgentChatStarter,
  type AgentChatStarterKind,
  type StarterSkill,
} from "@/lib/agent-chat-starters";

const KIND_ICONS: Record<AgentChatStarterKind, LucideIcon> = {
  blocked: CircleAlert,
  task: ListTodo,
  role: Compass,
  skill: Zap,
  "catch-up": History,
  capabilities: Lightbulb,
};

/** Shares its cache with the chat's task rail (AgentChatAgentTasks). */
const AGENT_TASK_LIMIT = 200;

type StarterSource = Pick<Agent, "id" | "companyId" | "name" | "role" | "title" | "capabilities">;

export function AgentChatEmptyStateView({
  agent,
  starters,
  onPick,
}: {
  agent: Pick<Agent, "name" | "role" | "title" | "capabilities">;
  /** Null while the agent's work and skills load; the space stays reserved. */
  starters: AgentChatStarter[] | null;
  onPick: (prompt: string) => void;
}) {
  return (
    <div data-testid="agent-chat-empty-state" className="flex min-h-full flex-1 flex-col items-center justify-center px-4 py-10 text-center">
      <div className="flex w-full max-w-xl flex-col items-center gap-6">
        <div className="flex flex-col items-center gap-2">
          <h2 className="text-balance text-2xl font-semibold tracking-tight text-foreground">What should we work on?</h2>
          <p className="max-w-md text-balance text-sm leading-relaxed text-muted-foreground">{agentChatSubline(agent)}</p>
        </div>
        <div className="flex min-h-9 flex-wrap justify-center gap-2" aria-busy={starters === null}>
          {(starters ?? []).map(starter => {
            const Icon = KIND_ICONS[starter.kind];
            return (
              <button
                key={starter.id}
                type="button"
                title={starter.prompt}
                onClick={() => onPick(starter.prompt)}
                className="inline-flex max-w-full items-center gap-2 rounded-lg border border-border px-3 py-1.5 text-sm text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate">{starter.label}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/**
 * The empty agent chat: a question, what this agent is for, and up to three
 * starter chips picked from its open tasks, role and skills. A chip fills the
 * composer; nothing is sent until the person sends it.
 */
export function AgentChatEmptyState({ agent, onPick }: { agent: StarterSource; onPick: (prompt: string) => void }) {
  const tasks = useQuery({
    queryKey: queryKeys.issues.listParticipatedByAgent(agent.companyId, agent.id),
    queryFn: () => issuesApi.list(agent.companyId, { participantAgentId: agent.id, sortField: "updated", sortDir: "desc", limit: AGENT_TASK_LIMIT }),
    staleTime: 30_000,
  });
  const agentSkills = useQuery({
    queryKey: queryKeys.agents.skills(agent.id),
    queryFn: () => agentsApi.skills(agent.id, agent.companyId),
    staleTime: 60_000,
  });
  const desiredKeys = useMemo(
    () => agentSkills.data?.entries.filter(entry => entry.desired).map(entry => entry.key) ?? agentSkills.data?.desiredSkills ?? [],
    [agentSkills.data],
  );
  const companySkills = useQuery({
    queryKey: queryKeys.companySkills.list(agent.companyId),
    queryFn: () => companySkillsApi.list(agent.companyId),
    enabled: desiredKeys.length > 0,
    staleTime: 5 * 60_000,
  });
  // A failed lookup only means fewer specific chips, never an error on the
  // empty screen; fall back to what loaded.
  const settled = !tasks.isPending || tasks.isError;
  const skillsSettled = (!agentSkills.isPending || agentSkills.isError)
    && (desiredKeys.length === 0 || !companySkills.isPending || companySkills.isError);
  const starters = useMemo(() => {
    if (!settled || !skillsSettled) return null;
    const byKey = new Map((companySkills.data ?? []).map(skill => [skill.key, skill]));
    const skills: StarterSkill[] = desiredKeys.map(key => {
      const known = byKey.get(key);
      return { key, name: known?.name?.trim() || humanizeSkillKey(key), description: known?.description ?? null };
    });
    return pickAgentChatStarters({ agent, tasks: tasks.data ?? [], skills });
  }, [settled, skillsSettled, companySkills.data, desiredKeys, agent, tasks.data]);
  return <AgentChatEmptyStateView agent={agent} starters={starters} onPick={onPick} />;
}
