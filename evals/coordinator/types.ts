export type Actor = "person" | "agent";
export interface TraceMessage {
  id: string;
  at: number;
  actor: Actor;
  body: string;
  /** The scenario step that sent this message; null for agent messages. */
  step: string | null;
  runId: string | null;
  replyTo: string[];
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
  handedOff: boolean;
  /** Observed status changes, oldest first. */
  statuses: { status: string; at: number }[];
  /** Observed task group changes, when the server reports groups. */
  groups: { group: string; at: number }[];
  documents: { key: string; title: string; body: string; updatedAt?: number }[];
  comments: { actor: Actor; body: string; at: number }[];
}
export interface TraceCard {
  id: string;
  issueId: string;
  kind: string;
  status: string;
  at: number;
  prompt: string;
  /** The chat itself showed this request, so the person did not have to open the task. */
  inChat: boolean;
}
export interface TraceRun {
  id: string;
  issueId: string | null;
  reason: string | null;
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
  /** Documents saved on the chat itself. Absent in older result files. */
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
export type WaitFor = "reply" | "task-created" | "task-running" | "task-done" | "tasks-settled" | "chat-idle";
export interface Step {
  key: string;
  say: string;
  /** Wait for this state first, then for `after` seconds. */
  waitFor?: WaitFor;
  after?: number;
  replyTo?: string;
  /** Reply to the first message the agent sent about the task of this step. */
  replyToAnswerOf?: string;
  /** A text file attached to this message. */
  file?: { name: string; text: string };
  /** Restart the server right before this message. */
  restartFirst?: boolean;
}
export interface Scenario {
  id: string;
  title: string;
  /** What a capable coordinator does here. Shown to the judge, never to the agent. */
  good: string;
  projects?: { name: string; description: string }[];
  steps: Step[];
  /** Assign this task to the agent directly, without the chat. */
  task?: { title: string; description: string };
  maxSeconds: number;
  /** Work may start without the person accepting a card. */
  startWithoutAsking: boolean;
  /** The person asked not to hear about finished work. */
  reportsWithheld?: boolean;
  /** Restarts the server, so it runs alone and only when a restart command is given. */
  needsRestart?: boolean;
  checks: (trace: Trace) => Check[];
}
