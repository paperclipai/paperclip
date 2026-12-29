import type { FolderListResult, RoutineListItem } from "@paperclipai/shared";
import type { CompanyUserProfile } from "@/lib/company-members";
import { baseRoutine } from "../../fixtures/routineWebhooks";
import { storybookAgents, storybookProjects } from "../../fixtures/paperclipData";

const [runtime, budget] = storybookProjects;
const [codex, qa, cto] = storybookAgents;

type Seed = [title: string, folderId: string | null, projectId: string | null, agentId: string, userId: string, lastRun: [string, string] | null, extra?: Partial<RoutineListItem>];

const seeds: Seed[] = [
  ["Nightly staging health check", "ops", runtime.id, qa.id, "user-board", ["2026-12-29T03:00:00Z", "completed"]],
  ["Slow query report", "ops", runtime.id, codex.id, "person-alex", ["2026-12-28T06:00:00Z", "completed"]],
  ["Rotate preview credentials", "ops", runtime.id, cto.id, "user-board", ["2026-12-27T09:00:00Z", "failed"]],
  ["Clean up old previews", "ops", runtime.id, codex.id, "person-alex", null, { status: "paused" }],
  ["Weekly project review", "reviews", budget.id, cto.id, "user-board", ["2026-12-28T08:00:00Z", "completed"]],
  ["Open PR sweep", "reviews", runtime.id, qa.id, "user-board", ["2026-12-29T07:30:00Z", "completed"]],
  ["Monthly budget check", "reviews", budget.id, cto.id, "person-alex", ["2026-12-01T09:00:00Z", "completed"]],
  ["Release notes draft", "content", runtime.id, codex.id, "person-alex", ["2026-12-26T15:00:00Z", "completed"]],
  ["Changelog post for the community", "content", null, codex.id, "person-alex", ["2026-12-24T15:00:00Z", "completed"]],
  ["Daily company summary", null, null, cto.id, "user-board", ["2026-12-29T08:00:00Z", "completed"]],
  ["Triage new bug reports", null, runtime.id, qa.id, "person-alex", ["2026-12-29T10:00:00Z", "completed"]],
  ["Review stale tasks", null, null, cto.id, "user-board", ["2026-12-28T12:00:00Z", "completed"], { originKind: "built_in_agent_bundle" }],
];

export const initialRoutines = seeds.map(([title, folderId, projectId, assigneeAgentId, responsibleUserId, run, extra], index) => ({
  ...baseRoutine,
  id: `routine-${index}`,
  title,
  description: null,
  folderId,
  projectId,
  assigneeAgentId,
  responsibleUserId,
  lastRun: run ? { triggeredAt: run[0], status: run[1] } : null,
  lastTriggeredAt: run ? run[0] : null,
  createdAt: `2026-11-${10 + index}T08:00:00Z`,
  updatedAt: `2026-12-${10 + index}T08:00:00Z`,
  ...extra,
})) as unknown as RoutineListItem[];

export const initialFolders = [
  { id: "ops", name: "Operations", color: "emerald" },
  { id: "reviews", name: "Reviews", color: "indigo" },
  { id: "content", name: "Content", color: "amber" },
].map((folder, position) => ({ ...folder, kind: "routine", parentId: null, position, itemCount: 0 })) as unknown as FolderListResult["folders"];

export const directoryUsers = [
  { principalId: "user-board", status: "active", user: { name: "Taylor Morgan", email: "taylor@example.test", image: null } },
  { principalId: "person-alex", status: "active", user: { name: "Alex Chen", email: "alex@example.test", image: null } },
];

export const userById = new Map<string, CompanyUserProfile>(
  directoryUsers.map(({ principalId, user }) => [principalId, { label: user.name, image: user.image }]),
);
export const agentById = new Map(storybookAgents.map(agent => [agent.id, agent]));
export const projectById = new Map(storybookProjects.map(project => [project.id, project]));
export { storybookAgents as agents, storybookProjects as projects };
