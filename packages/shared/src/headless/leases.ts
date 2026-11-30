import { z } from "zod";
import type { IssuePriority, IssueStatus } from "../constants.js";
import type { IssueScope } from "./identity.js";
import { SCHEMA_REF_REGEX, schemaBlockSchema, type SchemaBlock } from "./schemas.js";

const DURATION_RE = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i;

const UNIT_MULTIPLIERS_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export function parseDurationMs(input: string | number): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw new Error(`Invalid duration number: ${input}`);
    }
    return Math.floor(input);
  }
  const trimmed = input.trim();
  const match = DURATION_RE.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid duration "${input}": expected <number><ms|s|m|h|d> (e.g. "30s", "5m", "2h", "7d")`,
    );
  }
  const amount = Number.parseFloat(match[1]!);
  const unit = match[2]!.toLowerCase();
  const multiplier = UNIT_MULTIPLIERS_MS[unit];
  if (!Number.isFinite(amount) || amount < 0 || multiplier === undefined) {
    throw new Error(`Invalid duration "${input}"`);
  }
  return Math.floor(amount * multiplier);
}

export const durationValueSchema = z
  .union([z.number().finite().nonnegative(), z.string().min(1)])
  .transform((val, ctx) => {
    try {
      return parseDurationMs(val);
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        message: err instanceof Error ? err.message : "Invalid duration",
      });
      return z.NEVER;
    }
  });

export const TaskClaimRequestSchema = z
  .object({
    issueId: z.string().min(1).optional(),
    ready: z.boolean().optional(),
    channel: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    labels: z.array(z.string().min(1)).optional(),
    leaseSec: z.number().int().min(1).max(86400).optional(),
    lease: z.union([z.number().finite().positive(), z.string().min(1)]).optional(),
    waitSec: z.number().finite().nonnegative().optional(),
    wait: z.union([z.number().finite().nonnegative(), z.string().min(1)]).optional(),
    includeUntrusted: z.boolean().optional(),
  })
  .strict();

export type TaskClaimRequest = z.input<typeof TaskClaimRequestSchema>;

export const TaskRenewSchema = z
  .object({
    claimToken: z.string().min(1).optional(),
    claimEpoch: z.number().int().nonnegative().optional(),
    leaseSec: z.number().int().min(1).max(86400).optional(),
    lease: z.union([z.number().finite().positive(), z.string().min(1)]).optional(),
  })
  .strict();

export type TaskRenewInput = z.input<typeof TaskRenewSchema>;

export const TaskReleaseSchema = z
  .object({
    claimToken: z.string().min(1).optional(),
    claimEpoch: z.number().int().nonnegative().optional(),
    comment: z.string().optional(),
  })
  .strict();

export type TaskReleaseInput = z.input<typeof TaskReleaseSchema>;

export const TaskCompleteSchema = z
  .object({
    claimToken: z.string().min(1).optional(),
    claimEpoch: z.number().int().nonnegative().optional(),
    message: z.string().optional(),
    comment: z.string().optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    blocks: z.array(schemaBlockSchema).optional(),
    prUrl: z.string().url().optional(),
    resultSchema: z
      .string()
      .refine((v) => SCHEMA_REF_REGEX.test(v.trim()), {
        message: "Invalid resultSchema ref",
      })
      .optional(),
  })
  .strict();

export type TaskCompleteInput = z.input<typeof TaskCompleteSchema>;

export const TaskFailSchema = z
  .object({
    claimToken: z.string().min(1).optional(),
    claimEpoch: z.number().int().nonnegative().optional(),
    reason: z.string().min(1),
    requeue: z.boolean().optional(),
  })
  .strict();

export type TaskFailInput = z.input<typeof TaskFailSchema>;

export const OneLineAskSchema = z
  .object({
    question: z.string().min(1),
    choices: z.array(z.string().min(1)).optional(),
    humanOnly: z.boolean().optional(),
    agent: z.string().min(1).optional(),
    continuationPolicy: z
      .enum(["none", "wake_assignee", "requeue_on_resolve"])
      .optional(),
    idempotencyKey: z.string().min(1).max(255).optional(),
    claimToken: z.string().min(1).optional(),
    claimEpoch: z.number().int().nonnegative().optional(),
  })
  .strict();

export type OneLineAskInput = z.input<typeof OneLineAskSchema>;

export const OneLineConfirmSchema = z
  .object({
    prompt: z.string().min(1),
    humanOnly: z.boolean().optional(),
    wakeOnAccept: z.boolean().optional(),
    continuationPolicy: z
      .enum(["none", "wake_assignee", "wake_assignee_on_accept", "requeue_on_resolve"])
      .optional(),
    idempotencyKey: z.string().min(1).max(255).optional(),
    claimToken: z.string().min(1).optional(),
    claimEpoch: z.number().int().nonnegative().optional(),
  })
  .strict();

export type OneLineConfirmInput = z.input<typeof OneLineConfirmSchema>;

export const SchedulePostSchema = z
  .object({
    target: z.string().min(1),
    message: z.string().min(1),
    in: z.union([z.number().finite().nonnegative(), z.string().min(1)]).optional(),
    at: z.string().min(1).optional(),
    every: z.union([z.number().finite().positive(), z.string().min(1)]).optional(),
    until: z.string().min(1).optional(),
    post: z.boolean().optional(),
    labels: z.record(z.string(), z.string()).optional(),
    blocks: z.array(schemaBlockSchema).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.in === undefined && val.at === undefined && val.every === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "Schedule requires at least one of 'in', 'at', or 'every'",
      });
    }
  });

export type SchedulePostInput = z.input<typeof SchedulePostSchema>;

export interface HeadlessIssueView {
  id: string;
  companyId: string;
  identifier: string;
  title: string;
  description: string | null;
  status: IssueStatus;
  scope: IssueScope;
  priority: IssuePriority;
  channelId: string | null;
  channel: string | null;
  projectId: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  actorProfile: string | null;
  kvLabels: Record<string, string>;
  tagLabels: string[];
  blocks: SchemaBlock[];
  resultSchemaRef: string | null;
  blockedByIssueIds: string[];
  isPassivePost: boolean;
  claimEpoch: number;
  claimHolderProfile: string | null;
  claimHolderAgentId: string | null;
  claimHolderUserId: string | null;
  claimLeaseExpiresAt: string | null;
  claimAttemptCount: number;
  cursor: string;
  createdAt: string;
  updatedAt: string;
}

export interface CommentView {
  id: string;
  issueId: string;
  identifier: string;
  body: string;
  authorType: "user" | "agent" | "system";
  authorUserId: string | null;
  authorAgentId: string | null;
  actorProfile: string | null;
  kvLabels: Record<string, string>;
  blocks: SchemaBlock[];
  internal: boolean;
  cursor: string;
  createdAt: string;
}

export interface ChannelPage {
  kind: "channel";
  channel: string;
  items: Array<
    HeadlessIssueView & {
      replyCount: number;
      latestReply: CommentView | null;
    }
  >;
  cursor: string;
}

export interface ThreadDetailView {
  kind: "thread";
  issue: HeadlessIssueView;
  comments: CommentView[];
  interactions: InteractionView[];
  cursor: string;
}

export interface TaskClaimView {
  issue: HeadlessIssueView;
  claimToken: string;
  claimEpoch: number;
  leaseExpiresAt: string;
  cursor: string;
}

export interface InteractionView {
  id: string;
  issueId: string;
  identifier: string;
  kind: "ask_user_questions" | "request_confirmation";
  status: "pending" | "accepted" | "rejected" | "answered" | "cancelled";
  prompt: string;
  choices?: string[];
  resolverPolicy: "anyone" | "human_only" | "not_creator";
  continuationPolicy: string;
  answer?: string | null;
  note?: string | null;
  cursor: string;
  createdAt: string;
  resolvedAt: string | null;
}

export interface ScheduleView {
  id: string;
  companyId: string;
  target: string;
  message: string;
  nextRunAt: string;
  intervalMs: number | null;
  untilAt: string | null;
  post: boolean;
  status: "scheduled" | "cancelled" | "completed";
  createdAt: string;
}

export interface BatchCreatedTaskItem {
  key: string | null;
  id: string;
  identifier: string;
  cursor: string;
  issue: HeadlessIssueView;
}

export interface BatchCreateIssuesResult {
  tasks: BatchCreatedTaskItem[];
  cursor: string;
  idempotentReplay: boolean;
}
