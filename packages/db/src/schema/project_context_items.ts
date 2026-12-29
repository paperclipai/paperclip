import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { assets } from "./assets.js";
import { companies } from "./companies.js";
import { issues } from "./issues.js";
import { projects } from "./projects.js";

export const projectContextItems = pgTable(
  "project_context_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    assetId: uuid("asset_id").references(() => assets.id, { onDelete: "cascade" }),
    relativePath: text("relative_path"),
    issueId: uuid("issue_id").references(() => issues.id, { onDelete: "cascade" }),
    artifactSource: text("artifact_source"),
    artifactSourceId: uuid("artifact_source_id"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdByUserId: text("created_by_user_id"),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    kindCheck: check(
      "project_context_items_kind_check",
      sql`${table.kind} in ('file', 'artifact', 'chat')`,
    ),
    artifactSourceCheck: check(
      "project_context_items_artifact_source_check",
      sql`${table.artifactSource} is null or ${table.artifactSource} in ('document', 'attachment', 'work_product')`,
    ),
    companyProjectIdx: index("project_context_items_company_project_idx").on(
      table.companyId,
      table.projectId,
      table.createdAt,
    ),
    assetIdx: index("project_context_items_asset_idx").on(table.assetId),
    issueIdx: index("project_context_items_issue_idx").on(table.issueId),
    assetUq: uniqueIndex("project_context_items_asset_uq")
      .on(table.assetId)
      .where(sql`${table.assetId} is not null`),
    projectChatUq: uniqueIndex("project_context_items_project_chat_uq")
      .on(table.projectId, table.issueId)
      .where(sql`${table.kind} = 'chat' and ${table.issueId} is not null`),
    projectArtifactUq: uniqueIndex("project_context_items_project_artifact_uq")
      .on(table.projectId, table.artifactSource, table.artifactSourceId)
      .where(
        sql`${table.kind} = 'artifact' and ${table.artifactSource} is not null and ${table.artifactSourceId} is not null`,
      ),
  }),
);
