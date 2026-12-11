import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issueComments } from "@paperclipai/db";
import { hydrateFreshSessionHandoff, selectInitialCommunicationGuidance } from "@paperclipai/adapter-utils/server-utils";
import { recoveryPostgresSupport as support, startRecoveryPostgres } from "./helpers/recovery-postgres.js";
import { issueService } from "../services/issues.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createNativeSessionHandoffLoader } from "../services/native-runtime/native-session-handoff.js";

(support.supported ? describe : describe.skip)("fresh session handoff setting", () => {
  let database: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startRecoveryPostgres("paperclip-fresh-handoff-setting-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  async function wakePromptGuidance() {
    const prefix = `FH${randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    const [company] = await db.insert(companies).values({ name: "Handoff", issuePrefix: prefix, issueCounter: 0 }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company.id, name: "Worker", role: "general", status: "active", adapterType: "process",
      adapterConfig: {}, runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
    }).returning();
    const issue = await issueService(db).create(company.id, { title: "Task", assigneeAgentId: agent.id, status: "todo" });
    await db.insert(issueComments).values({ companyId: company.id, issueId: issue.id, body: "Please do the task", createdAt: new Date(1_000) });
    const context: Record<string, unknown> = { paperclipTaskCommunicationGuidance: "COMMUNICATION GUIDANCE" };
    await hydrateFreshSessionHandoff({
      context,
      getFreshSessionHandoff: createNativeSessionHandoffLoader({
        db, companyId: company.id, issueId: issue.id, agentId: agent.id, before: new Date(),
      }),
    });
    return selectInitialCommunicationGuidance(context);
  }

  it("leaves the handoff block out of a fresh wake prompt by default", async () => {
    const guidance = await wakePromptGuidance();
    expect(guidance).toContain("COMMUNICATION GUIDANCE");
    expect(guidance).not.toContain("## Fresh session handoff");
  });

  it("puts the handoff block back when the instance setting is on", async () => {
    await instanceSettingsService(db).updateExperimental({ enableFreshSessionHandoff: true });
    try {
      const guidance = await wakePromptGuidance();
      expect(guidance).toContain("## Fresh session handoff");
      expect(guidance).toContain("Please do the task");
    } finally {
      await instanceSettingsService(db).updateExperimental({ enableFreshSessionHandoff: false });
    }
  });
});
