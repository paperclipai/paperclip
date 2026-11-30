import { z } from "zod";
import { ISSUE_PRIORITIES } from "../constants.js";
import { writableKvLabelsRecordSchema } from "./labels.js";
import { SCHEMA_REF_REGEX, schemaBlockSchema } from "./schemas.js";

export const CHANNEL_PATH_REGEX = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/;

export const CHANNEL_VISIBILITIES = ["open", "private"] as const;
export type ChannelVisibility = (typeof CHANNEL_VISIBILITIES)[number];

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

export interface NormalizedChannelPath {
  path: string;
  isSubtreePrefix: boolean;
}

export function normalizeChannelPath(
  input: string,
  opts?: { allowSubtreePrefix?: boolean },
): NormalizedChannelPath {
  const allowSubtreePrefix = opts?.allowSubtreePrefix ?? true;
  let trimmed = input.trim();
  if (trimmed.startsWith("#")) {
    trimmed = trimmed.slice(1).trim();
  }
  trimmed = trimmed.toLowerCase();

  const isSubtreePrefix = trimmed.endsWith("/");
  if (isSubtreePrefix && !allowSubtreePrefix) {
    throw new Error(
      `Invalid channel path "${input}": trailing '/' is only allowed for subtree queries`,
    );
  }

  const candidate = isSubtreePrefix ? trimmed.slice(0, -1) : trimmed;
  if (!CHANNEL_PATH_REGEX.test(candidate)) {
    throw new Error(
      `Invalid channel path "${input}": segments must be lowercase alphanumeric with '-' or '_' separated by '/'`,
    );
  }

  return { path: candidate, isSubtreePrefix };
}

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
    visibility: z.enum(CHANNEL_VISIBILITIES).optional().default("open"),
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

const TITLE_MAX_LEN = 120;

function truncateTitle(raw: string, maxLen = TITLE_MAX_LEN): string {
  if (raw.length <= maxLen) return raw;
  const slice = raw.slice(0, maxLen - 1);
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace > Math.floor(maxLen * 0.6)) {
    return `${slice.slice(0, lastSpace).trimEnd()}…`;
  }
  return `${slice.trimEnd()}…`;
}

export function splitMessageIntoTitleAndDescription(
  text: string,
  fallbackLabel?: string,
): { title: string; description: string | null } {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    const fallback = fallbackLabel?.trim() || "Untitled post";
    return {
      title: truncateTitle(fallback, TITLE_MAX_LEN),
      description: null,
    };
  }

  const nonEmptyLines = normalized
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const firstRaw = nonEmptyLines[0] ?? normalized;
  const withoutHeading = firstRaw.replace(/^#{1,6}\s+/, "").trim();
  const baseLine = withoutHeading.length > 0 ? withoutHeading : firstRaw;
  const title = truncateTitle(baseLine, TITLE_MAX_LEN);

  if (nonEmptyLines.length === 1 && baseLine.length <= TITLE_MAX_LEN) {
    return { title, description: null };
  }

  return { title, description: normalized };
}
