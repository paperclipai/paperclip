import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
  principalPermissionGrants,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  agentInstructionsChangeTargetKey,
  changeConsentGateService,
  skillChangeTargetKey,
} from "../services/change-consent-gate.js";
import { resolveManagedInstructionsRoot } from "../services/agent-instructions.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("changeConsentGateService", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-reflection-coach-gate-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(issueThreadInteractions);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(authUsers);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedGateFixture() {
    const companyId = randomUUID();
    const coachId = randomUUID();
    const sourceRunId = randomUUID();
    const proposalIssueId = randomUUID();
    const skillId = randomUUID();
    const targetKey = skillChangeTargetKey(skillId);

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      defaultResponsibleUserId: "board-user",
    });
    await db.insert(agents).values({
      id: coachId,
      companyId,
      name: "Reflection Coach",
      role: "general",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: { canCreateSkills: true },
    });
    await db.insert(heartbeatRuns).values({
      id: sourceRunId,
      companyId,
      agentId: coachId,
      status: "succeeded",
    });
    await db.insert(issues).values({
      id: proposalIssueId,
      companyId,
      title: "Review Reflection Coach proposal",
      status: "in_review",
      priority: "medium",
      identifier: "PAP-1",
      issueNumber: 1,
      createdByAgentId: coachId,
    });

    return { companyId, coachId, sourceRunId, proposalIssueId, skillId, targetKey };
  }

  it("rejects Reflection Coach skill mutation without an accepted bound interaction", async () => {
    const { companyId, coachId, targetKey } = await seedGateFixture();

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId: randomUUID(),
      targetKeys: [targetKey],
    })).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_mutation_gate_required" },
    });
  });

  it("rejects accepted interactions from the same run as the apply mutation", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId, targetKey } = await seedGateFixture();
    await db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId: proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: coachId,
      payload: {
        version: 1,
        prompt: "Apply this Reflection Coach skill diff?",
        detailsMarkdown: "```diff\n+Tighten the workflow.\n```",
        target: { type: "custom", key: targetKey, revisionId: "proposal-v1" },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId: sourceRunId,
      targetKeys: [targetKey],
    })).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_mutation_gate_required" },
    });
  });

  it("allows a previous-run accepted interaction with a displayed diff for the bound target", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId, targetKey } = await seedGateFixture();
    const interactionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId: proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: coachId,
      payload: {
        version: 1,
        prompt: "Apply this Reflection Coach skill diff?",
        detailsMarkdown: "```diff\n+Tighten the workflow.\n```",
        target: { type: "custom", key: targetKey, revisionId: "proposal-v1" },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });
    const actorRunId = randomUUID();

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId,
      targetKeys: [targetKey],
    })).resolves.toBe(true);

    const [stored] = await db
      .select({ result: issueThreadInteractions.result })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interactionId));

    expect(stored?.result).toMatchObject({
      consumedByRunId: actorRunId,
      outcome: "accepted",
      version: 1,
    });
    expect((stored?.result as { consumedAt?: unknown } | undefined)?.consumedAt).toEqual(expect.any(String));
  });

  it("rejects reusing an accepted interaction after it is consumed by a mutation", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId, targetKey } = await seedGateFixture();
    await db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId: proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: coachId,
      payload: {
        version: 1,
        prompt: "Apply this Reflection Coach skill diff?",
        detailsMarkdown: "```diff\n+Tighten the workflow.\n```",
        target: { type: "custom", key: targetKey, revisionId: "proposal-v1" },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId: randomUUID(),
      targetKeys: [targetKey],
    })).resolves.toBe(true);

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId: randomUUID(),
      targetKeys: [targetKey],
    })).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_mutation_gate_required" },
    });
  });

  it("lets a reservation preview consent, the write spend it once, and a replay preview it again", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId, targetKey } = await seedGateFixture();
    const interactionId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: interactionId,
      companyId,
      issueId: proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: coachId,
      payload: {
        version: 1,
        prompt: "Apply this Reflection Coach skill diff?",
        detailsMarkdown: "```diff\n+Tighten the workflow.\n```",
        target: { type: "custom", key: targetKey, revisionId: "proposal-v1" },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });
    const actorRunId = randomUUID();
    const gate = changeConsentGateService(db);
    const input = { companyId, actorAgentId: coachId, actorRunId, targetKeys: [targetKey] };

    // The reservation step authorizes first and must not spend the consent,
    // or the write it precedes finds nothing left to spend.
    await expect(gate.assertConsented({ ...input, mode: "preview" })).resolves.toBe(true);
    const [previewed] = await db
      .select({ result: issueThreadInteractions.result })
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interactionId));
    expect(previewed?.result).not.toHaveProperty("consumedByRunId");

    await expect(gate.assertConsented(input)).resolves.toBe(true);

    // Replaying that write's receipt previews the consent this run spent.
    await expect(gate.assertConsented({ ...input, mode: "preview" })).resolves.toBe(true);
    // A second write in the same run, and any use by another run, still fail.
    await expect(gate.assertConsented(input)).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_mutation_gate_required" },
    });
    await expect(gate.assertConsented({ ...input, actorRunId: randomUUID(), mode: "preview" })).rejects.toMatchObject({
      status: 403,
      details: { code: "reflection_coach_mutation_gate_required" },
    });
  });


  it("spends accepted instruction consent once through the runner write, replay, and second write", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runner-consent-"));
    const previousHome = process.env.PAPERCLIP_HOME;
    process.env.PAPERCLIP_HOME = home;
    try {
      const companyId = randomUUID(), coachId = randomUUID(), userId = randomUUID();
      const sourceRunId = randomUUID(), applyRunId = randomUUID();
      const proposalIssueId = randomUUID(), applyIssueId = randomUUID();
      const root = resolveManagedInstructionsRoot({ companyId, id: coachId, name: "Reflection Coach", adapterConfig: {} });
      await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "PAP", defaultResponsibleUserId: userId });
      await db.insert(authUsers).values({ id: userId, name: "Board", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
      await db.insert(agents).values({ id: coachId, companyId, name: "Reflection Coach", role: "general", status: "active",
        adapterType: "paperclip_runner",
        adapterConfig: { instructionsBundleMode: "managed", instructionsRootPath: root, instructionsEntryFile: "AGENTS.md" },
        runtimeConfig: {}, permissions: {} });
      await db.insert(companyMemberships).values([
        { companyId, principalType: "user", principalId: userId, membershipRole: "operator", status: "active" },
        { companyId, principalType: "agent", principalId: coachId, membershipRole: "member", status: "active" },
      ]);
      await db.insert(principalPermissionGrants).values([
        { companyId, principalType: "user", principalId: userId, permissionKey: "agents:configure", scope: { agentIds: [coachId] } },
        { companyId, principalType: "agent", principalId: coachId, permissionKey: "agents:suggest-changes" },
      ]);
      await db.insert(heartbeatRuns).values([
        { id: sourceRunId, companyId, agentId: coachId, status: "succeeded", responsibleUserId: userId },
        { id: applyRunId, companyId, agentId: coachId, status: "running", runtimeMode: "native",
          nativeIssueId: applyIssueId, responsibleUserId: userId, invocationSource: "assignment",
          contextSnapshot: { issueId: applyIssueId } },
      ]);
      await db.insert(issues).values([
        { id: proposalIssueId, companyId, title: "Review proposal", status: "in_review", priority: "medium",
          identifier: "PAP-1", issueNumber: 1, createdByAgentId: coachId },
        { id: applyIssueId, companyId, title: "Apply proposal", status: "in_progress", priority: "medium",
          identifier: "PAP-2", issueNumber: 2, assigneeAgentId: coachId, executionRunId: applyRunId },
      ]);
      await db.insert(issueThreadInteractions).values({
        id: randomUUID(), companyId, issueId: proposalIssueId, kind: "request_confirmation", status: "accepted",
        continuationPolicy: "wake_assignee_on_accept", sourceRunId, createdByAgentId: coachId,
        payload: { version: 1, prompt: "Apply this instruction diff?",
          detailsMarkdown: "```diff\n+Tighten the workflow.\n```",
          target: { type: "custom", key: agentInstructionsChangeTargetKey(coachId), revisionId: "proposal-v1" } },
        result: { version: 1, outcome: "accepted" }, resolvedByUserId: userId, resolvedAt: new Date(),
      });
      await fs.mkdir(root, { recursive: true });
      await fs.writeFile(path.join(root, "AGENTS.md"), "# Coach\nOriginal.\n");

      const authority = new PaperclipRunnerToolAuthority(db, { companyId, agentId: coachId, issueId: applyIssueId, runId: applyRunId });
      const before = await authority.execute({ tool: "read_agent_instructions", callId: randomUUID(), arguments: {} }) as { revision?: { id?: string } };
      const call = { tool: "update_agent_instructions", callId: randomUUID(),
        arguments: { entryFile: "AGENTS.md", content: "# Coach\nTighten the workflow.\n", baseRevisionId: before.revision?.id ?? null } };
      const first = await authority.execute(call) as { content?: string; revision?: { id?: string } };
      expect(first.content).toContain("Tighten the workflow");
      // Replay returns the saved receipt without spending consent or writing again.
      await expect(authority.execute(call)).resolves.toMatchObject({ revision: { id: first.revision?.id } });
      expect(await fs.readFile(path.join(root, "AGENTS.md"), "utf8")).toContain("Tighten the workflow");
      // A new write cannot reuse the spent confirmation.
      await expect(authority.execute({ ...call, callId: randomUUID(),
        arguments: { ...call.arguments, content: "# Coach\nSecond write.\n", baseRevisionId: first.revision?.id ?? null } }))
        .rejects.toMatchObject({ status: 403, details: { code: "reflection_coach_mutation_gate_required" } });
      expect(await fs.readFile(path.join(root, "AGENTS.md"), "utf8")).not.toContain("Second write");
    } finally {
      if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = previousHome;
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it("allows legacy Reflection Coach target keys for durable accepted interactions", async () => {
    const { companyId, coachId, sourceRunId, proposalIssueId, skillId, targetKey } = await seedGateFixture();
    await db.insert(issueThreadInteractions).values({
      id: randomUUID(),
      companyId,
      issueId: proposalIssueId,
      kind: "request_confirmation",
      status: "accepted",
      continuationPolicy: "wake_assignee_on_accept",
      sourceRunId,
      createdByAgentId: coachId,
      payload: {
        version: 1,
        prompt: "Apply this Reflection Coach skill diff?",
        detailsMarkdown: "```diff\n+Tighten the workflow.\n```",
        target: { type: "custom", key: `reflection-coach:company-skill:${skillId}`, revisionId: "proposal-v1" },
      },
      result: { version: 1, outcome: "accepted" },
      resolvedByUserId: "board-user",
      resolvedAt: new Date(),
    });

    await expect(changeConsentGateService(db).assertConsented({
      companyId,
      actorAgentId: coachId,
      actorRunId: randomUUID(),
      targetKeys: [targetKey],
    })).resolves.toBe(true);
  });
});
