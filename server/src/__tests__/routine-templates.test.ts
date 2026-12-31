import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  connectionGrants,
  createDb,
  projects,
  routineTriggers,
  routines,
  toolApplications,
  toolConnections,
  userCompanyPreferences,
} from "@paperclipai/db";
import { ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { routineTemplateRoutes } from "../routes/routine-templates.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_ROUTINE_TEMPLATES_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

const OWNER = "board-user";

function boardActor(overrides: Partial<Actor> = {}): Actor {
  return {
    type: "board",
    userId: OWNER,
    source: "local_implicit",
    isInstanceAdmin: true,
    ...overrides,
  };
}

function agentActor(companyId: string, agentId: string): Actor {
  return {
    type: "agent",
    companyId,
    agentId,
    source: "agent_jwt",
  };
}

describeEmbeddedPostgres("routine templates routes and service", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!externalDatabaseUrl) {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-routine-templates-");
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
    app.use("/api", routineTemplateRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function seedCompany(opts: {
    withGitHubConnection?: boolean;
    withEngineer?: boolean;
    withPrimaryGeneral?: boolean;
  } = {}) {
    const company = await db
      .insert(companies)
      .values({
        name: "Template Co",
        issuePrefix: `T${randomUUID().replace(/[^A-Z0-9]/gi, "").slice(0, 6).toUpperCase()}`,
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

    const generalAgent = await db
      .insert(agents)
      .values({
        companyId: company.id,
        name: "Chief of Staff",
        role: "general",
        title: "CoS",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: { model: "gpt-5.4" },
      })
      .returning()
      .then((rows) => rows[0]!);

    const engineerAgent = opts.withEngineer === false
      ? null
      : await db
          .insert(agents)
          .values({
            companyId: company.id,
            name: "Ada Engineer",
            role: "engineer",
            title: "Staff Engineer",
            status: "idle",
            adapterType: "codex_local",
            adapterConfig: { model: "gpt-5.4" },
          })
          .returning()
          .then((rows) => rows[0]!);

    if (opts.withPrimaryGeneral) {
      await db.insert(userCompanyPreferences).values({
        companyId: company.id,
        userId: OWNER,
        primaryAgentId: generalAgent.id,
        primaryAgentInitialized: true,
      });
    }

    const project = await db
      .insert(projects)
      .values({
        companyId: company.id,
        name: "Core Repo",
      })
      .returning()
      .then((rows) => rows[0]!);

    let githubConnectionId: string | null = null;
    if (opts.withGitHubConnection) {
      const appRow = await db
        .insert(toolApplications)
        .values({
          companyId: company.id,
          applicationKey: "github",
          name: "GitHub",
          type: "rest_api",
          status: "active",
        })
        .returning()
        .then((rows) => rows[0]!);

      const connRow = await db
        .insert(toolConnections)
        .values({
          companyId: company.id,
          applicationId: appRow.id,
          name: "GitHub Primary",
          uid: `github-${randomUUID().slice(0, 8)}`,
          transport: "rest_api",
          authKind: "oauth",
          status: "active",
          enabled: true,
          config: { sourceTemplateKey: "github" },
        })
        .returning()
        .then((rows) => rows[0]!);
      githubConnectionId = connRow.id;

      await db.insert(connectionGrants).values({
        companyId: company.id,
        connectionId: connRow.id,
        kind: "organization",
        status: "active",
        isDefault: true,
        providerTenant: {
          name: "octocat",
          github: {
            userId: "12345",
            login: "octocat",
            installationCount: 1,
            repositoryCount: 3,
            repositorySelection: "all",
            installationIds: ["999"],
            installationOwnerLogins: ["octocat"],
          },
        },
      });
    }

    return { company, generalAgent, engineerAgent, project, githubConnectionId };
  }

  it("returns 404 on list, get, and install when enableInstallableRoutines is false", async () => {
    await instanceSettingsService(db).updateExperimental({ enableInstallableRoutines: false });
    const { company } = await seedCompany();
    const app = createApp(boardActor());

    const listRes = await request(app).get(`/api/companies/${company.id}/routine-templates`);
    expect(listRes.status).toBe(404);

    const getRes = await request(app).get(`/api/companies/${company.id}/routine-templates/morning-open-loops`);
    expect(getRes.status).toBe(404);

    const installRes = await request(app)
      .post(`/api/companies/${company.id}/routine-templates/morning-open-loops/install`)
      .send({});
    expect(installRes.status).toBe(404);
  });

  it("lists templates with company context, filters, connection readiness, and auto-fill", async () => {
    const { company, generalAgent, engineerAgent, githubConnectionId } = await seedCompany({
      withGitHubConnection: true,
      withPrimaryGeneral: true,
    });
    const app = createApp(boardActor());

    const listRes = await request(app).get(`/api/companies/${company.id}/routine-templates`);
    expect(listRes.status).toBe(200);
    expect(listRes.body).toHaveLength(2);

    const prTemplate = listRes.body.find((item: { slug: string }) => item.slug === "hourly-pr-followup");
    expect(prTemplate).toBeDefined();
    expect(prTemplate.category).toBe("coding");
    expect(prTemplate.featured).toBe(true);
    expect(prTemplate.alreadyInstalled).toBe(false);
    expect(prTemplate.installedRoutines).toEqual([]);
    expect(prTemplate.suggestedAgent).toMatchObject({
      id: engineerAgent!.id,
      name: "Ada Engineer",
      reason: "Matches engineer role",
    });
    expect(prTemplate.connections).toEqual([
      {
        service: "github",
        required: true,
        status: "connected",
        accountLabel: "octocat",
        connectionId: githubConnectionId,
      },
      {
        service: "slack",
        required: false,
        status: "missing",
        accountLabel: null,
        connectionId: null,
      },
    ]);

    // Morning briefing template matches general primary agent
    const morningTemplate = listRes.body.find((item: { slug: string }) => item.slug === "morning-open-loops");
    expect(morningTemplate).toBeDefined();
    expect(morningTemplate.category).toBe("management");
    expect(morningTemplate.featured).toBe(true);
    expect(morningTemplate.suggestedAgent).toMatchObject({
      id: generalAgent.id,
      reason: "Matches general role",
    });

    // Filters
    const codingRes = await request(app).get(`/api/companies/${company.id}/routine-templates?category=coding`);
    expect(codingRes.status).toBe(200);
    expect(codingRes.body.map((t: { slug: string }) => t.slug)).toEqual([
      "hourly-pr-followup",
    ]);

    const managementRes = await request(app).get(`/api/companies/${company.id}/routine-templates?category=management`);
    expect(managementRes.status).toBe(200);
    expect(managementRes.body.map((t: { slug: string }) => t.slug)).toEqual([
      "morning-open-loops",
    ]);

    const githubRes = await request(app).get(`/api/companies/${company.id}/routine-templates?connection=github`);
    expect(githubRes.status).toBe(200);
    expect(githubRes.body.map((t: { slug: string }) => t.slug)).toEqual(["hourly-pr-followup"]);

    const queryRes = await request(app).get(`/api/companies/${company.id}/routine-templates?q=briefing`);
    expect(queryRes.status).toBe(200);
    expect(queryRes.body.map((t: { slug: string }) => t.slug)).toEqual(["morning-open-loops"]);

    // Detail endpoint works with both URL-encoded key and slug and has no setupFields/placeholders
    const encodedKey = encodeURIComponent("paperclipai/routines/hourly-pr-followup");
    const detailRes = await request(app).get(`/api/companies/${company.id}/routine-templates/${encodedKey}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.key).toBe("paperclipai/routines/hourly-pr-followup");
    expect(detailRes.body.instructions).toContain("connected GitHub account");
    expect(detailRes.body.instructions).not.toContain("{{");
    expect(detailRes.body.sampleOutput).toBeTruthy();
    expect(detailRes.body.setupFields).toEqual([]);

    const missingRes = await request(app).get(`/api/companies/${company.id}/routine-templates/does-not-exist`);
    expect(missingRes.status).toBe(404);
  });

  it("installs editable routines with catalog_template origin, schedule triggers, startPaused, and alreadyInstalled detection", async () => {
    const { company, engineerAgent, project } = await seedCompany({ withGitHubConnection: true });
    const app = createApp(boardActor());

    // Bundled templates install cleanly without setupValues
    const installRes = await request(app)
      .post(`/api/companies/${company.id}/routine-templates/morning-open-loops/install`)
      .send({
        title: "Morning Briefing Copy",
        assigneeAgentId: engineerAgent!.id,
        projectId: project.id,
        timezone: "America/Los_Angeles",
      });
    expect(installRes.status).toBe(201);
    expect(installRes.body).toMatchObject({
      routine: {
        title: "Morning Briefing Copy",
        status: "active",
        originKind: ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
        originId: "paperclipai/routines/morning-open-loops",
      },
      cadenceLabel: "Weekdays at 7:30 AM",
      timezone: "America/Los_Angeles",
      startPaused: false,
    });
    expect(installRes.body.triggerId).toBeTruthy();

    const [createdRoutine] = await db
      .select()
      .from(routines)
      .where(eq(routines.id, installRes.body.routine.id));
    expect(createdRoutine).toBeDefined();
    expect(createdRoutine!.description).toContain("open loops");
    expect(createdRoutine!.description).not.toContain("{{");
    expect(createdRoutine!.originKind).toBe(ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE);
    expect(createdRoutine!.originId).toBe("paperclipai/routines/morning-open-loops");
    expect(createdRoutine!.priority).toBe("medium");

    const [createdTrigger] = await db
      .select()
      .from(routineTriggers)
      .where(eq(routineTriggers.id, installRes.body.triggerId));
    expect(createdTrigger).toMatchObject({
      kind: "schedule",
      cronExpression: "30 7 * * 1-5",
      timezone: "America/Los_Angeles",
      enabled: true,
    });

    // Activity logged
    const [activity] = await db
      .select()
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, company.id),
        eq(activityLog.action, "routine_template.installed"),
        eq(activityLog.entityId, createdRoutine!.id),
      ));
    expect(activity).toBeDefined();

    // startPaused: true creates paused routine with an enabled schedule trigger (so enabling the routine later runs on schedule)
    const pausedRes = await request(app)
      .post(`/api/companies/${company.id}/routine-templates/${encodeURIComponent("paperclipai/routines/hourly-pr-followup")}/install`)
      .send({
        startPaused: true,
        schedule: { frequency: "hourly", intervalHours: 2, minute: 15 },
      });
    expect(pausedRes.status).toBe(201);
    expect(pausedRes.body.routine.status).toBe("paused");
    const [pausedRoutine] = await db.select().from(routines).where(eq(routines.id, pausedRes.body.routine.id));
    expect(pausedRoutine!.description).toContain("connected GitHub account");
    expect(pausedRoutine!.description).not.toContain("{{");
    expect(pausedRes.body.startPaused).toBe(true);
    expect(pausedRes.body.cadenceLabel).toBe("Every 2 hours at :15");

    const [pausedTrigger] = await db
      .select()
      .from(routineTriggers)
      .where(eq(routineTriggers.id, pausedRes.body.triggerId));
    expect(pausedTrigger).toMatchObject({
      kind: "schedule",
      cronExpression: "15 */2 * * *",
      enabled: true,
    });

    // alreadyInstalled detection reflects installed copies
    const detailRes = await request(app)
      .get(`/api/companies/${company.id}/routine-templates/morning-open-loops`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.alreadyInstalled).toBe(true);
    expect(detailRes.body.installedRoutines).toEqual([
      { id: createdRoutine!.id, title: "Morning Briefing Copy", status: "active" },
    ]);

    // Existing routines installed earlier from removed bundled templates still coexist cleanly
    await db.insert(routines).values({
      companyId: company.id,
      projectId: project.id,
      title: "Legacy Staging Smoke",
      description: "Installed before template removal.",
      assigneeAgentId: engineerAgent!.id,
      priority: "medium",
      status: "active",
      concurrencyPolicy: "coalesce_if_active",
      catchUpPolicy: "skip_missed",
      originKind: ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
      originId: "paperclipai/routines/daily-staging-qa-smoke",
    });
    const listWithLegacyInstall = await request(app).get(`/api/companies/${company.id}/routine-templates`);
    expect(listWithLegacyInstall.status).toBe(200);
    expect(listWithLegacyInstall.body.map((t: { slug: string }) => t.slug)).toEqual([
      "morning-open-loops",
      "hourly-pr-followup",
    ]);
  });

  it("enforces strict company scoping across tenants", async () => {
    const companyA = await seedCompany();
    const companyB = await seedCompany();

    // Install in Company A
    const installRes = await request(createApp(boardActor()))
      .post(`/api/companies/${companyA.company.id}/routine-templates/morning-open-loops/install`)
      .send({});
    expect(installRes.status).toBe(201);

    // Company B does not see Company A's installed copy
    const listB = await request(createApp(boardActor()))
      .get(`/api/companies/${companyB.company.id}/routine-templates`);
    expect(listB.status).toBe(200);
    const morningB = listB.body.find((item: { slug: string }) => item.slug === "morning-open-loops");
    expect(morningB.alreadyInstalled).toBe(false);
    expect(morningB.installedRoutines).toEqual([]);

    // Agent from Company B cannot read or install in Company A
    const agentBApp = createApp(agentActor(companyB.company.id, companyB.generalAgent.id));
    const crossList = await request(agentBApp).get(`/api/companies/${companyA.company.id}/routine-templates`);
    expect(crossList.status).toBe(403);

    const crossGet = await request(agentBApp)
      .get(`/api/companies/${companyA.company.id}/routine-templates/morning-open-loops`);
    expect(crossGet.status).toBe(403);

    const crossInstall = await request(agentBApp)
      .post(`/api/companies/${companyA.company.id}/routine-templates/morning-open-loops/install`)
      .send({});
    expect(crossInstall.status).toBe(403);
  });

  it("does not leak private installed routines or routines in private projects to other company members", async () => {
    const { company } = await seedCompany();
    const OTHER_MEMBER = "other-company-member";

    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: OTHER_MEMBER,
      status: "active",
      membershipRole: "member",
    });

    // 1. Install a template and mark the routine private (owned by OWNER)
    const ownerApp = createApp(boardActor({ userId: OWNER, source: "session", isInstanceAdmin: false, companyIds: [company.id] }));
    const privateRoutineInstall = await request(ownerApp)
      .post(`/api/companies/${company.id}/routine-templates/morning-open-loops/install`)
      .send({ title: "Secret Executive Open Loops" });
    expect(privateRoutineInstall.status).toBe(201);

    await db
      .update(routines)
      .set({ visibility: "private" })
      .where(eq(routines.id, privateRoutineInstall.body.routine.id));

    // 2. Install another template inside a private project that OTHER_MEMBER has no access to
    const [privateProject] = await db
      .insert(projects)
      .values({
        companyId: company.id,
        name: "Confidential Project",
        visibility: "private",
      })
      .returning();

    const privateProjectInstall = await request(ownerApp)
      .post(`/api/companies/${company.id}/routine-templates/hourly-pr-followup/install`)
      .send({
        title: "Secret Project PR Follow-up",
        projectId: privateProject!.id,
      });
    expect(privateProjectInstall.status).toBe(201);

    // Owner sees their own private routine on list and detail
    const ownerList = await request(ownerApp).get(`/api/companies/${company.id}/routine-templates`);
    expect(ownerList.status).toBe(200);
    const ownerMorning = ownerList.body.find((item: { slug: string }) => item.slug === "morning-open-loops");
    expect(ownerMorning.alreadyInstalled).toBe(true);
    expect(ownerMorning.installedRoutines).toEqual([
      { id: privateRoutineInstall.body.routine.id, title: "Secret Executive Open Loops", status: "active" },
    ]);

    // Other member in the same company MUST NOT see either private installed routine
    const otherMemberApp = createApp(boardActor({
      userId: OTHER_MEMBER,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [company.id],
    }));

    const otherList = await request(otherMemberApp).get(`/api/companies/${company.id}/routine-templates`);
    expect(otherList.status).toBe(200);
    const otherMorning = otherList.body.find((item: { slug: string }) => item.slug === "morning-open-loops");
    expect(otherMorning.alreadyInstalled).toBe(false);
    expect(otherMorning.installedRoutines).toEqual([]);

    const otherPr = otherList.body.find((item: { slug: string }) => item.slug === "hourly-pr-followup");
    expect(otherPr.alreadyInstalled).toBe(false);
    expect(otherPr.installedRoutines).toEqual([]);

    const otherMorningDetail = await request(otherMemberApp)
      .get(`/api/companies/${company.id}/routine-templates/morning-open-loops`);
    expect(otherMorningDetail.status).toBe(200);
    expect(otherMorningDetail.body.alreadyInstalled).toBe(false);
    expect(otherMorningDetail.body.installedRoutines).toEqual([]);

    const otherPrDetail = await request(otherMemberApp)
      .get(`/api/companies/${company.id}/routine-templates/hourly-pr-followup`);
    expect(otherPrDetail.status).toBe(200);
    expect(otherPrDetail.body.alreadyInstalled).toBe(false);
    expect(otherPrDetail.body.installedRoutines).toEqual([]);
  });

  it("hides personal user connection grants from other members and undelegated agents", async () => {
    const { company, generalAgent } = await seedCompany({ withGitHubConnection: false });
    const OTHER_MEMBER = "other-member-grants";

    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: OTHER_MEMBER,
      status: "active",
      membershipRole: "member",
    });

    const [ghApp] = await db
      .insert(toolApplications)
      .values({
        companyId: company.id,
        applicationKey: "github",
        name: "GitHub",
        type: "rest_api",
        status: "active",
      })
      .returning();

    const [ghConn] = await db
      .insert(toolConnections)
      .values({
        companyId: company.id,
        applicationId: ghApp!.id,
        name: "Personal GitHub",
        uid: `github-personal-${randomUUID().slice(0, 8)}`,
        transport: "rest_api",
        authKind: "oauth",
        status: "active",
        enabled: true,
        config: { sourceTemplateKey: "github" },
      })
      .returning();

    await db.insert(connectionGrants).values({
      companyId: company.id,
      connectionId: ghConn!.id,
      kind: "user",
      subjectUserId: OWNER,
      status: "active",
      isDefault: false,
      providerTenant: {
        name: "owner-private-gh",
        github: {
          userId: "999",
          login: "owner-private-gh",
          installationCount: 1,
          repositoryCount: 1,
          repositorySelection: "selected",
          installationIds: ["777"],
          installationOwnerLogins: ["owner-private-gh"],
        },
      },
    });

    // OWNER sees their own personal grant for readiness
    const ownerDetail = await request(
      createApp(boardActor({ userId: OWNER, source: "session", isInstanceAdmin: false, companyIds: [company.id] })),
    ).get(`/api/companies/${company.id}/routine-templates/hourly-pr-followup`);
    expect(ownerDetail.status).toBe(200);
    expect(ownerDetail.body.connections).toContainEqual(
      expect.objectContaining({
        service: "github",
        status: "connected",
        accountLabel: "owner-private-gh",
      }),
    );
    expect(ownerDetail.body.setupFields).toEqual([]);

    // Another company member MUST NOT see OWNER's personal grant or GitHub login
    const otherMemberDetail = await request(
      createApp(boardActor({ userId: OTHER_MEMBER, source: "session", isInstanceAdmin: false, companyIds: [company.id] })),
    ).get(`/api/companies/${company.id}/routine-templates/hourly-pr-followup`);
    expect(otherMemberDetail.status).toBe(200);
    expect(otherMemberDetail.body.connections).toContainEqual(
      expect.objectContaining({
        service: "github",
        status: "missing",
        accountLabel: null,
      }),
    );
    expect(JSON.stringify(otherMemberDetail.body)).not.toContain("owner-private-gh");

    // An undelegated agent MUST NOT see OWNER's personal grant or GitHub login either
    const agentDetail = await request(createApp(agentActor(company.id, generalAgent.id)))
      .get(`/api/companies/${company.id}/routine-templates/hourly-pr-followup`);
    expect(agentDetail.status).toBe(200);
    expect(agentDetail.body.connections).toContainEqual(
      expect.objectContaining({
        service: "github",
        status: "missing",
        accountLabel: null,
      }),
    );
    expect(JSON.stringify(agentDetail.body)).not.toContain("owner-private-gh");
  });

  it("prevents agents from installing scheduled templates assigned to another agent", async () => {
    const { company, generalAgent, engineerAgent } = await seedCompany({ withGitHubConnection: true });
    expect(engineerAgent).not.toBeNull();

    const generalAgentApp = createApp(agentActor(company.id, generalAgent.id));

    // Explicitly targeting another agent must be rejected with 403
    const otherTarget = await request(generalAgentApp)
      .post(`/api/companies/${company.id}/routine-templates/morning-open-loops/install`)
      .send({ assigneeAgentId: engineerAgent!.id });
    expect(otherTarget.status).toBe(403);

    // Omitting assigneeAgentId for an engineering template defaults to the calling agent itself (not engineerAgent)
    const selfInstall = await request(generalAgentApp)
      .post(`/api/companies/${company.id}/routine-templates/hourly-pr-followup/install`)
      .send({});
    expect(selfInstall.status).toBe(201);
    const [createdSelfRoutine] = await db
      .select()
      .from(routines)
      .where(eq(routines.id, selfInstall.body.routine.id));
    expect(createdSelfRoutine?.assigneeAgentId).toBe(generalAgent.id);
  });

  it("allows agents to add custom templates to the directory, filters by creator, and reports installedBy social proof", async () => {
    const { company, generalAgent } = await seedCompany();
    const agentApp = createApp(agentActor(company.id, generalAgent.id));
    const boardApp = createApp(boardActor());

    // Agent creates a custom template
    const createRes = await request(agentApp)
      .post(`/api/companies/${company.id}/routine-templates`)
      .send({
        name: "Weekly Release Notes",
        tagline: "Summarizes merged PRs every Friday.",
        instructions: "## Release Notes\nSummarize merged PRs.",
        category: "engineering",
        icon: "file-text",
        defaultSchedule: { frequency: "weekly", dayOfWeek: "friday", hour: 9, minute: 0 },
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body).toMatchObject({
      key: "company/weekly-release-notes",
      slug: "weekly-release-notes",
      name: "Weekly Release Notes",
      defaultCadenceLabel: "Fridays at 9:00 AM",
      creator: {
        kind: "agent",
        id: generalAgent.id,
        name: generalAgent.name,
      },
    });

    // Duplicate explicit slug returns 409
    const dupRes = await request(agentApp)
      .post(`/api/companies/${company.id}/routine-templates`)
      .send({
        name: "Duplicate",
        slug: "weekly-release-notes",
        tagline: "Duplicate slug.",
        instructions: "Test.",
        defaultSchedule: { frequency: "daily", hour: 9, minute: 0 },
      });
    expect(dupRes.status).toBe(409);

    // Filter by creator (agent id) returns only the agent's template
    const byAgent = await request(boardApp)
      .get(`/api/companies/${company.id}/routine-templates?creator=${encodeURIComponent(generalAgent.id)}`);
    expect(byAgent.status).toBe(200);
    expect(byAgent.body.map((t: { slug: string }) => t.slug)).toEqual(["weekly-release-notes"]);

    // Filter by creator=paperclip excludes the agent's template
    const byPaperclip = await request(boardApp)
      .get(`/api/companies/${company.id}/routine-templates?creator=paperclip`);
    expect(byPaperclip.status).toBe(200);
    expect(byPaperclip.body.some((t: { slug: string }) => t.slug === "weekly-release-notes")).toBe(false);
    expect(byPaperclip.body.every((t: { creator: { kind: string } }) => t.creator.kind === "paperclip")).toBe(true);

    // Install the custom template as board user and check installedBy social proof
    const installRes = await request(boardApp)
      .post(`/api/companies/${company.id}/routine-templates/weekly-release-notes/install`)
      .send({ assigneeAgentId: generalAgent.id });
    expect(installRes.status).toBe(201);

    const detailRes = await request(boardApp)
      .get(`/api/companies/${company.id}/routine-templates/weekly-release-notes`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.alreadyInstalled).toBe(true);
    expect(detailRes.body.installedBy).toHaveLength(1);
    expect(detailRes.body.installedBy[0]).toMatchObject({ kind: "user" });
  });
});
