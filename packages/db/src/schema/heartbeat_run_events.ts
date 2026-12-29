import { foldableProviderActivities } from "@paperclipai/shared/provider-activity-presentations";
import { sql } from "drizzle-orm";
import {
  pgTable,
  uuid,
  text,
  timestamp,
  integer,
  index,
  bigserial,
  bigint,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { agents } from "./agents.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { runEventPayload } from "../run-event-payload.js";

// Use the same literal predicate in the compact query so prepared reads can use the partial index.
export const workPreviewEventTypesSql = sql.join([
  "item.started", "item.completed", "verification.recorded",
  "tool.execution.started", "tool.execution.progressed", "tool.execution.completed",
  ...foldableProviderActivities.map(([type]) => type),
].map(type => sql.raw(`'${type}'`)), sql`, `);

export const heartbeatRunEvents = pgTable(
  "heartbeat_run_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    runId: uuid("run_id").notNull().references(() => heartbeatRuns.id),
    agentId: uuid("agent_id").notNull().references(() => agents.id),
    seq: bigint("seq", { mode: "number" }).notNull(),
    eventType: text("event_type").notNull(),
    stream: text("stream"),
    level: text("level"),
    color: text("color"),
    message: text("message"),
    payload: runEventPayload("payload"),
    sourceInstanceId: text("source_instance_id"),
    sourceEventId: text("source_event_id"),
    sourceSeq: bigint("source_seq", { mode: "number" }),
    sourcePayloadSha256: text("source_payload_sha256"),
    protocolSchemaVersion: integer("protocol_schema_version"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    runSeqUq: uniqueIndex("heartbeat_run_events_run_seq_uq").on(table.runId, table.seq),
    runSourceEventUq: uniqueIndex("heartbeat_run_events_run_source_event_uq")
      .on(table.runId, table.sourceEventId)
      .where(sql`${table.sourceEventId} is not null`),
    runSourceSeqUq: uniqueIndex("heartbeat_run_events_run_source_seq_uq")
      .on(table.runId, table.sourceInstanceId, table.sourceSeq)
      .where(sql`${table.sourceInstanceId} is not null and ${table.sourceSeq} is not null`),
    companyRunIdx: index("heartbeat_run_events_company_run_idx").on(table.companyId, table.runId),
    companyCreatedIdx: index("heartbeat_run_events_company_created_idx").on(table.companyId, table.createdAt),
    // Compact thread previews skip high-volume text deltas and log chunks.
    workPreviewRunIdx: index("heartbeat_run_events_work_preview_run_idx")
      .on(table.runId, table.eventType)
      .where(sql`${table.eventType} in (${workPreviewEventTypesSql})`)
      .concurrently(),
    // Context-window readings: the few usage items per run, newest first.
    usageItemRunIdx: index("heartbeat_run_events_usage_item_run_idx")
      .on(table.runId, table.createdAt)
      .where(sql`${table.eventType} = 'item.completed' and (${table.payload} -> 'prpEvent' -> 'payload' ->> 'kind') = 'usage'`),
    // Compactions counted per agent session across runs.
    compactionSessionIdx: index("heartbeat_run_events_compaction_session_idx")
      .on(table.companyId, sql`(${table.payload} -> 'prpEvent' ->> 'normalizedSessionId')`)
      .where(sql`${table.eventType} = 'context.compacted'`),
    // Retry-exhaustion receipts for the attention feed: a few rows per company.
    // The predicate must stay textually equal to the query in
    // server/src/services/attention-exhausted-runs.ts so the planner can use it.
    retryExhaustedIdx: index("heartbeat_run_events_retry_exhausted_idx")
      .on(table.companyId, table.runId, table.id.desc())
      .where(sql`${table.eventType} = 'lifecycle' and ${table.message} like 'Bounded retry exhausted%'`)
      .concurrently(),
    // Tool timing report: tool.execute spans per company and time. The predicate
    // must stay textually equal to server/src/services/tool-timing-report.ts.
    toolExecuteSpanIdx: index("heartbeat_run_events_tool_execute_span_idx")
      .on(table.companyId, table.createdAt)
      .where(sql`${table.eventType} = 'run.performance.span' and (${table.payload} ->> 'span') = 'tool.execute'`)
      .concurrently(),
    runtimeActivityRunIdx: index("heartbeat_run_events_company_run_runtime_activity_idx")
      .on(table.companyId, table.runId, table.seq)
      .where(sql`${table.eventType} = 'runtime.activity.recorded'`)
      .concurrently(),
  }),
);
