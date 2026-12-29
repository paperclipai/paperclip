import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { companyMemberships, createDb, dotAgentBindings, instanceUserRoles } from "@paperclipai/db";
import { accessService } from "../services/access.js";
import { authorizeExternalBotBinding, authorizeExternalBotOperator } from "../services/external-bot-authority.js";
import { type GrokRoutineWake } from "../services/grok-bot/webhook.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { grokRoutineFixture } from "./helpers/grok-routine-fixture.js";

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
let db: ReturnType<typeof createDb>;

beforeAll(async () => {
  database = await startEmbeddedPostgresTestDatabase("paperclip-external-bot-authority-");
  db = createDb(database.connectionString);
  vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "enforce");
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));
  await instanceSettingsService(db).updateExperimental({ enablePublicMcp: true, enableNativeRunner: true, enableGrokBot: true });
}, 120_000);

afterAll(async () => {
  try {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  } finally {
    vi.unstubAllEnvs();
  }
});

const fixture = () => grokRoutineFixture(db);

describe("live external bot authority", () => {
  it("bounds the database work for a live Grok binding and checks revocation on the next call", async () => {
    const f = await fixture();
    const { company, agent, pairing, principal, service } = f;
    const verification = await service.reserve({ companyId: company.id, agentId: agent.id,
      bindingId: pairing.bindingId, sourceEventId: randomUUID(), kind: "verify" });
    const { challenge } = verification.payload as GrokRoutineWake & { challenge: string };
    await service.send(company.id, agent.id, verification.id);
    await service.acknowledge(principal, { correlationId: verification.id, bindingId: pairing.bindingId,
      bindingGeneration: verification.bindingGeneration, challenge });
    const client = createDb(database!.connectionString);
    const meter = meterDatabaseStatements(client, database!.connectionString);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const authorize = () => authorizeExternalBotBinding(client, f.principal, { provider: "grok_bot" });
      await expect(authorize()).resolves.toMatchObject({ id: f.pairing.bindingId });
      const before = meter.read();
      await expect(authorize()).resolves.toMatchObject({ id: f.pairing.bindingId });
      const after = meter.read();
      expect(after.statements - before.statements).toBe(1);
      expect(after.waits - before.waits).toBe(1);
      await accessService(db).setPrincipalPermission(f.company.id, "user", f.config.operatorId, "agents:create", false, f.config.operatorId);
      await expect(authorize()).rejects.toMatchObject({ status: 403 });
    } finally {
      vi.useRealTimers();
      meter.uninstall();
      await client.$client.end({ timeout: 1 });
    }
  });

  it("checks the current operator separately when the grant belongs to another user", async () => {
    const f = await fixture();
    const other = await fixture();
    const userId = other.config.operatorId;
    const companyId = f.company.id;
    const authorize = () => authorizeExternalBotBinding(db, f.principal, { requireReady: false });
    await db.update(dotAgentBindings).set({ operatorId: userId }).where(eq(dotAgentBindings.id, f.pairing.bindingId));
    await expect(authorize()).rejects.toMatchObject({ status: 403 });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "member" });
    await expect(authorize()).rejects.toMatchObject({ status: 403 });
    await accessService(db).setPrincipalPermission(companyId, "user", userId, "agents:create", true, userId, { projectId: randomUUID() });
    await expect(authorize()).rejects.toMatchObject({ status: 403 });
    await accessService(db).setPrincipalPermission(companyId, "user", userId, "agents:create", true, userId, null);
    await expect(authorize()).resolves.toMatchObject({ operatorId: userId });
    await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(and(
      eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, f.config.operatorId)));
    await expect(authorize()).rejects.toMatchObject({ status: 409 });
  });

  it("checks current administrator status without bypassing the operator membership requirement", async () => {
    const f = await fixture();
    const userId = f.config.operatorId;
    const authorize = () => authorizeExternalBotOperator(db, f.company.id, userId);
    await accessService(db).setPrincipalPermission(f.company.id, "user", userId, "agents:create", false, userId);
    await db.insert(instanceUserRoles).values({ userId, role: "instance_admin" });
    await authorize();
    await db.delete(instanceUserRoles).where(eq(instanceUserRoles.userId, userId));
    await expect(authorize()).rejects.toMatchObject({ status: 403 });
    await db.insert(instanceUserRoles).values({ userId, role: "instance_admin" });
    await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(and(
      eq(companyMemberships.companyId, f.company.id), eq(companyMemberships.principalId, userId)));
    await expect(authorize()).rejects.toMatchObject({ status: 403 });
  });
});
