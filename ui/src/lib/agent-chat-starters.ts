/**
 * Starter chips for a new, empty agent chat: up to three prompts written for
 * the agent on the other side, drawn from what it is working on, what its role
 * is for and which skills it carries. Pure: no React, no fetching.
 *
 * Chips fill the composer rather than send, so the person can edit a prompt
 * before it reaches an agent that can act. The prompts still only ask the
 * agent to report, explain or propose; none asks it to start work.
 *
 * Deterministic on purpose: the empty screen must render instantly and for
 * free, so no model call picks these. The order of preference is
 *   1. the task that most needs the person (blocked first, else most recent),
 *   2. the agent's role,
 *   3. one of its skills,
 *   4. a second task, then general fallbacks.
 */
import type { AgentRole, IssueStatus } from "@paperclipai/shared";

export const AGENT_CHAT_STARTER_COUNT = 3;

export type AgentChatStarterKind = "blocked" | "task" | "role" | "skill" | "catch-up" | "capabilities";

export interface AgentChatStarter {
  id: string;
  kind: AgentChatStarterKind;
  /** Short chip text. */
  label: string;
  /** What lands in the composer. */
  prompt: string;
}

export interface StarterAgent {
  name: string;
  role: AgentRole | string;
  title: string | null;
  capabilities: string | null;
}

export interface StarterTask {
  id: string;
  identifier: string | null;
  title: string;
  status: IssueStatus | string;
  updatedAt: Date | string;
  /** Set on chat conversations; those are never suggested as work. */
  conversationAgentId?: string | null;
}

export interface StarterSkill {
  key: string;
  name: string;
  description: string | null;
}

const OPEN_STATUSES = new Set(["todo", "in_progress", "in_review", "blocked"]);
const LABEL_TITLE_MAX = 32;

const ROLE_STARTERS: Record<string, { label: string; prompt: string }> = {
  ceo: { label: "What should we focus on this week?", prompt: "What should we focus on this week, and why? Rank the top three." },
  cto: { label: "Biggest technical risks right now", prompt: "What are the biggest technical risks right now, and what would you do about each?" },
  cmo: { label: "Ideas for this week's marketing", prompt: "Give me three marketing ideas for this week, with the one you'd pick and why." },
  cfo: { label: "How is spend tracking?", prompt: "How is spend tracking against budget this month? Flag anything that looks off." },
  security: { label: "Security issues I should know about", prompt: "Are there security issues I should know about? List them by severity." },
  engineer: { label: "What are you building right now?", prompt: "What are you building right now, and what's left before it ships?" },
  designer: { label: "Design work in progress", prompt: "What design work is in progress, and where do you need a decision from me?" },
  pm: { label: "What's next on the roadmap?", prompt: "What's next on the roadmap, and what's at risk of slipping?" },
  qa: { label: "What's failing or flaky?", prompt: "What's failing or flaky right now, and how bad is each one?" },
  devops: { label: "Is anything unhealthy?", prompt: "Is anything unhealthy in our systems right now? Start with what needs action." },
  researcher: { label: "What have you learned lately?", prompt: "What have you learned recently that I should know? Lead with what changes a decision." },
};

/** Skills every agent carries for plumbing; suggesting them says nothing about the agent. */
function isPlumbingSkill(key: string): boolean {
  const k = key.toLowerCase();
  return k.includes("paperclip") || k.includes("memory") || k.startsWith("_") || k.includes("skill-router");
}

