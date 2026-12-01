import { z } from "zod";

/**
 * Config change requests: an agent proposes one exact change to its own setup
 * (or a report's, or the company's), the owner approves or rejects it as one
 * Inbox card, and on approval the server applies exactly the stored change.
 * Without approval nothing changes, and some kinds of change never go through
 * this path at all (see CONFIG_CHANGE_FORBIDDEN_KINDS).
 *
 * The request is stored as an approval of type `config_change`; its payload is
 * `ConfigChangeApprovalPayload`.
 */

export const CONFIG_CHANGE_KINDS = [
  "agent_instructions_file",
  "agent_skills",
  "tool_connect",
  "company_instructions",
  "agent_runtime_config",
] as const;
export type ConfigChangeKind = (typeof CONFIG_CHANGE_KINDS)[number];

export const CONFIG_CHANGE_KIND_LABELS: Record<ConfigChangeKind, string> = {
  agent_instructions_file: "Instructions file",
  agent_skills: "Skills",
  tool_connect: "Connect a tool",
  company_instructions: "Company instructions",
  agent_runtime_config: "Runtime settings",
};

/**
 * Changes that stay manual even with approval. Asking for one of these is
 * refused with the reason, so the agent can tell the owner what to do instead.
 */
export const CONFIG_CHANGE_FORBIDDEN_KINDS: Record<string, string> = {
  secret: "Secrets and credential values are entered by a person in Settings, never through a change request.",
  secrets: "Secrets and credential values are entered by a person in Settings, never through a change request.",
  credential: "Secrets and credential values are entered by a person in Settings, never through a change request.",
  credentials: "Secrets and credential values are entered by a person in Settings, never through a change request.",
  api_key: "Secrets and credential values are entered by a person in Settings, never through a change request.",
  spend: "Spending money stays manual; a change request can't spend or raise a budget.",
  budget: "Spending money stays manual; a change request can't spend or raise a budget.",
  payment: "Spending money stays manual; a change request can't spend or raise a budget.",
  purchase: "Spending money stays manual; a change request can't spend or raise a budget.",
  send_message: "Messages outside Veto are sent by a person; a change request can't send one.",
  message: "Messages outside Veto are sent by a person; a change request can't send one.",
  email: "Messages outside Veto are sent by a person; a change request can't send one.",
  delete: "Deleting data stays manual; a change request can't delete anything.",
  delete_agent: "Deleting data stays manual; a change request can't delete anything.",
  delete_file: "Deleting data stays manual; a change request can't delete anything.",
  permissions: "Permission and access grants are changed by a person in Settings.",
};

const FORBIDDEN_KIND_PATTERN =
  /(secret|credential|token|password|api[_-]?key|spend|budget|pay|purchase|billing|invoice|send|message|email|sms|text_message|delete|destroy|terminate|permission|grant)/i;

/** Why this kind of change can't be requested, or null when it may be. */
export function configChangeForbiddenReason(kind: unknown): string | null {
  if (typeof kind !== "string") return null;
  const key = kind.trim().toLowerCase();
  if ((CONFIG_CHANGE_KINDS as readonly string[]).includes(key)) return null;
  if (CONFIG_CHANGE_FORBIDDEN_KINDS[key]) return CONFIG_CHANGE_FORBIDDEN_KINDS[key]!;
  if (FORBIDDEN_KIND_PATTERN.test(key)) {
    return "That kind of change stays manual (secrets, spending, outside messages and deletes are never applied through a change request).";
  }
  return null;
}

/** Models no agent may be switched to through any path. */
export const CONFIG_CHANGE_BANNED_MODELS = ["gpt-6.1-sol"] as const;

export function isBannedConfigChangeModel(model: unknown): boolean {
  if (typeof model !== "string") return false;
  const normalized = model.trim().toLowerCase();
  const bare = normalized.split("/").pop() ?? normalized;
  return CONFIG_CHANGE_BANNED_MODELS.some((banned) => bare === banned || bare.startsWith(`${banned}-`) || bare.startsWith(`${banned}:`));
}

/** Text that looks like a pasted credential. Requests carrying one are refused. */
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];

export function looksLikeSecretValue(text: unknown): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(text));
}

const CREDENTIAL_QUERY_KEY = /^(?:token|access[_-]?token|api[_-]?key|key|secret|client[_-]?secret|password|pass|auth|authorization|sig|signature|code)$/i;

/** Why a tool link can't be used as given (it carries a credential), or null. */
export function toolLinkCredentialProblem(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return "The link isn't a valid URL.";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "Only http(s) links can be connected.";
  if (url.username || url.password) return "The link carries a username or password. Send the plain link; a person enters credentials.";
  for (const key of url.searchParams.keys()) {
    if (CREDENTIAL_QUERY_KEY.test(key)) {
      return `The link carries a credential (\`${key}\`). Send the plain link; a person enters credentials.`;
    }
  }
  return null;
}

export const CONFIG_CHANGE_RUNTIME_FIELDS = [
  "model",
  "effort",
  "modelReasoningEffort",
  "maxTurnsPerRun",
  "timeoutSec",
] as const;
export type ConfigChangeRuntimeField = (typeof CONFIG_CHANGE_RUNTIME_FIELDS)[number];

