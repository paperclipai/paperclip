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
  createDb,
  issueThreadInteractions,
  issues,
  projects,
  routineTriggers,
  routines,
} from "@paperclipai/db";
import {
  ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
  recommendRoutineTemplatePayloadSchema,
} from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { routineTemplateOfferRoutes } from "../routes/routine-template-offers.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueThreadInteractionService, STRANDED_ACCEPT_CLAIM_MS } from "../services/issue-thread-interactions.js";
import { insertCompanyRoutineTemplate } from "../services/routine-template-custom.js";
import { scrubInteractionPayload } from "../services/tool-access/connections/interaction-content-deletion.js";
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

function agentActor(companyId: string, agentId: string): Actor {
  return {
    type: "agent",
    companyId,
    agentId,
    source: "agent_jwt",
  };
}

describeEmbeddedPostgres("routine template offers lifecycle", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!externalDatabaseUrl) {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-routine-template-offers-");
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

  async function seedIssue(opts: { status?: string } = {}) {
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
        status: opts.status ?? "in_progress",
        priority: "medium",
        assigneeAgentId: agent.id,
        originKind: "manual",
        responsibleUserId: OWNER,
      })
      .returning()
      .then((rows) => rows[0]!);

    return { company, agent, project, issue };
  }

  it("returns 404 when enableInstallableRoutines is false", async () => {
    await instanceSettingsService(db).updateExperimental({ enableInstallableRoutines: false });
    const { company, agent, issue } = await seedIssue();

    const createRes = await request(createApp(agentActor(company.id, agent.id)))
      .post(`/api/issues/${issue.id}/routine-template-offers`)
      .send({
        templateRef: "morning-open-loops",
        reason: "Great fit for your daily standup check-in.",
      });
    expect(createRes.status).toBe(404);
  });

  it("creates an idempotent recommend_routine_template offer and keeps it open when the issue finishes", async () => {
    const { company, agent, project, issue } = await seedIssue();
    const agentApp = createApp(agentActor(company.id, agent.id));

    const firstRes = await request(agentApp)
      .post(`/api/issues/${issue.id}/routine-template-offers`)
      .send({
        templateRef: "hourly-pr-followup",
        reason: "You have open PRs waiting on CI; this template keeps them green automatically.",
        idempotencyKey: "offer-pr-followup-1",
      });
    expect(firstRes.status).toBe(201);
    expect(firstRes.body).toMatchObject({
      kind: "recommend_routine_template",
      status: "pending",
      continuationPolicy: "none",
      requestedResolverPolicy: "human_only",
      effectiveResolverPolicy: "human_only",
      payload: {
        version: 1,
        templateKey: "paperclipai/routines/hourly-pr-followup",
        templateSlug: "hourly-pr-followup",
        recommendedTitle: "Hourly PR follow-up",
        cadenceLabel: "Every hour",
        assigneeAgentId: agent.id,
        assigneeAgentName: "Dev Agent",
        projectId: project.id,
        projectName: "Paperclip",
        setupFields: [],
        setupValues: {},
        customized: false,
      },
    });
    expect(firstRes.body.payload.instructions).not.toContain("{{");
    expect(firstRes.body.payload.instructionTemplate).toBe(firstRes.body.payload.instructions);

    // When customizedInstructions is supplied, instructionTemplate is null
    const customOfferRes = await request(agentApp)
      .post(`/api/issues/${issue.id}/routine-template-offers`)
      .send({
        templateRef: "morning-open-loops",
        reason: "Custom tailored briefing.",
        customizedInstructions: "Summarize open loops for engineering leads only.",
      });
    expect(customOfferRes.status).toBe(201);
    expect(customOfferRes.body.payload.customized).toBe(true);
    expect(customOfferRes.body.payload.instructions).toBe("Summarize open loops for engineering leads only.");
    expect(customOfferRes.body.payload.instructionTemplate).toBeNull();

    // Same idempotencyKey returns existing interaction without creating a duplicate
    const retryByKey = await request(agentApp)
      .post(`/api/issues/${issue.id}/routine-template-offers`)
      .send({
        templateRef: "hourly-pr-followup",
        reason: "Duplicate attempt",
        idempotencyKey: "offer-pr-followup-1",
      });
    expect(retryByKey.status).toBe(200);
    expect(retryByKey.body.id).toBe(firstRes.body.id);

    // Different idempotencyKey for same pending (issueId, templateKey) also reuses pending card
    const retryByTemplate = await request(agentApp)
      .post(`/api/issues/${issue.id}/routine-template-offers`)
      .send({
        templateRef: "paperclipai/routines/hourly-pr-followup",
        reason: "Another attempt while pending",
      });
    expect(retryByTemplate.status).toBe(200);
    expect(retryByTemplate.body.id).toBe(firstRes.body.id);

    const rows = await db
      .select()
      .from(issueThreadInteractions)
      .where(and(
        eq(issueThreadInteractions.issueId, issue.id),
        eq(issueThreadInteractions.kind, "recommend_routine_template"),
      ));
    expect(rows).toHaveLength(2);

    // Completing the issue does NOT expire a pending routine template offer
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, issue.id));
    const expired = await issueThreadInteractionService(db).expirePendingInteractionsForTerminalIssue({
      id: issue.id,
      companyId: company.id,
      status: "done",
    });
    expect(expired).toHaveLength(0);

    const [stillPending] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, firstRes.body.id));
    expect(stillPending?.status).toBe("pending");
  });

  it("atomically accepts an offer, installs an editable routine, and is idempotent on repeat accept", async () => {
    const { company, agent, issue } = await seedIssue();
    const agentApp = createApp(agentActor(company.id, agent.id));
    const boardApp = createApp(boardActor());

    const companyStagingTemplate = await insertCompanyRoutineTemplate(
      db,
      company.id,
      {
        name: "Company staging smoke",
        slug: "company-staging-smoke",
        tagline: "Smoke-test staging every morning.",
        category: "quality-ops",
        icon: "repeat",
        tags: ["qa"],
        recommendedRole: "qa",
        defaultSchedule: { frequency: "weekdays", hour: 8, minute: 0 },
        instructions: "Open {{staging_url}} and run the smoke checklist.",
        requiredConnections: [],
        optionalConnections: [],
        recommendedSkills: [],
        setupFields: [
          {
            key: "staging_url",
            label: "Staging URL",
            type: "text",
            required: true,
          },
        ],
      },
      "Weekdays at 8:00 AM",
      { userId: OWNER },
    );

    const offerRes = await request(agentApp)
      .post(`/api/issues/${issue.id}/routine-template-offers`)
      .send({
        templateRef: companyStagingTemplate.slug,
        reason: "Catch staging regressions before your team wakes up.",
      });
    expect(offerRes.status).toBe(201);
    const interactionId = offerRes.body.id as string;

    // Non-human cannot accept
    const agentAccept = await request(agentApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${interactionId}/accept`)
      .send({ setupValues: { staging_url: "https://staging.example.com" } });
    expect(agentAccept.status).toBe(403);

    // Accepting without required setup field fails with 422 and releases claim back to pending
    const invalidAccept = await request(boardApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${interactionId}/accept`)
      .send({});
    expect(invalidAccept.status).toBe(422);

    const [reopenedRow] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interactionId));
    expect(reopenedRow?.status).toBe("pending");

    // Board user accepts with inline Customize overrides
    const acceptRes = await request(boardApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${interactionId}/accept`)
      .send({
        title: "Morning Staging Smoke",
        timezone: "America/New_York",
        schedule: { frequency: "weekdays", hour: 7, minute: 0 },
        setupValues: { staging_url: "https://staging.paperclip.dev" },
        startPaused: true,
      });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body).toMatchObject({
      routine: {
        title: "Morning Staging Smoke",
        status: "paused",
        originKind: ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
        originId: companyStagingTemplate.key,
      },
      cadenceLabel: "Weekdays at 7:00 AM",
      timezone: "America/New_York",
      startPaused: true,
      interaction: {
        id: interactionId,
        status: "accepted",
        result: {
          version: 1,
          decision: "accepted",
          routineTitle: "Morning Staging Smoke",
          cadenceLabel: "Weekdays at 7:00 AM",
          timezone: "America/New_York",
          startPaused: true,
        },
      },
    });
    expect(acceptRes.body.triggerId).toBeTruthy();

    const routineId = acceptRes.body.routine.id as string;
    const [routineRow] = await db.select().from(routines).where(eq(routines.id, routineId));
    expect(routineRow?.description).toContain("https://staging.paperclip.dev");
    const [triggerRow] = await db
      .select()
      .from(routineTriggers)
      .where(eq(routineTriggers.id, acceptRes.body.triggerId));
    expect(triggerRow).toMatchObject({
      kind: "schedule",
      cronExpression: "0 7 * * 1-5",
      timezone: "America/New_York",
      enabled: true,
    });

    // Idempotent repeat accept returns same routine and creates no duplicate
    const repeatAccept = await request(boardApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${interactionId}/accept`)
      .send({});
    expect(repeatAccept.status).toBe(200);
    expect(repeatAccept.body.routine.id).toBe(routineId);
    expect(repeatAccept.body.triggerId).toBe(acceptRes.body.triggerId);
    expect(repeatAccept.body.interaction.status).toBe("accepted");

    const allCompanyRoutines = await db.select().from(routines).where(eq(routines.companyId, company.id));
    expect(allCompanyRoutines).toHaveLength(1);

    const installedActivity = await db
      .select()
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, company.id),
        eq(activityLog.action, "routine_template.installed"),
      ));
    expect(installedActivity).toHaveLength(1);
  });

  it("supports decline and undo-decline for human actors and blocks agents from declining", async () => {
    const { company, agent, issue } = await seedIssue();
    const agentApp = createApp(agentActor(company.id, agent.id));
    const boardApp = createApp(boardActor());

    const offerRes = await request(agentApp)
      .post(`/api/issues/${issue.id}/routine-template-offers`)
      .send({
        templateRef: "morning-open-loops",
        reason: "Start each weekday with an open-loops digest.",
      });
    expect(offerRes.status).toBe(201);
    const interactionId = offerRes.body.id as string;

    // Agent cannot decline or undo-decline
    const agentDecline = await request(agentApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${interactionId}/decline`)
      .send({ reason: "Nope" });
    expect(agentDecline.status).toBe(403);

    const agentUndo = await request(agentApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${interactionId}/undo-decline`)
      .send({});
    expect(agentUndo.status).toBe(403);

    // Board user declines
    const declineRes = await request(boardApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${interactionId}/decline`)
      .send({ reason: "Not right now" });
    expect(declineRes.status).toBe(200);
    expect(declineRes.body).toMatchObject({
      id: interactionId,
      status: "rejected",
      result: {
        version: 1,
        decision: "declined",
        reason: "Not right now",
      },
    });

    // Accepting a declined offer fails until undone
    const acceptDeclined = await request(boardApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${interactionId}/accept`)
      .send({});
    expect(acceptDeclined.status).toBe(409);

    // Board user clicks Undo -> reopens to pending
    const undoRes = await request(boardApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${interactionId}/undo-decline`)
      .send({});
    expect(undoRes.status).toBe(200);
    expect(undoRes.body).toMatchObject({
      id: interactionId,
      status: "pending",
      result: null,
    });

    // Now board user can accept the reopened offer
    const acceptAfterUndo = await request(boardApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${interactionId}/accept`)
      .send({});
    expect(acceptAfterUndo.status).toBe(200);
    expect(acceptAfterUndo.body.interaction.status).toBe("accepted");
    expect(acceptAfterUndo.body.routine.originKind).toBe(ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE);
  });

  it("hides cross-company issues behind 404", async () => {
    const companyA = await seedIssue();
    const companyB = await seedIssue();

    const crossOffer = await request(createApp(agentActor(companyB.company.id, companyB.agent.id)))
      .post(`/api/issues/${companyA.issue.id}/routine-template-offers`)
      .send({
        templateRef: "morning-open-loops",
        reason: "Cross-tenant probe",
      });
    expect(crossOffer.status).toBe(404);
  });

  it("does not create a duplicate routine on concurrent accepts or retried stranded accept claims", async () => {
    const { company, agent, project, issue } = await seedIssue();
    const agentApp = createApp(agentActor(company.id, agent.id));
    const boardApp = createApp(boardActor());

    // 1. Concurrent accepts serialize atomically and install exactly one routine
    const concurrentOffer = await request(agentApp)
      .post(`/api/issues/${issue.id}/routine-template-offers`)
      .send({
        templateRef: "morning-open-loops",
        reason: "Daily morning check-in.",
      });
    expect(concurrentOffer.status).toBe(201);
    const concurrentId = concurrentOffer.body.id as string;

    const [resA, resB] = await Promise.all([
      request(boardApp).post(`/api/issues/${issue.id}/routine-template-offers/${concurrentId}/accept`).send({}),
      request(boardApp).post(`/api/issues/${issue.id}/routine-template-offers/${concurrentId}/accept`).send({}),
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(resA.body.routine.id).toBe(resB.body.routine.id);

    const routinesAfterConcurrent = await db.select().from(routines).where(eq(routines.companyId, company.id));
    expect(routinesAfterConcurrent).toHaveLength(1);

    // 2. Retrying a stranded accept claim that already created a routine adopts it instead of installing a second copy
    const strandedOffer = await request(agentApp)
      .post(`/api/issues/${issue.id}/routine-template-offers`)
      .send({
        templateRef: "morning-open-loops",
        reason: "Morning open-loops summary.",
      });
    expect(strandedOffer.status).toBe(201);
    const strandedId = strandedOffer.body.id as string;

    // Simulate a legacy stranded claim where a routine + trigger exist and result lacks routineId
    const [existingRoutine] = await db
      .insert(routines)
      .values({
        companyId: company.id,
        projectId: project.id,
        title: "Morning open-loops briefing",
        description: "Summarize open loops.",
        assigneeAgentId: agent.id,
        priority: "medium",
        status: "active",
        concurrencyPolicy: "coalesce_if_active",
        catchUpPolicy: "skip_missed",
        responsibleUserId: OWNER,
        originKind: ROUTINE_ORIGIN_KIND_CATALOG_TEMPLATE,
        originId: "paperclipai/routines/morning-open-loops",
        createdByUserId: OWNER,
        updatedByUserId: OWNER,
      })
      .returning();
    const [existingTrigger] = await db
      .insert(routineTriggers)
      .values({
        companyId: company.id,
        routineId: existingRoutine!.id,
        kind: "schedule",
        label: "Daily at 6:00 AM",
        enabled: true,
        cronExpression: "0 6 * * *",
        timezone: "UTC",
        createdByUserId: OWNER,
        updatedByUserId: OWNER,
      })
      .returning();

    const strandedUpdatedAt = new Date(Date.now() - STRANDED_ACCEPT_CLAIM_MS - 5_000);
    await db
      .update(issueThreadInteractions)
      .set({
        status: "accepted",
        result: {
          version: 1,
          outcome: "accepted",
          decision: "accepted",
          pendingRoutineId: existingRoutine!.id,
        } as unknown as Record<string, unknown> as never,
        resolvedByUserId: OWNER,
        resolvedAt: strandedUpdatedAt,
        updatedAt: strandedUpdatedAt,
      })
      .where(eq(issueThreadInteractions.id, strandedId));

    const retryRes = await request(boardApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${strandedId}/accept`)
      .send({});
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.routine.id).toBe(existingRoutine!.id);
    expect(retryRes.body.triggerId).toBe(existingTrigger!.id);
    expect(retryRes.body.interaction.result.routineId).toBe(existingRoutine!.id);

    const routinesAfterRetry = await db.select().from(routines).where(eq(routines.companyId, company.id));
    expect(routinesAfterRetry).toHaveLength(2); // 1 from concurrent + 1 adopted from stranded (no duplicate!)
  });

  it("strips setupFields autoFillValue and clears sensitive fields on content deletion", () => {
    const scrubbed = scrubInteractionPayload(
      "recommend_routine_template",
      {
        version: 1,
        templateKey: "paperclipai/routines/hourly-pr-followup",
        templateSlug: "hourly-pr-followup",
        templateName: "Hourly PR follow-up",
        templateTagline: "Watch open PRs.",
        category: "engineering",
        icon: "git-pull-request",
        reason: "Private reason mentioning secret repo",
        recommendedTitle: "Secret PR Watcher",
        instructions: "Check PRs by secret-octocat",
        instructionTemplate: "Check PRs by {{github_author}}",
        sampleOutput: "Private sample output",
        schedule: { frequency: "hourly", minute: 0 },
        cadenceLabel: "Every hour",
        timezone: "UTC",
        assigneeAgentName: "Secret Agent",
        projectName: "Secret Project",
        requiredConnections: ["github"],
        optionalConnections: [],
        recommendedSkills: [],
        setupFields: [
          {
            key: "github_author",
            label: "GitHub author",
            type: "text",
            required: true,
            autoFillFrom: "connection.github.login",
            autoFillValue: "secret-octocat",
          },
          {
            key: "merge_mode",
            label: "Merge mode",
            type: "select",
            default: "auto_merge",
          },
        ],
        setupValues: { github_author: "secret-octocat", merge_mode: "auto_merge" },
      },
      "2026-12-24T00:00:00.000Z",
    );

    expect(scrubbed.setupValues).toEqual({});
    expect(scrubbed.instructionTemplate).toBeNull();
    expect(scrubbed.sampleOutput).toBeNull();
    expect(scrubbed.reason).not.toContain("secret");
    expect(scrubbed.instructions).not.toContain("secret-octocat");
    expect(scrubbed.setupFields).toEqual([
      {
        key: "github_author",
        label: "GitHub author",
        type: "text",
        required: true,
        autoFillFrom: "connection.github.login",
      },
      {
        key: "merge_mode",
        label: "Merge mode",
        type: "select",
        default: "auto_merge",
      },
    ]);
    expect(JSON.stringify(scrubbed)).not.toContain("secret-octocat");
    expect(recommendRoutineTemplatePayloadSchema.safeParse(scrubbed).success).toBe(true);
  });

  it("enforces project:read on createOffer and does not leak private routine titles on idempotent accept retry", async () => {
    const { company, agent, issue } = await seedIssue();
    const OTHER_MEMBER = "other-member-offers";

    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: OTHER_MEMBER,
      status: "active",
      membershipRole: "member",
    });

    const [privateProject] = await db
      .insert(projects)
      .values({
        companyId: company.id,
        name: "Top Secret M&A Project",
        visibility: "private",
      })
      .returning();

    const otherMemberApp = createApp({
      type: "board",
      userId: OTHER_MEMBER,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [company.id],
    });
    const ownerSessionApp = createApp({
      type: "board",
      userId: OWNER,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [company.id],
    });

    // Explicit inaccessible private projectId must be rejected as 404 (concealed, no name leak)
    const privateProjOffer = await request(otherMemberApp)
      .post(`/api/issues/${issue.id}/routine-template-offers`)
      .send({
        templateRef: "morning-open-loops",
        reason: "Trying to attach a private project",
        projectId: privateProject!.id,
      });
    expect(privateProjOffer.status).toBe(404);
    expect(JSON.stringify(privateProjOffer.body)).not.toContain("Top Secret M&A Project");

    // Create and accept an offer as OWNER, then make the resulting routine private and rename it
    const offerRes = await request(createApp(agentActor(company.id, agent.id)))
      .post(`/api/issues/${issue.id}/routine-template-offers`)
      .send({
        templateRef: "morning-open-loops",
        reason: "Daily open loops briefing.",
      });
    expect(offerRes.status).toBe(201);
    const offerId = offerRes.body.id as string;

    const firstAccept = await request(ownerSessionApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${offerId}/accept`)
      .send({});
    expect(firstAccept.status).toBe(200);
    const installedRoutineId = firstAccept.body.routine.id as string;
    const originalTitle = firstAccept.body.routine.title as string;

    await db
      .update(routines)
      .set({
        visibility: "private",
        title: "Confidential Executive Board Prep",
      })
      .where(eq(routines.id, installedRoutineId));

    // Retrying accept as a member who cannot access the privatized routine must fall back to stored receipt
    const memberRetry = await request(otherMemberApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${offerId}/accept`)
      .send({});
    expect(memberRetry.status).toBe(200);
    expect(memberRetry.body.routine.id).toBe(installedRoutineId);
    expect(memberRetry.body.routine.title).toBe(originalTitle);
    expect(memberRetry.body.routine.title).not.toContain("Confidential Executive Board Prep");
  });

  it("renders placeholders inside customized recommendation instructions when accepting", async () => {
    const { company, agent, issue } = await seedIssue();
    const agentApp = createApp(agentActor(company.id, agent.id));
    const boardApp = createApp(boardActor());

    const offerRes = await request(agentApp)
      .post(`/api/issues/${issue.id}/routine-template-offers`)
      .send({
        templateRef: "hourly-pr-followup",
        reason: "Watch your PRs with custom rules.",
        customizedInstructions: "Check open PRs by `{{github_author}}` using policy `{{merge_mode}}`.",
        setupValues: {
          github_author: "dotta",
          merge_mode: "auto_merge",
        },
      });
    expect(offerRes.status).toBe(201);
    const offerId = offerRes.body.id as string;

    const acceptRes = await request(boardApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${offerId}/accept`)
      .send({
        setupValues: {
          github_author: "octocat",
          merge_mode: "notify_only",
        },
      });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.triggerId).toBeTruthy();

    const [installedRoutine] = await db
      .select()
      .from(routines)
      .where(eq(routines.id, acceptRes.body.routine.id));
    expect(installedRoutine?.description).toBe("Check open PRs by `octocat` using policy `notify_only`.");
    expect(installedRoutine?.description).not.toContain("{{");
  });

  it("preserves explicit empty setup field overrides and rejects missing required values instead of restoring old values", async () => {
    const { company, agent, issue } = await seedIssue();
    const agentApp = createApp(agentActor(company.id, agent.id));
    const boardApp = createApp(boardActor());

    const companyPrTemplate = await insertCompanyRoutineTemplate(
      db,
      company.id,
      {
        name: "Company PR follow-up",
        slug: "company-pr-followup",
        tagline: "Track open PRs by author.",
        category: "engineering",
        icon: "git-pull-request",
        tags: ["github"],
        recommendedRole: "engineer",
        defaultSchedule: { frequency: "hourly", minute: 0 },
        instructions: "Check open PRs by {{github_author}} ({{merge_mode}}).",
        requiredConnections: [],
        optionalConnections: [],
        recommendedSkills: [],
        setupFields: [
          { key: "github_author", label: "GitHub author", type: "text", required: true },
          {
            key: "merge_mode",
            label: "Merge mode",
            type: "select",
            required: true,
            default: "auto_merge",
            options: [
              { value: "auto_merge", label: "Auto-merge" },
              { value: "ask_first", label: "Ask first" },
            ],
          },
        ],
      },
      "Every hour",
      { userId: OWNER },
    );

    // Standard (non-customized) offer pre-filled with github_author
    const standardOfferRes = await request(agentApp)
      .post(`/api/issues/${issue.id}/routine-template-offers`)
      .send({
        templateRef: companyPrTemplate.slug,
        reason: "Stay on top of PRs.",
        setupValues: {
          github_author: "dotta",
          merge_mode: "auto_merge",
        },
      });
    expect(standardOfferRes.status).toBe(201);
    const standardOfferId = standardOfferRes.body.id as string;

    const clearedStandardAccept = await request(boardApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${standardOfferId}/accept`)
      .send({
        setupValues: {
          github_author: "   ",
        },
      });
    expect(clearedStandardAccept.status).toBe(422);
    expect(clearedStandardAccept.body.details?.missingFields).toContain("github_author");

    const [stillPendingStandard] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, standardOfferId));
    expect(stillPendingStandard?.status).toBe("pending");

    // Customized offer pre-filled with github_author + merge_mode (on a separate issue so pending-template dedupe doesn't reuse the standard offer)
    const customSeed = await seedIssue();
    const customCompanyPrTemplate = await insertCompanyRoutineTemplate(
      db,
      customSeed.company.id,
      {
        name: "Company PR follow-up",
        slug: "company-pr-followup",
        tagline: "Track open PRs by author.",
        category: "engineering",
        icon: "git-pull-request",
        tags: ["github"],
        recommendedRole: "engineer",
        defaultSchedule: { frequency: "hourly", minute: 0 },
        instructions: "Check open PRs by {{github_author}} ({{merge_mode}}).",
        requiredConnections: [],
        optionalConnections: [],
        recommendedSkills: [],
        setupFields: [
          { key: "github_author", label: "GitHub author", type: "text", required: true },
          {
            key: "merge_mode",
            label: "Merge mode",
            type: "select",
            required: true,
            default: "auto_merge",
            options: [
              { value: "auto_merge", label: "Auto-merge" },
              { value: "ask_first", label: "Ask first" },
            ],
          },
        ],
      },
      "Every hour",
      { userId: OWNER },
    );
    const customAgentApp = createApp(agentActor(customSeed.company.id, customSeed.agent.id));
    const customOfferRes = await request(customAgentApp)
      .post(`/api/issues/${customSeed.issue.id}/routine-template-offers`)
      .send({
        templateRef: customCompanyPrTemplate.slug,
        reason: "Custom PR follow-up.",
        customizedInstructions: "Watch PRs by {{github_author}} ({{merge_mode}}).",
        setupValues: {
          github_author: "dotta",
          merge_mode: "auto_merge",
        },
        idempotencyKey: "custom-cleared-field-test",
      });
    expect(customOfferRes.status).toBe(201);
    const customOfferId = customOfferRes.body.id as string;

    const clearedCustomAccept = await request(boardApp)
      .post(`/api/issues/${customSeed.issue.id}/routine-template-offers/${customOfferId}/accept`)
      .send({
        setupValues: {
          github_author: "",
          merge_mode: "",
        },
      });
    expect(clearedCustomAccept.status).toBe(422);
    expect(clearedCustomAccept.body.details?.missingFields).toEqual(
      expect.arrayContaining(["github_author", "merge_mode"]),
    );
  });

  it("preserves saved instructions and setup choices when accepting an older bundled-template offer created before setupFields were removed", async () => {
    const { company, agent, project, issue } = await seedIssue();
    const boardApp = createApp(boardActor());

    // Simulate a pending normal (non-customized) offer saved before hourly-pr-followup removed setupFields
    const { interaction } = await issueThreadInteractionService(db).createRoutineTemplateOfferInteraction(
      issue,
      {
        payload: {
          version: 1,
          templateKey: "paperclipai/routines/hourly-pr-followup",
          templateSlug: "hourly-pr-followup",
          templateName: "Hourly PR follow-up",
          templateTagline: "Watch open PRs.",
          category: "engineering",
          icon: "git-pull-request",
          reason: "Follow your PRs with approval before merging.",
          recommendedTitle: "Hourly PR follow-up",
          instructions: "Check open PRs by octocat with merge policy ask_first.",
          instructionTemplate: "Check open PRs by {{github_author}} with merge policy {{merge_mode}}.",
          sampleOutput: null,
          schedule: { frequency: "hourly", minute: 0 },
          cadenceLabel: "Every hour",
          timezone: "UTC",
          assigneeAgentId: agent.id,
          assigneeAgentName: agent.name,
          projectId: project.id,
          projectName: project.name,
          requiredConnections: ["github"],
          optionalConnections: [],
          recommendedSkills: [],
          setupFields: [
            { key: "github_author", label: "GitHub author", type: "text", required: true },
            {
              key: "merge_mode",
              label: "Merge mode",
              type: "select",
              default: "auto_merge",
              options: [
                { value: "auto_merge", label: "Auto-merge" },
                { value: "ask_first", label: "Ask first" },
              ],
            },
          ],
          setupValues: {
            github_author: "octocat",
            merge_mode: "ask_first",
          },
          customized: false,
        },
        title: 'Install "Hourly PR follow-up"?',
        summary: "Every hour",
        createdByAgentId: agent.id,
        createdByUserId: null,
        sourceRunId: null,
        idempotencyKey: "legacy-offer-preserve-choices",
      },
    );

    const acceptRes = await request(boardApp)
      .post(`/api/issues/${issue.id}/routine-template-offers/${interaction.id}/accept`)
      .send({});
    expect(acceptRes.status).toBe(200);

    const [installedRoutine] = await db
      .select()
      .from(routines)
      .where(eq(routines.id, acceptRes.body.routine.id));
    expect(installedRoutine?.description).toBe("Check open PRs by octocat with merge policy ask_first.");
  });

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
