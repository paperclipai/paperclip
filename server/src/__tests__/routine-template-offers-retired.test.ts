import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  companies,
  companyMemberships,
  createDb,
  issues,
  projects,
  routineTriggers,
  routines,
} from "@paperclipai/db";
import { ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { routineTemplateOfferRoutes } from "../routes/routine-template-offers.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_ROUTINE_TEMPLATE_OFFERS_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

const OWNER = "board-user";

function boardActor(): Actor {
  return {
    type: "board",
    userId: OWNER,
    source: "local_implicit",
    isInstanceAdmin: true,
  };
}

describeEmbeddedPostgres("retired routine template offers", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!externalDatabaseUrl) {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-routine-template-offers-retired-");
    }
    db = createDb(externalDatabaseUrl ?? tempDb!.connectionString, { maxConnections: 6 });
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    await instanceSettingsService(db).updateExperimental({ enableInstallableRoutines: true });
  });

  function createApp(actor: Actor) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", routineTemplateOfferRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function seedIssue() {
    const company = await db
      .insert(companies)
      .values({
        name: "Offer Co",
        issuePrefix: `O${randomUUID().replace(/[^A-Z0-9]/gi, "").slice(0, 6).toUpperCase()}`,
      })
      .returning()
      .then((rows) => rows[0]!);

    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: OWNER,
      status: "active",
      membershipRole: "owner",
    });

    const agent = await db
      .insert(agents)
      .values({
        companyId: company.id,
        name: "Dev Agent",
        role: "engineer",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: { model: "gpt-5.4" },
      })
      .returning()
      .then((rows) => rows[0]!);

    const project = await db
      .insert(projects)
      .values({
        companyId: company.id,
        name: "Paperclip",
      })
      .returning()
      .then((rows) => rows[0]!);

    const issue = await db
      .insert(issues)
      .values({
        companyId: company.id,
        projectId: project.id,
        title: "Keep PRs moving automatically",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agent.id,
        originKind: "manual",
        responsibleUserId: OWNER,
      })
      .returning()
      .then((rows) => rows[0]!);

    return { company, agent, project, issue };
  }

  it("installs a saved pending offer from its stored data even after its bundled template is removed from the catalog", async () => {
    const { agent, project, issue } = await seedIssue();
    const boardApp = createApp(boardActor());

    const { interaction } = await issueThreadInteractionService(db).createRoutineTemplateOfferInteraction(
      issue,
      {
        payload: {
          version: 1,
          templateKey: "paperclipai/routines/daily-staging-qa-smoke",
          templateSlug: "daily-staging-qa-smoke",
          templateName: "Daily staging QA smoke",
          templateTagline: "Run daily staging smoke checks.",
          category: "quality-ops",
          icon: "flask-conical",
          reason: "Catch staging regressions before work begins.",
          recommendedTitle: "Daily staging QA smoke",
          instructions: "Run smoke checks against https://staging.example.com and report failures.",
          instructionTemplate: "Run smoke checks against {{staging_url}} and report failures.",
          sampleOutput: null,
          schedule: { frequency: "weekdays", hour: 8, minute: 0 },
          cadenceLabel: "Weekdays at 8:00 AM",
          timezone: "UTC",
          assigneeAgentId: agent.id,
          assigneeAgentName: agent.name,
          projectId: project.id,
          projectName: project.name,
          requiredConnections: [],
          optionalConnections: [],
          recommendedSkills: [],
          setupFields: [
            { key: "staging_url", label: "Staging URL", type: "text", required: true },
          ],
          setupValues: {
            staging_url: "https://staging.example.com",
          },
          customized: false,
        },
        title: 'Install "Daily staging QA smoke"?',
        summary: "Weekdays at 8:00 AM",
        createdByAgentId: agent.id,
        createdByUserId: null,
        sourceRunId: null,
        idempotencyKey: "retired-template-saved-offer",
      },
    );

    const acceptRes = await request(boardApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${interaction.id}/accept`)
      .send({});
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.interaction.status).toBe("accepted");
    expect(acceptRes.body.routine).toMatchObject({
      title: "Daily staging QA smoke",
      status: "active",
      originKind: ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
      originId: "paperclipai/routines/daily-staging-qa-smoke",
    });

    const [installedRoutine] = await db
      .select()
      .from(routines)
      .where(eq(routines.id, acceptRes.body.routine.id));
    expect(installedRoutine?.description).toBe(
      "Run smoke checks against https://staging.example.com and report failures.",
    );

    const [installedTrigger] = await db
      .select()
      .from(routineTriggers)
      .where(eq(routineTriggers.id, acceptRes.body.triggerId));
    expect(installedTrigger?.cronExpression).toBe("0 8 * * 1-5");
    expect(installedTrigger?.timezone).toBe("UTC");

    const repeatRes = await request(boardApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${interaction.id}/accept`)
      .send({});
    expect(repeatRes.status).toBe(200);
    expect(repeatRes.body.routine.id).toBe(acceptRes.body.routine.id);
  });
});
