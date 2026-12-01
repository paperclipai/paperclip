import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, expect, it, vi } from "vitest";
import {
  issueComments,
  issueLabels,
  issues,
  labels,
  linearCommentSyncs,
  linearIssueSyncs,
  linearProjectLinks,
  projects,
} from "@paperclipai/db";
import { fakeLinear, linearIssue, state } from "./helpers/linear-bridge-fakes.js";

const root = mkdtempSync(path.join(os.tmpdir(), "linear-bridge-routes-"));
vi.mock("../home-paths.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../home-paths.js")>(),
  resolvePaperclipInstanceRoot: () => root,
}));

const { describeEmbeddedPostgres, useEmbeddedPostgres, seedCompanyWithBoardAccess, routeApp } = await import("./helpers/route-test-harness.js");
const { linearBridgeRoutes } = await import("../routes/linear-bridge.js");
const { issueService } = await import("../services/issues.js");

afterAll(() => rmSync(root, { recursive: true, force: true }));

// The whole bridge against a real database, with Linear replaced by invented data.
describeEmbeddedPostgres("linear bridge routes", () => {
  const ctx = useEmbeddedPostgres("linear-bridge-routes-");

  const LINEAR_PROJECT = {
    id: "lin-project-falcon",
    name: "Falcon",
    url: "https://linear.app/acme/project/falcon-0a1b2c3d4e5f",
    teams: [{ id: "lin-team-acme", key: "ACME", name: "Acme" }],
  };

  async function seed() {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Linear bridge");
    const projectId = randomUUID();
    await ctx.db.insert(projects).values({ id: projectId, companyId: company.companyId, name: "Falcon" });
    const existingId = randomUUID();
    await ctx.db.insert(issues).values({
      id: existingId, companyId: company.companyId, projectId, title: "Checkout task", description: "Tracked as ACME-2",
      createdAt: new Date("2026-10-01T00:00:00.000Z"),
    });
    await ctx.db.insert(labels).values({ companyId: company.companyId, name: "Bug", color: "#ff0000" });
    const linear = fakeLinear([
      linearIssue(1, { labels: ["bug"], comments: [{ id: "lc-1", body: "From the field", createdAt: "2026-10-02T00:00:00.000Z", authorName: "Avery Chen" }] }),
      linearIssue(2, { title: "Checkout flow", state: state("st-done") }),
      linearIssue(3, { state: state("st-canceled") }),
    ], undefined, LINEAR_PROJECT);
    const app = routeApp(ctx.db, company.actor, (db) => linearBridgeRoutes(db, { client: async () => linear.client }));
    const base = `/api/companies/${company.companyId}/projects/${projectId}/linear`;
    return { ...company, projectId, existingId, linear, app, base };
  }

  async function projectTasks(companyId: string, projectId: string) {
    return ctx.db.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.projectId, projectId)));
  }

  it("links by URL, dry-runs without writing, then syncs both ways", async () => {
    const s = await seed();

    expect((await request(s.app).get(s.base)).body).toEqual({ link: null });
    const linked = await request(s.app).put(s.base).send({ linearProject: "https://linear.app/acme/project/falcon-0a1b2c3d4e5f/overview" });
    expect(linked.status).toBe(200);
    expect(linked.body.link).toMatchObject({ linearProjectId: "lin-project-falcon", linearProjectName: "Falcon", linearTeamKey: "ACME", lastSyncAt: null });

    // Dry run: counts only, nothing written anywhere.
    const dry = await request(s.app).post(`${s.base}/sync`).send({ dryRun: true });
    expect(dry.status).toBe(200);
    expect(dry.body.summary).toMatchObject({ dryRun: true, create: 1, match: 1, update: 0, skipped: 1 });
    expect(await projectTasks(s.companyId, s.projectId)).toHaveLength(1);
    expect(await ctx.db.select().from(linearIssueSyncs)).toHaveLength(0);
    expect((await ctx.db.select().from(linearProjectLinks).where(eq(linearProjectLinks.projectId, s.projectId)))[0]!.lastSyncAt).toBeNull();
    expect(s.linear.mutations()).toEqual([]);

    // Real sync.
    const run = await request(s.app).post(`${s.base}/sync`).send({});
    expect(run.status).toBe(200);
    expect(run.body.summary).toMatchObject({ dryRun: false, create: 1, match: 1, errors: [] });
    expect(run.body.link).toMatchObject({ lastSyncStatus: "ok" });
    expect(run.body.link.lastSyncAt).toEqual(expect.any(String));

    const tasks = await projectTasks(s.companyId, s.projectId);
    expect(tasks).toHaveLength(2);
    const created = tasks.find((t) => t.originKind === "linear_bridge")!;
    expect(created).toMatchObject({ title: "Linear issue 1", status: "todo", originId: "lin-issue-1" });
    expect(created.identifier).toEqual(expect.any(String));
    const matched = tasks.find((t) => t.id === s.existingId)!;
    expect(matched).toMatchObject({ title: "Checkout flow", status: "done" });

    const createdLabels = await ctx.db.select().from(issueLabels).where(eq(issueLabels.issueId, created.id));
    expect(createdLabels).toHaveLength(1);
    const createdComments = await ctx.db.select().from(issueComments).where(eq(issueComments.issueId, created.id));
    expect(createdComments.map((c) => c.body)).toEqual(["**Avery Chen in Linear:**\n\nFrom the field"]);

    const refs = await request(s.app).get(`${s.base}/issues`);
    expect(refs.body.map((r: { identifier: string }) => r.identifier).sort()).toEqual(["ACME-1", "ACME-2"]);
    const ref = await request(s.app).get(`/api/companies/${s.companyId}/issues/${created.id}/linear`);
    expect(ref.body.ref).toMatchObject({ identifier: "ACME-1", url: "https://linear.app/acme/issue/ACME-1/linear-issue-1" });

    // Paperclip-side edits go to Linear: a comment and a status change.
    await issueService(ctx.db).addComment(created.id, "On it", { userId: s.userId });
    await issueService(ctx.db).update(created.id, { status: "in_review" });
    s.linear.calls.length = 0;
    const back = await request(s.app).post(`${s.base}/sync`).send({});
    expect(back.body.summary).toMatchObject({ update: 1, commentsToLinear: 1, errors: [] });
    expect(s.linear.calls.filter((c) => c.method === "updateIssue").map((c) => c.args)).toEqual([["lin-issue-1", { stateId: "st-review" }]]);
    const pushed = s.linear.calls.filter((c) => c.method === "createComment").map((c) => c.args[1] as string);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatch(/^From Paperclip: .*\n\nOn it$/);
    expect(await ctx.db.select().from(linearCommentSyncs).where(eq(linearCommentSyncs.direction, "to_linear"))).toHaveLength(1);

    // And nothing echoes.
    s.linear.calls.length = 0;
    const quiet = await request(s.app).post(`${s.base}/sync`).send({});
    expect(quiet.body.summary).toMatchObject({ create: 0, match: 0, update: 0, commentsFromLinear: 0, commentsToLinear: 0 });
    expect(s.linear.mutations()).toEqual([]);

    // Unlink keeps every task and its sync state.
    expect((await request(s.app).delete(s.base)).body).toEqual({ link: null });
    expect((await request(s.app).get(s.base)).body).toEqual({ link: null });
    expect(await projectTasks(s.companyId, s.projectId)).toHaveLength(2);
    expect(await ctx.db.select().from(linearIssueSyncs).where(eq(linearIssueSyncs.projectId, s.projectId))).toHaveLength(2);
    expect((await request(s.app).post(`${s.base}/sync`).send({})).status).toBe(422);
  });

  it("refuses a URL that isn't a Linear project", async () => {
    const s = await seed();
    const res = await request(s.app).put(s.base).send({ linearProject: "https://example.com/nope" });
    expect(res.status).toBe(400);
    expect(s.linear.calls).toEqual([]);
  });
});
