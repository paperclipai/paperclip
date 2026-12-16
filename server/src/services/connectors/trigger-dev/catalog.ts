import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const TRIGGER_DEV_API_URL = "https://api.trigger.dev/api/v1";
export const TRIGGER_DEV_METHOD = "rest-api-key";

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const safeId = (label: string) =>
  z.string().trim().min(1).max(128).refine(
    (value) => SAFE_ID_RE.test(value) && !value.includes(".."),
    `${label} must contain only alphanumeric characters, dots, underscores, colons, or hyphens without '..'.`,
  );

const nonEmptyShort = z.string().trim().min(1).max(128);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `trigger_dev_${name}`, title, description, risk, schema };
}

export const triggerDevOperations = [
  operation(
    "list_runs",
    "List task runs",
    "List Trigger.dev task runs in the connected environment with optional pagination, status, task identifier, tag, and time period filters.",
    "read",
    z.object({
      pageSize: z.number().int().min(1).max(100).optional().describe("Maximum runs to return per page (1-100, default 20)."),
      after: safeId("Cursor").optional().describe("Pagination cursor returned by a previous list_runs call."),
      status: z.array(nonEmptyShort).min(1).max(20).optional().describe("Filter by run status values (e.g. ['COMPLETED', 'FAILED', 'EXECUTING'])."),
      taskIdentifier: z.array(safeId("Task identifier")).min(1).max(20).optional().describe("Filter by one or more task identifiers."),
      tag: z.array(nonEmptyShort).min(1).max(20).optional().describe("Filter by one or more run tags."),
      period: z.string().trim().regex(/^[0-9]+[smhdw]$/, "Period must look like '1h', '7d', or '30d'.").optional().describe("Relative time window (e.g. '1h', '7d', '30d')."),
    }).strict(),
  ),
  operation(
    "get_run",
    "Get task run",
    "Retrieve full status, metadata, payload, output, and error details for a single Trigger.dev run by runId.",
    "read",
    z.object({
      runId: safeId("Run ID").describe("Trigger.dev run ID (e.g. 'run_...')."),
    }).strict(),
  ),
  operation(
    "cancel_run",
    "Cancel task run",
    "Cancel an active or queued Trigger.dev run by runId.",
    "write",
    z.object({
      runId: safeId("Run ID").describe("Trigger.dev run ID to cancel."),
    }).strict(),
  ),
  operation(
    "replay_run",
    "Replay task run",
    "Replay a previous Trigger.dev run with the same payload and options, creating a new run.",
    "write",
    z.object({
      runId: safeId("Run ID").describe("Trigger.dev run ID to replay."),
    }).strict(),
  ),
  operation(
    "trigger_task",
    "Trigger task",
    "Trigger a Trigger.dev task by taskIdentifier with a JSON payload and optional idempotencyKey, delay, ttl, tags, queue, or maxAttempts.",
    "write",
    z.object({
      taskIdentifier: safeId("Task identifier").describe("The task identifier (slug) to trigger."),
      payload: z.record(z.string(), z.unknown()).optional().describe("JSON object payload passed to the task."),
      idempotencyKey: nonEmptyShort.optional().describe("Optional idempotency key to deduplicate retries."),
      delay: nonEmptyShort.optional().describe("Optional delay duration (e.g. '5m', '1h') or ISO timestamp."),
      ttl: nonEmptyShort.optional().describe("Optional time-to-live (e.g. '10m', '1h')."),
      tags: z.array(nonEmptyShort).min(1).max(10).optional().describe("Optional tags to attach to the triggered run."),
      queueName: safeId("Queue name").optional().describe("Optional queue name override."),
      maxAttempts: z.number().int().min(1).max(20).optional().describe("Optional maximum retry attempts."),
      metadata: z.record(z.string(), z.unknown()).optional().describe("Optional JSON metadata attached to the run."),
    }).strict(),
  ),
  operation(
    "list_schedules",
    "List schedules",
    "List Trigger.dev cron schedules in the connected environment.",
    "read",
    z.object({
      page: z.number().int().min(1).max(1000).optional().describe("Page number (default 1)."),
      perPage: z.number().int().min(1).max(100).optional().describe("Schedules per page (1-100, default 20)."),
    }).strict(),
  ),
  operation(
    "get_schedule",
    "Get schedule",
    "Retrieve details for a single Trigger.dev schedule by scheduleId.",
    "read",
    z.object({
      scheduleId: safeId("Schedule ID").describe("Trigger.dev schedule ID (e.g. 'sched_...')."),
    }).strict(),
  ),
  operation(
    "list_queues",
    "List queues",
    "List Trigger.dev task queues and their concurrency limits in the connected environment.",
    "read",
    z.object({
      page: z.number().int().min(1).max(1000).optional().describe("Page number (default 1)."),
      perPage: z.number().int().min(1).max(100).optional().describe("Queues per page (1-100, default 20)."),
    }).strict(),
  ),
  operation(
    "get_queue",
    "Get queue",
    "Retrieve concurrency and status details for a single Trigger.dev queue by queueId.",
    "read",
    z.object({
      queueId: safeId("Queue ID").describe("Trigger.dev queue ID (e.g. 'queue_...')."),
    }).strict(),
  ),
];

export const TRIGGER_DEV_TOOLS = triggerDevOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    destructiveHint: risk === "destructive",
    openWorldHint: true,
  },
}));

export function triggerDevRisk(name: string): "read" | "write" | "destructive" {
  return triggerDevOperations.find((operation) => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(TRIGGER_DEV_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, triggerDevRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: triggerDevRisk(tool.name),
}]));

export function isCurrentTriggerDevCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current
    && current.versionHash === entry.versionHash
    && current.schemaHash === entry.schemaHash
    && current.riskLevel === entry.riskLevel,
  );
}

export function isTriggerDevConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  const url = connection.config?.url;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "trigger-dev"
    && methodKey === TRIGGER_DEV_METHOD
    && (url === TRIGGER_DEV_API_URL || url === `${TRIGGER_DEV_API_URL}/`);
}
