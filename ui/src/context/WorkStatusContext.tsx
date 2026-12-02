import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Agent, AttentionItem, Issue } from "@paperclipai/shared";
import { heartbeatsApi } from "@/api/heartbeats";
import { useAgentChatNavigation } from "@/hooks/useAgentChatNavigation";
import { useApprovalQueue } from "@/hooks/useApprovalQueue";
import { useSessionRows } from "@/hooks/useSessions";
import { queryKeys } from "@/lib/queryKeys";
import { sessionAgentId } from "@/lib/sessions";

export type WorkStatus = { needsAttention: number; working: boolean };
type SessionStatusRow = Pick<Issue, "id" | "isUnreadForMe" | "unreadMessageCount">;

export const idleWorkStatus: WorkStatus = { needsAttention: 0, working: false };

export function rollUpWorkStatus(children: Iterable<WorkStatus>): WorkStatus {
  let needsAttention = 0;
  let working = false;
  for (const child of children) {
    needsAttention += child.needsAttention;
    working ||= child.working;
  }
  return { needsAttention, working };
}

function idFrom(value: unknown) {
  return typeof value === "string" ? value : null;
}

function attentionTargets(item: AttentionItem) {
  return {
    issueId: item.relatedIssue?.id ?? (item.subject.kind === "issue" ? item.subject.id : idFrom(item.subject.metadata?.issueId)),
    agentId: (item.subject.kind === "agent" ? item.subject.id : idFrom(item.subject.metadata?.agentId))
      ?? (item.requester?.kind === "agent" ? item.requester.id : idFrom(item.subject.metadata?.requestedByAgentId)),
  };
}

const WorkStatusContext = createContext({
  forIssue: (row: SessionStatusRow) => ({ needsAttention: row.unreadMessageCount ?? Number(!!row.isUnreadForMe), working: false }),
  forAgent: (agent: Pick<Agent, "id" | "status">) => ({ ...idleWorkStatus, working: agent.status === "running" }),
  forProject: (_projectId: string, _rows?: readonly SessionStatusRow[]) => idleWorkStatus,
  agentTotal: idleWorkStatus,
  sessionTotal: idleWorkStatus,
});

export function WorkStatusProvider({ children }: { children: ReactNode }) {
  const { companyId, userId, chats } = useAgentChatNavigation();
  const { active } = useSessionRows({ includeArchived: false });
  const { entries, attention, accountReady } = useApprovalQueue(companyId);
  const { data: runs } = useQuery({
    queryKey: queryKeys.liveRuns(companyId ?? ""),
    queryFn: () => heartbeatsApi.liveRunsForCompany(companyId!),
    enabled: !!companyId && accountReady,
    staleTime: 30_000,
  });

  const value = useMemo(() => {
    const activeRows = accountReady ? active.data ?? [] : [];
    const chatRows = accountReady ? chats.data ?? [] : [];
    const rowsById = new Map([...activeRows, ...chatRows].map(row => [row.id, row]));
    const runningIssues = new Set<string>();
    const runningAgents = new Set<string>();
    for (const run of accountReady ? runs ?? [] : []) {
      if (run.status !== "running") continue;
      if (run.issueId) runningIssues.add(run.issueId);
      runningAgents.add(run.agentId);
    }

    const issueAttention = new Map<string, number>();
    const agentAttention = new Map<string, number>();
    const count = (map: Map<string, number>, id: string) => map.set(id, (map.get(id) ?? 0) + 1);
    const add = (issueId: string | null, agentId: string | null) => {
      if (issueId) count(issueAttention, issueId);
      if (agentId && (!issueId || !rowsById.has(issueId))) count(agentAttention, agentId);
    };
    for (const entry of entries) {
      switch (entry.kind) {
        case "attention": {
          const item = entry.item;
          if (item.dismissal?.isActive || (item.audience.kind === "user" && item.audience.userId !== userId)) break;
          const { issueId, agentId } = attentionTargets(item);
          add(issueId, agentId);
          break;
        }
        case "tool":
          add(entry.item.request.issueId, entry.item.requestedByAgentId);
          break;
        case "board":
          add(idFrom(entry.item.payload.issueId), entry.item.requestedByAgentId);
          break;
      }
    }
    for (const item of accountReady ? attention.data?.items ?? [] : []) {
      if (item.sourceKind !== "failed_run" || item.dismissal?.isActive
        || (item.audience.kind === "user" && item.audience.userId !== userId)) continue;
      const { issueId, agentId } = attentionTargets(item);
      add(issueId, agentId);
    }

    const forIssue = (row: SessionStatusRow): WorkStatus => {
      const current = rowsById.get(row.id) ?? row;
      return {
        needsAttention: (issueAttention.get(row.id) ?? 0) + (current.unreadMessageCount ?? (current.isUnreadForMe ? 1 : 0)),
        working: runningIssues.has(row.id),
      };
    };
    const byAgent = new Map<string, WorkStatus>();
    const byProject = new Map<string, Issue[]>();
    for (const row of rowsById.values()) {
      const id = sessionAgentId(row);
      if (id) byAgent.set(id, rollUpWorkStatus([byAgent.get(id) ?? idleWorkStatus, forIssue(row)]));
      if (row.projectId) {
        const project = byProject.get(row.projectId);
        if (project) project.push(row);
        else byProject.set(row.projectId, [row]);
      }
    }
    const forAgent = (agent: Pick<Agent, "id" | "status">): WorkStatus => ({
      needsAttention: Math.max(Number(agent.status === "pending_approval"),
        (byAgent.get(agent.id)?.needsAttention ?? 0) + (agentAttention.get(agent.id) ?? 0)),
      working: runningAgents.has(agent.id) || agent.status === "running",
    });

    return {
      forIssue,
      forAgent,
      forProject: (id: string, rows: readonly SessionStatusRow[] = []) => {
        const unique = new Map([...(byProject.get(id) ?? []), ...rows].map(row => [row.id, row]));
        return rollUpWorkStatus([...unique.values()].map(forIssue));
      },
      agentTotal: rollUpWorkStatus([...new Set([...byAgent.keys(), ...agentAttention.keys(), ...runningAgents])]
        .map(id => forAgent({ id, status: "idle" }))),
      sessionTotal: rollUpWorkStatus(activeRows.map(forIssue)),
    };
  }, [active.data, chats.data, runs, entries, attention.data, accountReady, userId]);

  return <WorkStatusContext.Provider value={value}>{children}</WorkStatusContext.Provider>;
}

export const useWorkStatus = () => useContext(WorkStatusContext);
