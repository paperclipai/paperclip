import { z } from "zod";
import { ISSUE_PRIORITIES, type IssuePriority, type IssueStatus } from "../constants.js";
import type { IssueScope } from "./identity.js";
import { writableKvLabelsRecordSchema } from "./labels.js";
import {
  CLAIMABLE_TASK_STATUSES,
  parseDurationMs,
  TASK_CLAIM_ASSIGNEE_MODES,
  type ClaimableTaskStatus,
  type TaskClaimAssigneeMode,
} from "./pure.js";
import { SCHEMA_REF_REGEX, schemaBlockSchema, type SchemaBlock } from "./schemas.js";

export {
  CLAIMABLE_TASK_STATUSES,
  parseDurationMs,
  TASK_CLAIM_ASSIGNEE_MODES,
  type ClaimableTaskStatus,
  type TaskClaimAssigneeMode,
};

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
    status: z.union([z.enum(CLAIMABLE_TASK_STATUSES), z.array(z.enum(CLAIMABLE_TASK_STATUSES))]).optional(),
    statuses: z.array(z.enum(CLAIMABLE_TASK_STATUSES)).optional(),
    assignee: z.enum(TASK_CLAIM_ASSIGNEE_MODES).optional(),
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
    status: z.enum(CLAIMABLE_TASK_STATUSES).optional(),
    channel: z.string().min(1).optional(),
    labels: writableKvLabelsRecordSchema.optional(),
    unsetLabels: z.array(z.string().min(1)).optional(),
  })
  .strict();

export type TaskReleaseInput = z.input<typeof TaskReleaseSchema>;

export const TaskAssignSchema = z
  .object({
    assignee: z.string().min(1).nullable().optional(),
    assigneeAgentId: z.string().uuid().nullable().optional(),
    unassign: z.boolean().optional(),
    keepStatus: z.boolean().optional(),
    force: z.boolean().optional(),
    comment: z.string().optional(),
  })
  .strict();

export type TaskAssignInput = z.input<typeof TaskAssignSchema>;

export const TaskHandoffSchema = z
  .object({
    claimToken: z.string().min(1).optional(),
    claimEpoch: z.number().int().nonnegative().optional(),
    channel: z.string().min(1).optional(),
    status: z.enum(CLAIMABLE_TASK_STATUSES).optional(),
    labels: writableKvLabelsRecordSchema.optional(),
    unsetLabels: z.array(z.string().min(1)).optional(),
    ifLabels: z.record(z.string().min(1), z.string().nullable()).optional(),
    assignee: z.string().min(1).nullable().optional(),
    unassign: z.boolean().optional(),
    priority: z.enum(ISSUE_PRIORITIES).optional(),
    resultSchema: z
      .string()
      .refine((v) => SCHEMA_REF_REGEX.test(v.trim()), {
        message: "Invalid resultSchema ref",
      })
      .nullable()
      .optional(),
    comment: z.string().optional(),
  })
  .strict();

export type TaskHandoffInput = z.input<typeof TaskHandoffSchema>;

export const TaskCancelSchema = z
  .object({
    claimToken: z.string().min(1).optional(),
    claimEpoch: z.number().int().nonnegative().optional(),
    reason: z.string().optional(),
    force: z.boolean().optional(),
  })
  .strict();

export type TaskCancelInput = z.input<typeof TaskCancelSchema>;

export const TaskReopenSchema = z
  .object({
    status: z.enum(["todo", "backlog"]).optional(),
    comment: z.string().optional(),
  })
  .strict();

export type TaskReopenInput = z.input<typeof TaskReopenSchema>;

export const TaskDependenciesMutationSchema = z
  .object({
    add: z.array(z.string().min(1)).max(50).optional(),
    remove: z.array(z.string().min(1)).max(50).optional(),
    releaseLease: z.boolean().optional(),
    claimToken: z.string().min(1).optional(),
    claimEpoch: z.number().int().nonnegative().optional(),
    comment: z.string().optional(),
  })
  .strict();

export type TaskDependenciesMutationInput = z.input<typeof TaskDependenciesMutationSchema>;

export interface TaskDependencyItemView {
  id: string;
  identifier: string;
  title: string;
  status: IssueStatus;
}

export interface TaskDependenciesView {
  issueId: string;
  identifier: string;
  status: IssueStatus;
  blockedBy: TaskDependencyItemView[];
  blocks: TaskDependencyItemView[];
  cursor: string;
}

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

export const ResolveInteractionInputSchema = z
  .object({
    note: z.string().optional(),
    reason: z.string().optional(),
    answer: z.string().optional(),
    interactionId: z.string().uuid().optional(),
  })
  .strict();

export type ResolveInteractionInput = z.input<typeof ResolveInteractionInputSchema>;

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
  cursor?: string;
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
