import { z } from "zod";
import { ISSUE_PRIORITIES } from "../constants.js";
import { writableKvLabelsRecordSchema } from "./labels.js";
import {
  CHANNEL_PATH_REGEX,
  normalizeChannelPath,
  splitMessageIntoTitleAndDescription,
  type NormalizedChannelPath,
} from "./pure.js";
import { SCHEMA_REF_REGEX, schemaBlockSchema } from "./schemas.js";

export {
  CHANNEL_PATH_REGEX,
  normalizeChannelPath,
  splitMessageIntoTitleAndDescription,
  type NormalizedChannelPath,
};

export const CHANNEL_VISIBILITIES = ["open", "private"] as const;
export type ChannelVisibility = (typeof CHANNEL_VISIBILITIES)[number];

export const CHANNEL_ACCESS_SUBJECT_TYPES = ["user", "agent", "team"] as const;
export type ChannelAccessSubjectType = (typeof CHANNEL_ACCESS_SUBJECT_TYPES)[number];

export const CHANNEL_ORDERINGS = ["priority_fifo", "strict_fifo"] as const;
export type ChannelOrdering = (typeof CHANNEL_ORDERINGS)[number];

export const channelManagedPoolSchema = z
  .object({
    agentId: z.string().uuid(),
    maxConcurrency: z.number().int().min(1).max(100),
  })
  .strict();

export const channelQueueConfigSchema = z
  .object({
    defaultLeaseSec: z.number().int().min(30).max(3600).optional(),
    maxLeaseSec: z.number().int().min(30).max(86400).optional(),
    maxClaimAttempts: z.number().int().min(1).max(100).optional(),
    ordering: z.enum(CHANNEL_ORDERINGS).optional(),
    allowedRoles: z.array(z.string().min(1)).optional(),
    allowedAgentIds: z.array(z.string().uuid()).optional(),
    managedPool: channelManagedPoolSchema.optional(),
  })
  .strict();

export type ChannelQueueConfig = z.infer<typeof channelQueueConfigSchema>;

export const exactChannelPathSchema = z
  .string()
  .transform((value, ctx) => {
    try {
      return normalizeChannelPath(value, { allowSubtreePrefix: false }).path;
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        message: err instanceof Error ? err.message : "Invalid channel path",
      });
      return z.NEVER;
    }
  });

export interface ChannelView {
  id: string;
  companyId: string;
  path: string;
  description: string | null;
  visibility: ChannelVisibility;
  ownerTeamId?: string | null;
  defaultProjectId: string | null;
  queueConfig: ChannelQueueConfig;
  threadCount: number;
  openTaskCount: number;
  readyTaskCount: number;
  lastActivityAt: string;
  createdAt: string;
  updatedAt: string;
}

export const createChannelInputSchema = z
  .object({
    path: exactChannelPathSchema,
    description: z.string().max(1000).nullable().optional(),
    visibility: z.enum(CHANNEL_VISIBILITIES).optional(),
    ownerTeamId: z.string().guid().nullable().optional(),
    defaultProjectId: z.string().min(1).nullable().optional(),
    queueConfig: channelQueueConfigSchema.optional(),
  })
  .strict();

export type CreateChannelInput = z.input<typeof createChannelInputSchema>;

export const channelPostInputSchema = z
  .object({
    channel: exactChannelPathSchema,
    title: z.string().max(240).optional(),
    text: z.string().optional(),
    description: z.string().nullable().optional(),
    projectId: z.string().min(1).nullable().optional(),
    board: z.boolean().optional(),
    priority: z.enum(ISSUE_PRIORITIES).optional(),
    labels: writableKvLabelsRecordSchema.optional(),
    tagLabels: z.array(z.string().min(1).max(64)).optional(),
    blocks: z.array(schemaBlockSchema).optional(),
    schema: z
      .object({
        ref: z.string().refine((v) => SCHEMA_REF_REGEX.test(v.trim()), {
          message: "Invalid schema ref",
        }),
        data: z.record(z.string(), z.unknown()),
      })
      .strict()
      .optional(),
    idempotencyKey: z.string().min(1).max(255).optional(),
    sourceTrust: z.string().min(1).max(64).optional(),
  })
  .strict();

export type ChannelPostInput = z.input<typeof channelPostInputSchema>;

export const updateChannelInputSchema = z
  .object({
    channel: exactChannelPathSchema.optional(),
    description: z.string().max(1000).nullable().optional(),
    ownerTeamId: z.string().guid().nullable().optional(),
    defaultProjectId: z.string().min(1).nullable().optional(),
    archived: z.boolean().optional(),
    queueConfig: channelQueueConfigSchema.nullable().optional(),
    managedPool: z
      .union([
        z
          .object({
            agent: z.string().min(1),
            maxConcurrency: z.number().int().min(1).max(100).default(1),
          })
          .strict(),
        z.null(),
      ])
      .optional(),
  })
  .strict();

export type UpdateChannelInput = z.input<typeof updateChannelInputSchema>;

export const channelMemberInputSchema = z
  .object({
    channel: exactChannelPathSchema,
    agent: z.string().min(1).optional(),
    userId: z.string().min(1).optional(),
    subjectType: z.enum(CHANNEL_ACCESS_SUBJECT_TYPES).optional(),
    subjectId: z.string().min(1).optional(),
  })
  .strict();

export type ChannelMemberInput = z.input<typeof channelMemberInputSchema>;

export interface ChannelMemberView {
  id: string;
  channelId: string;
  subjectType: ChannelAccessSubjectType;
  subjectId: string;
  displayName: string | null;
  createdAt: string;
}
