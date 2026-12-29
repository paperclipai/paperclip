export type Actor = "person" | "agent";
export interface TraceMessage {
  id: string;
  at: number;
  actor: Actor;
  body: string;
  step: string | null;
  runId: string | null;
  replyTo: string[];
  steeredIntoRunId?: string | null;
  reactions: { emoji: string; actor: Actor; at: number }[];
}
export interface TraceTask {
  id: string;
  identifier: string;
  title: string;
  description: string;
  createdAt: number;
  createdByRunId: string | null;
  parentId: string | null;
  sourceMessageId?: string | null;
  handedOff: boolean;
  statuses: { status: string; at: number }[];
  groups: { group: string; at: number }[];
  documents: { key: string; title: string; body: string; updatedAt?: number; versions?: { at: number; body: string }[] }[];
  comments: { actor: Actor; body: string; at: number; runId?: string | null }[];
}
export interface TraceCard {
  id: string;
  issueId: string;
  kind: string;
  status: string;
  at: number;
  prompt: string;
  sourceMessageIds?: string[];
  inChat: boolean;
  shownAt?: number | null;
  answer?: { text: string; at: number };
}
export interface TraceRun {
  id: string;
  issueId: string | null;
  reason: string | null;
  wokenByMessageIds?: string[];
  startedAt: number | null;
  finishedAt: number | null;
  status: string;
}
export interface Trace {
  scenario: string;
  label: string;
  agent: string;
  startedAt: number;
  endedAt: number;
  timedOut: boolean;
  chatId: string;
  chatDocuments?: TraceTask["documents"];
  messages: TraceMessage[];
  tasks: TraceTask[];
  cards: TraceCard[];
  runs: TraceRun[];
  updateLevel: string | null;
  projects: { id: string; name: string; status: string }[];
}
export interface Check {
  id: string;
  passed: boolean;
  detail: string;
}
export type WaitFor = "reply" | "task-created" | "task-running" | "task-done" | "tasks-settled" | "chat-idle" | "task-question";
export interface Step {
  key: string;
  say: string;
  waitFor?: WaitFor;
  after?: number;
  answersTaskQuestion?: boolean;
  replyTo?: string;
  replyToAnswerOf?: string;
  file?: { name: string; text: string };
  restartFirst?: boolean;
}
export interface Scenario {
  id: string;
  title: string;
  good: string;
  projects?: { name: string; description: string }[];
  steps: Step[];
  task?: { title: string; description: string };
  taskFirst?: boolean;
  maxSeconds: number;
  startWithoutAsking: boolean;
  reportsWithheld?: boolean;
  needsRestart?: boolean;
  checks: (trace: Trace) => Check[];
  expects?: Record<string, string>;
}