export const CONFIG_CHANGE_RUNTIME_FIELD_LABELS: Record<ConfigChangeRuntimeField, string> = {
  model: "Model",
  effort: "Effort",
  modelReasoningEffort: "Reasoning effort",
  maxTurnsPerRun: "Max turns per run",
  timeoutSec: "Timeout (seconds)",
};

const agentIdSchema = z.string().uuid();

const agentInstructionsFileChangeSchema = z.object({
  kind: z.literal("agent_instructions_file"),
  agentId: agentIdSchema,
  path: z.string().trim().min(1).max(500)
    .refine((value) => !value.startsWith("/") && !value.split(/[\\/]/).includes(".."), "Use a path inside the agent's instructions folder"),
  content: z.string().max(200_000),
}).strict();

const agentSkillsChangeSchema = z.object({
  kind: z.literal("agent_skills"),
  agentId: agentIdSchema,
  mode: z.enum(["add", "remove", "replace"]),
  skills: z.array(z.string().trim().min(1).max(300)).max(100),
}).strict().superRefine((value, ctx) => {
  if (value.mode !== "replace" && value.skills.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["skills"], message: "Name at least one skill" });
  }
});

const toolConnectChangeSchema = z.object({
  kind: z.literal("tool_connect"),
  link: z.string().trim().url().max(2000),
  name: z.string().trim().min(1).max(160).optional(),
  /** Agents that get the tool once it's connected. */
  agentIds: z.array(agentIdSchema).max(50).default([]),
}).strict().superRefine((value, ctx) => {
  const problem = toolLinkCredentialProblem(value.link);
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["link"], message: problem });
});

const companyInstructionsChangeSchema = z.object({
  kind: z.literal("company_instructions"),
  instructions: z.string().max(20_000),
}).strict();

const runtimeChangesSchema = z.object({
  model: z.string().trim().min(1).max(200).optional(),
  effort: z.string().trim().min(1).max(40).optional(),
  modelReasoningEffort: z.string().trim().min(1).max(40).optional(),
  maxTurnsPerRun: z.number().int().min(1).max(10_000).optional(),
  timeoutSec: z.number().int().min(0).max(86_400).optional(),
}).strict().superRefine((value, ctx) => {
  if (Object.values(value).every((entry) => entry === undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Name at least one setting to change" });
  }
  if (isBannedConfigChangeModel(value.model)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["model"], message: `${value.model} is not allowed for any agent` });
  }
});

const agentRuntimeConfigChangeSchema = z.object({
  kind: z.literal("agent_runtime_config"),
  agentId: agentIdSchema,
  changes: runtimeChangesSchema,
}).strict();

export const configChangeSchema = z.discriminatedUnion("kind", [
  agentInstructionsFileChangeSchema,
  agentSkillsChangeSchema,
  toolConnectChangeSchema,
  companyInstructionsChangeSchema,
  agentRuntimeConfigChangeSchema,
]);
export type ConfigChange = z.infer<typeof configChangeSchema>;
export type ConfigChangeOf<K extends ConfigChangeKind> = Extract<ConfigChange, { kind: K }>;

export const proposeConfigChangeSchema = z.object({
  change: configChangeSchema,
  /** Why the change is needed, in plain words. Shown on the owner's card. */
  reason: z.string().trim().min(1).max(4_000),
  /** The task this came from. The result is posted there. */
  issueId: z.string().uuid().optional().nullable(),
}).strict();
export type ProposeConfigChange = z.infer<typeof proposeConfigChangeSchema>;

export const CONFIG_CHANGE_OUTCOME_STATES = ["applied", "stale", "rejected"] as const;
export type ConfigChangeOutcomeState = (typeof CONFIG_CHANGE_OUTCOME_STATES)[number];

export interface ConfigChangeDiff {
  /** What the two sides are, e.g. "AGENTS.md" or "Skills". */
  label: string;
  before: string;
  after: string;
}

export interface ConfigChangeOutcome {
  state: ConfigChangeOutcomeState;
  message: string;
  at: string;
  byUserId: string | null;
  details?: Record<string, unknown>;
}

/** The payload of an approval of type `config_change`. */
export interface ConfigChangeApprovalPayload {
  configChangeVersion: 1;
  kind: ConfigChangeKind;
  /** Card title, e.g. "Add 2 skills to Product Lead". */
  title: string;
  /** Plain-English summary of what changes. */
  summary: string;
  reason: string;
  /** The exact change the server applies on approval. */
  change: ConfigChange;
  target: { agentId: string | null; agentName: string | null; label: string };
  /** What the target looked like when the change was proposed. */
  before: unknown;
  beforeHash: string;
  diff: ConfigChangeDiff;
  issueId: string | null;
  requestedByAgentId: string | null;
  outcome?: ConfigChangeOutcome | null;
}

export function isConfigChangeApprovalPayload(value: unknown): value is ConfigChangeApprovalPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.configChangeVersion === 1
    && typeof record.kind === "string"
    && (CONFIG_CHANGE_KINDS as readonly string[]).includes(record.kind)
    && !!record.diff && typeof record.diff === "object";
}
