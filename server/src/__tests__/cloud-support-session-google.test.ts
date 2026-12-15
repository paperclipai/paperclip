import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { connectionGrants, createDb, toolConnections } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { SUPPORT_SESSION_GOOGLE_DATA_CODE } from "../services/cloud-support-session.js";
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

  it("leaves the owner's own Cloud session unrestricted", async () => {
    const fixture = await connectManagedGmail(db, "user", { source: "cloud_tenant" });
    const grants = await request(fixture.app).get(`/api/tool-connections/${fixture.connectionId}/grants`);
    expect(grants.status).toBe(200);
    const detail = await request(fixture.app).get(`/api/tool-connections/${fixture.connectionId}`);
    expect(detail.status).toBe(200);
  });
});
