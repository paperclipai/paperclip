import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, connectionGrants, createDb, toolConnections, toolInvocations } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { SUPPORT_SESSION_GOOGLE_DATA_CODE, withoutGoogleActivityDetailsForSupportSession } from "../services/cloud-support-session.js";
import { connectManagedGmail, deleteManagedGoogleTestRows } from "./helpers/managed-google-connection.js";

vi.mock("../services/google-sign-in-availability.js", () => ({ paperclipGoogleSignInAvailable: () => true }));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const supportSession = { source: "cloud_tenant" as const, supportSession: true };

describeEmbeddedPostgres("a Paperclip support session and the owner's Google Workspace connections", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-support-session-google-");
    db = createDb(tempDb.connectionString, { maxConnections: 4 });
    await instanceSettingsService(db).updateExperimental({ enableGoogleWorkspaceConnector: true });
  }, 20_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await deleteManagedGoogleTestRows(db);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("refuses the connection's details, grants and grant changes", async () => {
    const fixture = await connectManagedGmail(db, "user", supportSession);
    const reads = [
      `/api/tool-connections/${fixture.connectionId}`,
      `/api/tool-connections/${fixture.connectionId}/grants`,
      `/api/tool-connections/${fixture.connectionId}/activity`,
    ];
    for (const path of reads) {
      const response = await request(fixture.app).get(path);
      expect(response.status, path).toBe(403);
      expect(response.body.code, path).toBe(SUPPORT_SESSION_GOOGLE_DATA_CODE);
    }
    const revoke = await request(fixture.app).delete(`/api/tool-connections/${fixture.connectionId}/grants/${fixture.grant.id}`);
    expect(revoke.status).toBe(403);
    expect(revoke.body.code).toBe(SUPPORT_SESSION_GOOGLE_DATA_CODE);
    expect(fixture.connector.revoke).not.toHaveBeenCalled();
    const [grant] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, fixture.grant.id));
    expect(grant?.revokedAt ?? null).toBeNull();
    const remove = await request(fixture.app).delete(`/api/tool-connections/${fixture.connectionId}`);
    expect(remove.status).toBe(403);
  });

  it("refuses starting a Google sign-in for a new connection", async () => {
    const fixture = await connectManagedGmail(db, "user", supportSession);
    const response = await request(fixture.app)
      .post(`/api/companies/${fixture.company.id}/tools/apps/connect`)
      .send({ galleryKey: "gmail", connectionMethodKey: "paperclip-draft", grantKind: "user", name: "Gmail 2" });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe(SUPPORT_SESSION_GOOGLE_DATA_CODE);
  });

  it("lists the connection without Google's own health or error text", async () => {
    const fixture = await connectManagedGmail(db, "user", supportSession);
    await db.update(toolConnections)
      .set({ healthMessage: "Google says the owner's mailbox is full", lastError: "quota for owner@example.com" })
      .where(eq(toolConnections.id, fixture.connectionId));
    const response = await request(fixture.app).get(`/api/companies/${fixture.company.id}/tools/connections`);
    expect(response.status).toBe(200);
    const listed = (response.body.connections as Array<Record<string, unknown>>).find((row) => row.id === fixture.connectionId);
    expect(listed).toBeTruthy();
    expect(listed!.healthMessage).toBeNull();
    expect(listed!.lastError).toBeNull();
  });

  it.each([
    "/api/tools/oauth/cloud-connector/callback",
    "/api/tools/oauth/paperclip-id/callback",
    "/api/tools/vercel-connect/callback",
    "/api/tools/oauth/callback",
  ])("refuses to finish the owner's Google sign-in at %s, and leaves it for the owner", async (path) => {
    const fixture = await connectManagedGmail(db, "user", supportSession);
    const started = await fixture.service.startOAuth(fixture.company.id, fixture.connectionId, {
      redirectUri: "https://paperclip.example/api/tools/oauth/cloud-connector/callback",
      actor: { actorType: "user", actorId: fixture.userId },
    });
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    fixture.connector.claim.mockClear();
    const response = await request(fixture.app).get(path).query({ state, claim_id: "claim", code: "code" });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe(SUPPORT_SESSION_GOOGLE_DATA_CODE);
    expect(fixture.connector.claim).not.toHaveBeenCalled();
    expect(await fixture.service.peekOAuthState(state)).toBeTruthy();
  });

  it("clears the details of Google tool activity for a support session only", async () => {
    const { company, connectionId } = await connectManagedGmail(db, "user", supportSession);
    const [call] = await db.insert(toolInvocations).values({ companyId: company.id, connectionId, actorType: "agent", toolName: "gmail_search",
      idempotencyKey: randomUUID(), status: "succeeded" }).returning();
    const entry = (details: Record<string, unknown>) => ({ companyId: company.id, actorType: "system", actorId: "tool-gateway",
      action: "tool_gateway.call_allowed", entityType: "tool_connection", entityId: connectionId, details });
    // One entry that its connection ties to Google, one that its call does, and one of the owner's own actions.
    const all = await db.insert(activityLog).values([
      entry({ connectionId, argumentsSummary: { summary: "from:bank" } }),
      entry({ invocationId: call!.id, argumentsSummary: { summary: "from:bank" } }),
      // No run, connection or person accounts for this one.
      entry({ tool: "unknown", argumentsSummary: { summary: "from:bank" } }),
      { ...entry({ title: "Open issues" }), actorType: "user", action: "issue.updated", entityType: "issue", entityId: randomUUID() },
    ]).returning();
    const support = { type: "board", ...supportSession };
    const shown = await withoutGoogleActivityDetailsForSupportSession(db, support, company.id, all);
    expect(shown.map((row) => row.id)).toEqual(all.map((row) => row.id));
    expect(shown.map((row) => row.details)).toEqual([null, null, null, { title: "Open issues" }]);
    expect(await withoutGoogleActivityDetailsForSupportSession(db, { ...support, supportSession: false }, company.id, all)).toBe(all);
  });

  it("leaves the owner's own Cloud session unrestricted", async () => {
    const fixture = await connectManagedGmail(db, "user", { source: "cloud_tenant" });
    const grants = await request(fixture.app).get(`/api/tool-connections/${fixture.connectionId}/grants`);
    expect(grants.status).toBe(200);
    const detail = await request(fixture.app).get(`/api/tool-connections/${fixture.connectionId}`);
    expect(detail.status).toBe(200);
  });
});
