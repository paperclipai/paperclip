import { randomUUID } from "node:crypto";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import {
  executionWorkspaces,
  goals,
  issueRecoveryActions,
  issueRelations,
  issues,
  projectGoals,
  projects,
  projectWorkspaces,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import { boardSessionApp, seedBoardRouteFixture } from "./helpers/route-census-fixture.js";
import { describeEmbeddedPostgres, useEmbeddedPostgres } from "./helpers/route-test-harness.js";
import { createStatementCensus, formatStatementCensus } from "./helpers/statement-census.js";
import { issueService, issueStalledDependenciesQuery } from "../services/issues.js";
import { projectService } from "../services/projects.js";
import { goalService } from "../services/goals.js";
import { executionWorkspaceService } from "../services/execution-workspaces.js";
import { listStalledDependencies } from "../services/recovery/blocker-stall-wakeups.js";

describeEmbeddedPostgres("GET /api/issues/:id remaining phases performance and parity", () => {
  const ctx = useEmbeddedPostgres("issue-detail-remaining-phases-");

  async function seedRealisticIssue() {
    const fixture = await seedBoardRouteFixture(ctx.db, "PerfDetail");
    const [goal] = await ctx.db
      .insert(goals)
      .values({
        companyId: fixture.companyId,
        title: "Primary Goal",
        level: "company",
        status: "active",
      })
      .returning();
    await ctx.db
      .update(projects)
      .set({ goalId: goal!.id })
      .where(eq(projects.id, fixture.project.id));
    await ctx.db.insert(projectGoals).values({
      companyId: fixture.companyId,
      projectId: fixture.project.id,
      goalId: goal!.id,
    });
    const [pw] = await ctx.db
      .insert(projectWorkspaces)
      .values({
        companyId: fixture.companyId,
        projectId: fixture.project.id,
        name: "main-repo",
        sourceType: "local_path",
        cwd: "/tmp/main-repo",
        repoUrl: "https://github.com/paperclipai/paperclip.git",
        repoRef: "master",
        isPrimary: true,
      })
      .returning();
    const [ew] = await ctx.db
      .insert(executionWorkspaces)
      .values({
        companyId: fixture.companyId,
        projectId: fixture.project.id,
        projectWorkspaceId: pw!.id,
        sourceIssueId: fixture.issue.id,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: "shared-ws",
        status: "active",
        cwd: "/tmp/main-repo",
      })
      .returning();
    await ctx.db.insert(workspaceRuntimeServices).values({
      id: randomUUID(),
      companyId: fixture.companyId,
      projectId: fixture.project.id,
      projectWorkspaceId: pw!.id,
      executionWorkspaceId: ew!.id,
      scopeType: "execution_workspace",
      serviceName: "web",
      status: "running",
      lifecycle: "ephemeral",
      provider: "local_process",
      healthStatus: "healthy",
    });
    const [blocker] = await ctx.db
      .insert(issues)
      .values({
        companyId: fixture.companyId,
        title: "Blocker task",
        status: "blocked",
        createdByUserId: fixture.userId,
      })
      .returning();
    const [child] = await ctx.db
      .insert(issues)
      .values({
        companyId: fixture.companyId,
        parentId: fixture.issue.id,
        title: "Stalled child task",
        status: "in_progress",
        createdByUserId: fixture.userId,
      })
      .returning();
    await ctx.db.insert(issueRelations).values([
      {
        companyId: fixture.companyId,
        issueId: blocker!.id,
        relatedIssueId: fixture.issue.id,
        type: "blocks",
      },
      {
        companyId: fixture.companyId,
        issueId: child!.id,
        relatedIssueId: fixture.issue.id,
        type: "blocks",
      },
    ]);
    await ctx.db.insert(issueRecoveryActions).values([
      {
        companyId: fixture.companyId,
        sourceIssueId: blocker!.id,
        kind: "run_retry_exhausted",
        cause: "retry_exhausted",
        status: "active",
        ownerType: "board",
        fingerprint: "stall-fp-blocker",
        nextAction: "Inspect blocker",
      },
      {
        companyId: fixture.companyId,
        sourceIssueId: child!.id,
        kind: "run_retry_exhausted",
        cause: "retry_exhausted",
        status: "escalated",
        ownerType: "system",
        fingerprint: "stall-fp-child",
        nextAction: "Inspect child",
      },
    ]);
    await ctx.db
      .update(issues)
      .set({
        executionWorkspaceId: ew!.id,
        projectWorkspaceId: pw!.id,
        description: `Uses [@PerfDetail project](project://${fixture.project.id})`,
      })
      .where(eq(issues.id, fixture.issue.id));

    await ctx.db.execute(sql`
      insert into issues (company_id, title, status, priority, project_id, created_by_user_id)
      select ${fixture.companyId}::uuid, 'Noise issue ' || g, 'todo', 'medium', ${fixture.project.id}::uuid, ${fixture.userId}
      from generate_series(1, 2000) g
    `);
    await ctx.db.execute(sql`analyze issues, projects, project_goals, project_workspaces, goals, execution_workspaces, workspace_runtime_services, issue_relations, issue_recovery_actions`);

    return { ...fixture, goal: goal!, pw: pw!, ew: ew!, blocker: blocker!, child: child! };
  }

  it("collapses project_goal, stalled_dependencies, workspace, and authorization with exact parity and Server-Timing", async () => {
    const census = createStatementCensus(ctx.db);
    try {
      const fixture = await seedRealisticIssue();
      const svc = issueService(ctx.db);
      const projectsSvc = projectService(ctx.db);
      const goalsSvc = goalService(ctx.db);
      const execWsSvc = executionWorkspaceService(ctx.db);

      const legacyProject = await projectsSvc.getById(fixture.project.id, { workspaceProvider: false });
      const legacyGoal = await goalsSvc.getById(fixture.goal.id);
      const pgMeasured = await census.measure(async () => {
        const result = await svc.getIssueProjectAndGoal({
          companyId: fixture.companyId,
          projectId: fixture.project.id,
          goalId: null,
        });
        expect(result.goal).toEqual(legacyGoal);
        expect(result.project?.id).toBe(legacyProject?.id);
        expect(result.project?.urlKey).toBe(legacyProject?.urlKey);
        expect(result.project?.goalIds).toEqual(legacyProject?.goalIds);
        expect(result.project?.goals).toEqual(legacyProject?.goals);
        expect(result.project?.codebase).toEqual(legacyProject?.codebase);
        expect(result.project?.workspaces.map(({ runtimeServices: _rs, ...rest }) => rest)).toEqual(
          legacyProject?.workspaces.map(({ runtimeServices: _rs, ...rest }) => rest),
        );
        expect(result.project?.primaryWorkspace ? (({ runtimeServices: _rs, ...rest }) => rest)(result.project.primaryWorkspace) : null).toEqual(
          legacyProject?.primaryWorkspace ? (({ runtimeServices: _rs, ...rest }) => rest)(legacyProject.primaryWorkspace) : null,
        );
      });
      expect(pgMeasured.statements).toBe(1);

      const legacyStalls = await listStalledDependencies(ctx.db, {
        companyId: fixture.companyId,
        issueId: fixture.issue.id,
      });
      const stallMeasured = await census.measure(async () => {
        const result = await svc.listIssueStalledDependencies(fixture.companyId, fixture.issue.id);
        expect(result).toEqual(legacyStalls);
        expect(result.find((entry) => entry.stalledIssueId === fixture.child.id)?.relation).toBe("child");
        expect(result.find((entry) => entry.stalledIssueId === fixture.blocker.id)?.relation).toBe("blocker");
      });
      expect(stallMeasured.statements).toBe(1);

      const legacyWs = await execWsSvc.getStoredById(fixture.companyId, fixture.ew.id, {
        includeRuntimeServices: true,
      });
      const wsMeasured = await census.measure(async () => {
        const result = await svc.getIssueExecutionWorkspace(fixture.companyId, fixture.ew.id);
        expect(result).toEqual(legacyWs);
      });
      expect(wsMeasured.statements).toBe(1);

      const noProjectMeasured = await census.measure(async () => {
        const result = await svc.getIssueProjectAndGoal({
          companyId: fixture.companyId,
          projectId: null,
          goalId: null,
        });
        expect(result.project).toBeNull();
        expect(result.goal).toEqual(await goalsSvc.getDefaultCompanyGoal(fixture.companyId));
      });
      expect(noProjectMeasured.statements).toBe(2);

      const isolatedNoProjectMeasured = await census.measure(async () => {
        const result = await svc.getIssueProjectAndGoal({
          companyId: fixture.companyId,
          projectId: null,
          goalId: randomUUID(),
        });
        expect(result.project).toBeNull();
        expect(result.goal?.id).toBe(fixture.goal.id);
      });
      expect(isolatedNoProjectMeasured.statements).toBe(1);

      await expect(
        svc.getIssueExecutionWorkspace(randomUUID(), fixture.ew.id),
      ).rejects.toThrow("Task workspace access is no longer available");

      const app = boardSessionApp(ctx.db, () => fixture.userId);
      const path = `/api/issues/${fixture.issue.id}`;
      await request(app).get(path).expect(200);
      let response: request.Response | undefined;
      const measured = await census.measure(
        async () => {
          response = await request(app).get(path).expect(200);
        },
        { stacks: true },
      );

      const serverTiming = String(response!.headers["server-timing"] ?? "");
      for (const phase of [
        "paperclip_issue",
        "issue_lookup",
        "issue_authorization",
        "issue_project_goal",
        "issue_stalled_dependencies",
        "issue_workspace",
        "issue_relations",
      ]) {
        expect(serverTiming).toContain(`${phase};dur=`);
      }
      expect(response!.body.project?.id).toBe(fixture.project.id);
      expect(response!.body.goal?.id).toBe(fixture.goal.id);
      expect(response!.body.currentExecutionWorkspace?.id).toBe(fixture.ew.id);
      expect(response!.body.stalledDependencies).toHaveLength(2);
      expect(measured.statements, formatStatementCensus(path, measured, 80)).toBeLessThanOrEqual(40);
    } finally {
      census.uninstall();
    }
  }, 60_000);

  it("keeps readable terminal blockers unlocked when a direct blocker overlaps with stalled dependencies", async () => {
    const fixture = await seedRealisticIssue();
    const [terminalBlocker] = await ctx.db
      .insert(issues)
      .values({
        companyId: fixture.companyId,
        title: "Root terminal blocker",
        status: "todo",
        createdByUserId: fixture.userId,
      })
      .returning();
    await ctx.db.insert(issueRelations).values({
      companyId: fixture.companyId,
      issueId: terminalBlocker!.id,
      relatedIssueId: fixture.blocker.id,
      type: "blocks",
    });
    const app = boardSessionApp(ctx.db, () => fixture.userId);
    const response = await request(app).get(`/api/issues/${fixture.issue.id}`).expect(200);
    const directBlocker = response.body.blockedBy.find(
      (entry: { id: string }) => entry.id === fixture.blocker.id,
    );
    expect(directBlocker).toBeDefined();
    expect(directBlocker.locked).toBeUndefined();
    const nested = directBlocker.terminalBlockers?.find(
      (entry: { id: string }) => entry.id === terminalBlocker!.id,
    );
    expect(nested).toBeDefined();
    expect(nested.locked).toBeUndefined();
    expect(nested.title).toBe("Root terminal blocker");
  }, 60_000);

  it("uses indexed plans under force_generic_plan without sequential scans on issues", async () => {
    const fixture = await seedRealisticIssue();
    const explainLines = await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`set local plan_cache_mode = force_generic_plan`);
      const planRows = await tx.execute<{ "QUERY PLAN": string }>(
        sql`explain (analyze, buffers) ${issueStalledDependenciesQuery(fixture.companyId, fixture.issue.id)}`,
      );
      return planRows.map((row) => row["QUERY PLAN"]).join("\n");
    });

    expect(explainLines).not.toMatch(/Seq Scan on issues\b/);
    expect(explainLines).toMatch(/Index (?:Only )?Scan|Bitmap Index Scan/);
  }, 60_000);
});
