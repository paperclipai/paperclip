import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { indexedFrontmatter, searchWords } from "../src/wiki/retrieval.js";

const scope = { companyId: "11111111-1111-4111-8111-111111111111", wikiId: "default" };
const page = { path: "wiki/deploy-rollbacks.md", title: "Deploy rollbacks" };

async function setup() {
  const harness = createTestHarness({ manifest });
  await plugin.definition.setup(harness.ctx);
  return harness;
}

describe("wiki page discovery", () => {
  it("indexes only the status and clears it on a rewrite", async () => {
    const { ctx, executeTool } = await setup();
    ctx.localFolders.writeTextAtomic = async () => ctx.localFolders.status(scope.companyId, "wiki-root");
    const writes: unknown[] = [];
    const execute = ctx.db.execute.bind(ctx.db);
    ctx.db.execute = async (sql, params) => {
      if (sql.includes(".wiki_pages") && sql.includes("ON CONFLICT")) {
        writes.push(params?.at(-1));
      }
      return execute(sql, params);
    };
    await executeTool("wiki_write_page", { ...scope, path: page.path, contents: "---\nstatus: superseded\nother: private\n---\n# Deploy" });
    await executeTool("wiki_write_page", { ...scope, path: page.path, contents: "# Deploy" });
    expect(writes).toEqual(['{"status":"superseded"}', "{}"]);
  });

  it("accepts quoted status values and ignores nested, duplicate or incomplete metadata", () => {
    expect(indexedFrontmatter("---\r\nstatus: 'draft'\r\n...\r\n# Deploy")).toEqual({ status: "draft" });
    expect(indexedFrontmatter('---\nstatus: "in_review"\n---\n# Deploy')).toEqual({ status: "in_review" });
    for (const contents of [
      "---\nmeta:\n  status: draft\n---\nstatus: archived",
      "---\nstatus: draft\n# No closing delimiter",
      "---\nstatus: [draft]\n---\n# Deploy",
      "---\nstatus: draft\nstatus: final\n---",
      `---\nstatus: ${"a".repeat(33)}\n---`,
    ]) {
      expect(indexedFrontmatter(contents)).toEqual({});
    }
  });

  it("bounds the fallback and skips searches that would repeat the same lookup", () => {
    expect(searchWords("how do I")).toEqual([]);
    expect(searchWords("Deploy")).toEqual([]);
    expect(searchWords(`%_${"x".repeat(41)} Как откатить? A12 one two three four five six`)).toEqual([
      "как", "откатить", "a12", "one", "two", "three", "four", "five",
    ]);
  });

  it("shows page status in both tools and keeps phrase hits ahead of any fallback", async () => {
    const { ctx, executeTool } = await setup();
    const calls: unknown[] = [];
    ctx.db.query = async <T,>(sql: string, params?: unknown[]) => {
      if (!sql.includes(".wiki_pages")) return [];
      calls.push(params);
      return [{ ...page, kind: "page", status: "superseded" }, { path: "wiki/a.md", kind: "page", status: ["draft"] }] as T[];
    };
    const list = await executeTool<{ content: string; data: { pages: unknown[] } }>("wiki_list_pages", scope);
    expect(list.content).toBe("wiki/deploy-rollbacks.md - Deploy rollbacks [superseded]\nwiki/a.md");
    expect(list.data.pages[0]).toMatchObject({ status: "superseded" });
    expect(list.data.pages[1]).not.toHaveProperty("status");
    const result = await executeTool<{ content: string }>("wiki_search", { ...scope, query: "deploy rollbacks" });
    expect(result.content).toBe("page: wiki/deploy-rollbacks.md - Deploy rollbacks [superseded]\npage: wiki/a.md");
    expect(calls).toHaveLength(2);
  });

  it("retries a miss with distinct words in the same space and keeps the requested limit", async () => {
    const { ctx, executeTool } = await setup();
    const calls: unknown[][] = [];
    ctx.db.query = async <T,>(sql: string, params: unknown[] = []) => {
      if (!sql.includes(".wiki_pages")) return [];
      calls.push(params);
      return calls.length === 2 ? [{ ...page, kind: "page", status: "draft" }] as T[] : [];
    };
    const query = "how do DEPLOY rollbacks work? deploy";
    const result = await executeTool<{ content: string; data: { results: unknown[] } }>("wiki_search", { ...scope, query, limit: 3 });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual([scope.companyId, scope.wikiId, "deploy rollbacks work", 3, calls[0]![4]]);
    expect(result.content).toContain("deploy, rollbacks, work");
    expect(result.content).toContain("page: wiki/deploy-rollbacks.md - Deploy rollbacks [draft]");
    expect(result.data.results[0]).toMatchObject({ status: "draft" });
  });
});