export function humanizeSkillKey(key: string): string {
  const last = key.split("/").pop() ?? key;
  const words = last.replace(/[-_]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key;
}

export function shortTitle(title: string, max = LABEL_TITLE_MAX): string {
  const clean = title.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  const atWord = cut.lastIndexOf(" ");
  return `${(atWord > max * 0.6 ? cut.slice(0, atWord) : cut).trimEnd()}…`;
}

function taskRef(task: StarterTask): string {
  return task.identifier ? `“${task.title}” (${task.identifier})` : `“${task.title}”`;
}

function time(value: Date | string): number {
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

/** First sentence of the agent's capabilities, for the subline. */
export function capabilitySummary(capabilities: string | null | undefined, max = 140): string | null {
  const text = capabilities?.replace(/\s+/g, " ").trim();
  if (!text) return null;
  const sentence = text.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? text;
  if (sentence.length <= max) return sentence;
  return shortTitle(sentence, max);
}

function blockedStarter(task: StarterTask): AgentChatStarter {
  return {
    id: `blocked:${task.id}`,
    kind: "blocked",
    label: `What's blocking ${shortTitle(task.title)}?`,
    prompt: `What's blocking ${taskRef(task)}, and what do you need from me to move it?`,
  };
}

function taskStarter(task: StarterTask): AgentChatStarter {
  return {
    id: `task:${task.id}`,
    kind: "task",
    label: `Where does ${shortTitle(task.title)} stand?`,
    prompt: `Where does ${taskRef(task)} stand, and what's the next step?`,
  };
}

function roleStarter(agent: StarterAgent): AgentChatStarter | null {
  const preset = ROLE_STARTERS[agent.role];
  if (preset) return { id: `role:${agent.role}`, kind: "role", ...preset };
  return null;
}

function skillStarter(skill: StarterSkill): AgentChatStarter {
  return {
    id: `skill:${skill.key}`,
    kind: "skill",
    label: `What could you do with ${shortTitle(skill.name, 28)}?`,
    prompt: `What could you do for me with your ${skill.name} skill, given what we're working on? Suggest a few options; don't start yet.`,
  };
}

const CATCH_UP: AgentChatStarter = {
  id: "catch-up",
  kind: "catch-up",
  label: "Catch me up",
  prompt: "Catch me up on what you've worked on recently and what's next.",
};

function capabilitiesStarter(agent: StarterAgent): AgentChatStarter {
  const who = agent.title?.trim() || "you";
  return {
    id: "capabilities",
    kind: "capabilities",
    label: "What can you take off my plate?",
    prompt: who === "you"
      ? "What can you take off my plate? Give me three concrete things, based on your role and skills."
      : `As our ${who}, what can you take off my plate? Give me three concrete things, based on your role and skills.`,
  };
}

/** Open, non-chat tasks, most recently updated first. */
export function rankStarterTasks(tasks: readonly StarterTask[]): StarterTask[] {
  return tasks
    .filter(task => OPEN_STATUSES.has(task.status) && !task.conversationAgentId && task.title.trim())
    .slice()
    .sort((a, b) => time(b.updatedAt) - time(a.updatedAt));
}

export function pickAgentChatStarters(input: {
  agent: StarterAgent;
  tasks?: readonly StarterTask[];
  skills?: readonly StarterSkill[];
}): AgentChatStarter[] {
  const tasks = rankStarterTasks(input.tasks ?? []);
  const blocked = tasks.find(task => task.status === "blocked");
  const firstTask = blocked ?? tasks[0];
  const secondTask = tasks.find(task => task !== firstTask);
  const skill = (input.skills ?? [])
    .filter(item => !isPlumbingSkill(item.key) && item.name.trim())
    .sort((a, b) => Number(!!b.description) - Number(!!a.description))[0];

  const candidates: Array<AgentChatStarter | null> = [
    firstTask ? (firstTask === blocked ? blockedStarter(firstTask) : taskStarter(firstTask)) : null,
    roleStarter(input.agent),
    skill ? skillStarter(skill) : null,
    secondTask ? (secondTask.status === "blocked" ? blockedStarter(secondTask) : taskStarter(secondTask)) : null,
    CATCH_UP,
    capabilitiesStarter(input.agent),
  ];
  const picks: AgentChatStarter[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    picks.push(candidate);
    if (picks.length === AGENT_CHAT_STARTER_COUNT) break;
  }
  return picks;
}

/** The line under the question: what this agent is for, in its own words when it has them. */
export function agentChatSubline(agent: StarterAgent): string {
  const summary = capabilitySummary(agent.capabilities);
  if (summary) return summary;
  const title = agent.title?.trim();
  return title
    ? `${agent.name} is your ${title}. Ask a question, think something through, or hand over the next step.`
    : `Ask ${agent.name} a question, think something through, or hand over the next step.`;
}
