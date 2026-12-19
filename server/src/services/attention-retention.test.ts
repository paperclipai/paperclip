import { describe, expect, it } from "vitest";
import type { SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { listAttentionRetentionCandidates } from "./attention-retention.js";

function renderSqlChunks(value: unknown, out: string[]): void {
  if (!value || typeof value !== "object") {
    out.push("?");
    return;
  }
  const chunks = (value as { queryChunks?: unknown[] }).queryChunks;
  if (!Array.isArray(chunks)) {
    out.push("?");
    return;
  }
  for (const chunk of chunks) {
    if (chunk && typeof chunk === "object") {
      if ("value" in chunk && Array.isArray((chunk as { value?: unknown[] }).value)) {
        out.push(((chunk as { value: unknown[] }).value).join(""));
      } else if ("queryChunks" in chunk) {
        renderSqlChunks(chunk, out);
      } else {
        out.push("?");
      }
    } else {
      out.push("?");
    }
  }
}

function sqlToText(query: SQL): string {
  const parts: string[] = [];
  renderSqlChunks(query, parts);
  return parts.join("");
}

describe("attention retention failed_run candidate query", () => {
  it("defers context_snapshot extraction outside the ordered limit subquery", async () => {
    let capturedSql = "";
    const fakeDb = {
      execute: async (query: SQL) => {
        capturedSql = sqlToText(query);
        return [];
      },
    } as unknown as Db;

    await listAttentionRetentionCandidates(fakeDb, { sourceKind: "failed_run" });

    expect(capturedSql).toContain("from (select r.id, r.company_id, coalesce(r.finished_at, r.updated_at, r.created_at) as activity_at");
    expect(capturedSql).toContain("inner join heartbeat_runs r_ctx on r_ctx.id = page.id");
    expect(capturedSql).toContain("coalesce(r_ctx.context_snapshot->>'issueId', r_ctx.context_snapshot->>'taskId') as issue_id");
    const innerMatch = /from \((select r\.id,[\s\S]+?order by r\.id::text limit \?)\) page/.exec(capturedSql);
    expect(innerMatch).not.toBeNull();
    expect(innerMatch![1]).not.toContain("context_snapshot");
  });

  it("pushes index-friendly issueId/taskId predicates instead of coalesce in issue scope", async () => {
    let capturedSql = "";
    const fakeDb = {
      execute: async (query: SQL) => {
        capturedSql = sqlToText(query);
        return [];
      },
    } as unknown as Db;

    await listAttentionRetentionCandidates(fakeDb, {
      sourceKind: "failed_run",
      companyId: "00000000-0000-4000-8000-000000000001",
      issueIds: ["issue-1", "issue-2"],
    });

    expect(capturedSql).toContain(
      "((r.context_snapshot->>'issueId') in (?, ?) or ((r.context_snapshot->>'issueId') is null and (r.context_snapshot->>'taskId') in (?, ?)))",
    );
    expect(capturedSql).not.toContain("coalesce(r.context_snapshot->>'issueId', r.context_snapshot->>'taskId') in");
  });
});
