import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { getSecretProvider } from "../secrets/provider-registry.js";
import { setIssueTitle } from "../services/issue-title.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { startRecoveryPostgres } from "./helpers/recovery-postgres.js";

describe("task titles never hold registered secrets", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: Db;
  const previousMasterKey = process.env.PAPERCLIP_SECRETS_MASTER_KEY;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("task-title-secrets-");
    db = createDb(temporary.connectionString);
    process.env.PAPERCLIP_SECRETS_MASTER_KEY = randomBytes(32).toString("base64");
  }, 120_000);

  afterAll(async () => {
    if (previousMasterKey === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY = previousMasterKey;
    await temporary?.cleanup();
  });

  async function fixture(runCount: number) {
    const companyId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Title secrets", issuePrefix: `TS${companyId.slice(0, 6)}` });
    const [agent] = await db.insert(agents).values({ companyId, name: "Title fixture", adapterType: "process" }).returning();
    await db.insert(issues).values({ id: issueId, companyId, title: "Original title", assigneeAgentId: agent.id });
    const runs = await db.insert(heartbeatRuns).values(Array.from({ length: runCount }, (_, index) => ({
      companyId, agentId: agent.id, scopeKind: "issue" as const, issueId,
      status: index === 0 ? "running" as const : "succeeded" as const,
      contextSnapshot: index % 2 === 0 ? { issueId } : { paperclipIssue: { id: issueId } },
    }))).returning();
    return { companyId, issueId, agentId: agent.id, run: runs[0]! };
  }

  it("removes secrets from any run of a task with a long history when an agent sets the title", async () => {
    const { companyId, issueId, agentId, run } = await fixture(600);
    const registry = createRunSecretRedactionRegistry(db);
    const secrets = Array.from({ length: 40 }, (_, index) => `history-secret-value-${index}-${randomUUID()}`);
    // Spread registered secrets across older runs, beyond the old 128-run alert budget.
    const runs = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.issueId, issueId));
    for (const [index, secret] of secrets.entries()) await registry.register(companyId, runs[(index * 13) % runs.length]!.id, secret);
    const resolve = vi.spyOn(getSecretProvider("local_encrypted"), "resolveVersion");
    try {
      const started = Date.now();
      const { result } = await db.transaction(tx => setIssueTitle(tx as unknown as Db, companyId, issueId,
        { title: `Rotate ${secrets[39]} and ${secrets[0]}`, onlyIfProvisional: false, idempotencyKey: "title-1" },
        { actorType: "agent", actorId: agentId, agentId, runId: run.id }));
      expect(result.title).toBe(`Rotate ${REDACTED_EVENT_VALUE} and ${REDACTED_EVENT_VALUE}`);
      // Each distinct registered value is decrypted about once per write (the
      // writing run's own registry is read separately from the task history).
      expect(resolve.mock.calls.length).toBeGreaterThanOrEqual(secrets.length);
      expect(resolve.mock.calls.length).toBeLessThanOrEqual(secrets.length + 1);
      expect(Date.now() - started).toBeLessThan(10_000);
      const [saved] = await db.select({ title: issues.title }).from(issues).where(eq(issues.id, issueId));
      expect(saved.title).toBe(result.title);

      // An identical retry replays its receipt without another secret lookup,
      // and the receipt keeps no plain-text copy of the requested title.
      resolve.mockClear();
      const replay = await db.transaction(tx => setIssueTitle(tx as unknown as Db, companyId, issueId,
        { title: `Rotate ${secrets[39]} and ${secrets[0]}`, onlyIfProvisional: false, idempotencyKey: "title-1" },
        { actorType: "agent", actorId: agentId, agentId, runId: run.id }));
      expect(replay.result).toEqual(result);
      expect(resolve).not.toHaveBeenCalled();
      const [runRow] = await db.select({ resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
      expect(JSON.stringify(runRow.resultJson)).not.toContain(secrets[0]);
    } finally {
      resolve.mockRestore();
    }
  }, 60_000);

  it("refuses the title write when the secret store cannot be read", async () => {
    const { companyId, issueId, agentId, run } = await fixture(3);
    await createRunSecretRedactionRegistry(db).register(companyId, run.id, `unreadable-secret-${randomUUID()}`);
    const resolve = vi.spyOn(getSecretProvider("local_encrypted"), "resolveVersion").mockRejectedValue(new Error("secret store unavailable"));
    try {
      await expect(db.transaction(tx => setIssueTitle(tx as unknown as Db, companyId, issueId,
        { title: "New title", onlyIfProvisional: false },
        { actorType: "agent", actorId: agentId, agentId, runId: run.id }))).rejects.toThrow("secret store unavailable");
      const [saved] = await db.select({ title: issues.title }).from(issues).where(eq(issues.id, issueId));
      expect(saved.title).toBe("Original title");
    } finally {
      resolve.mockRestore();
    }
  });

  it("removes a secret registered after the title was saved", async () => {
    const { companyId, issueId, run } = await fixture(2);
    const secret = `late-registered-secret-${randomUUID()}`;
    await db.update(issues).set({ title: `Deploy with ${secret}` }).where(eq(issues.id, issueId));
    const registry = createRunSecretRedactionRegistry(db);
    await registry.register(companyId, run.id, secret);
    const [saved] = await db.select({ title: issues.title }).from(issues).where(eq(issues.id, issueId));
    expect(saved.title).toBe(`Deploy with ${REDACTED_EVENT_VALUE}`);
    // A repeat registration is harmless and still leaves the title clean.
    await registry.register(companyId, run.id, secret);
    const [again] = await db.select({ title: issues.title }).from(issues).where(eq(issues.id, issueId));
    expect(again.title).toBe(`Deploy with ${REDACTED_EVENT_VALUE}`);
  });
});
