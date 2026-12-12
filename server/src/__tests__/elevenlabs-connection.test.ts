import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  companies,
  companyMemberships,
  companySecrets,
  createDb,
  ensurePostgresDatabase,
  applyPendingMigrations,
  instanceSettings,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { toolAccessService } from "../services/tool-access.js";
import { ELEVENLABS_EU_API_URL, ELEVENLABS_REST_METHOD } from "../services/connectors/elevenlabs/index.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const external = process.env.PAPERCLIP_TEST_DATABASE_URL;
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const actor = { actorType: "user" as const, actorId: "elevenlabs-reviewer" };

(support.supported ? describe : describe.skip)("ElevenLabs connection setup and cleanup", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;

  beforeAll(async () => {
    if (external) {
      const url = new URL(external);
      url.pathname = "/elevenlabs_" + randomUUID().replaceAll("-", "");
      await ensurePostgresDatabase(external, url.pathname.slice(1));
      await applyPendingMigrations(url.toString());
      db = createDb(url.toString());
    } else {
      temp = await startEmbeddedPostgresTestDatabase("elevenlabs-connector-");
      db = createDb(temp.connectionString);
    }
    const existingSettings = await db.select().from(instanceSettings).limit(1);
    if (existingSettings.length > 0) {
      await db
        .update(instanceSettings)
        .set({
          experimental: {
            ...(existingSettings[0]!.experimental as Record<string, unknown>),
            enableElevenLabsConnector: true,
          },
        })
        .where(eq(instanceSettings.id, existingSettings[0]!.id));
    } else {
      await db.insert(instanceSettings).values({
        experimental: { enableElevenLabsConnector: true },
      });
    }
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end();
    await temp?.cleanup();
  });

  async function createCompanyFixture() {
    const [company] = await db
      .insert(companies)
      .values({ name: "ElevenLabs fixture", issuePrefix: `E${randomUUID().slice(0, 6)}` })
      .returning();
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "user",
      principalId: actor.actorId,
      membershipRole: "admin",
      status: "active",
    });
    return company;
  }

  it("returns 422 with actionable message and cleans up draft connections and secrets on invalid xi-api-key", async () => {
    const company = await createCompanyFixture();
    const request = vi.fn(async () => new Response(JSON.stringify({ detail: { status: "invalid_api_key" } }), { status: 401 }));
    const service = toolAccessService(db, {
      remoteHttpRequest: request,
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }],
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(
        service.connectGalleryApp(
          company.id,
          {
            galleryKey: "elevenlabs",
            connectionMethodKey: ELEVENLABS_REST_METHOD,
            name: "ElevenLabs for the organization",
            credentialValues: { "credentials.xiApiKey": `sk_bogus_key_${attempt}` },
            configValues: { residency: "api.elevenlabs.io" },
          },
          actor,
        ),
      ).rejects.toMatchObject({
        status: 422,
        message: expect.stringContaining("ElevenLabs denied access"),
        details: expect.objectContaining({ code: "elevenlabs_credential_invalid" }),
      });
    }

    const remainingConnections = await db
      .select()
      .from(toolConnections)
      .where(eq(toolConnections.companyId, company.id));
    const remainingApps = await db
      .select()
      .from(toolApplications)
      .where(eq(toolApplications.companyId, company.id));
    const remainingSecrets = await db
      .select()
      .from(companySecrets)
      .where(eq(companySecrets.companyId, company.id));

    expect(remainingConnections).toEqual([]);
    expect(remainingApps).toEqual([]);
    expect(remainingSecrets).toEqual([]);
  });

  it("connects with EU residency and preserves EU endpoint on health check", async () => {
    const company = await createCompanyFixture();
    const request = vi.fn(async (url: string) => {
      expect(url).toBe(`${ELEVENLABS_EU_API_URL}/user/subscription`);
      return Response.json({
        tier: "creator",
        character_count: 100,
        character_limit: 50000,
        status: "active",
      });
    });
    const service = toolAccessService(db, {
      remoteHttpRequest: request,
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }],
    });

    const connected = await service.connectGalleryApp(
      company.id,
      {
        galleryKey: "elevenlabs",
        connectionMethodKey: ELEVENLABS_REST_METHOD,
        name: "ElevenLabs EU",
        credentialValues: { "credentials.xiApiKey": "sk_valid_eu_key" },
        configValues: { residency: "api.eu.residency.elevenlabs.io" },
      },
      actor,
    );

    expect(connected.connection.config.url).toBe(ELEVENLABS_EU_API_URL);
    expect(connected.catalog.map((c) => c.toolName)).toEqual([
      "elevenlabs_get_user_subscription",
      "elevenlabs_list_voices",
      "elevenlabs_list_models",
      "elevenlabs_text_to_speech",
    ]);
  });
});
