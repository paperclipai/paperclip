import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  companySecrets,
  createDb,
  ensurePostgresDatabase,
  applyPendingMigrations,
  heartbeatRuns,
  instanceSettings,
  issueThreadInteractions,
  issues,
  toolActionRequests,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { toolAccessService } from "../services/tool-access.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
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

    expect(connected.connection.config).toBeDefined();
    expect(connected.connection.config?.url).toBe(ELEVENLABS_EU_API_URL);
    expect(connected.catalog.map((c) => c.toolName)).toEqual([
      "elevenlabs_get_user_subscription",
      "elevenlabs_list_voices",
      "elevenlabs_list_models",
      "elevenlabs_text_to_speech",
    ]);
  });

  async function createAgentRunFixture(companyId: string) {
    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: `ElevenLabs Agent ${randomUUID().slice(0, 8)}`,
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })
      .returning();
    const [issue] = await db
      .insert(issues)
      .values({
        companyId,
        title: "ElevenLabs TTS gateway test",
        status: "in_progress",
        assigneeAgentId: agent.id,
      })
      .returning();
    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agent.id,
        issueId: issue.id,
        scopeKind: "issue",
        invocationSource: "on_demand",
        status: "running",
        responsibleUserId: actor.actorId,
        contextSnapshot: { issueId: issue.id },
      })
      .returning();
    return { agent, issue, run };
  }

  it("enforces Ask first, Off, and company isolation for paid TTS through the tool gateway without reaching ElevenLabs on denied calls", async () => {
    const companyA = await createCompanyFixture();
    const companyB = await createCompanyFixture();
    const { agent: agentA, issue: issueA, run: runA } = await createAgentRunFixture(companyA.id);
    const { agent: agentB, issue: issueB, run: runB } = await createAgentRunFixture(companyB.id);

    const ttsRequests: Array<{ url: string; body: string }> = [];
    const remoteHttpRequest = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/user/subscription")) {
        return Response.json({
          tier: "creator",
          character_count: 100,
          character_limit: 50000,
          status: "active",
        });
      }
      if (url.includes("/text-to-speech/")) {
        ttsRequests.push({ url, body: String(init?.body ?? "") });
        return new Response(Uint8Array.from([0x49, 0x44, 0x33, 0x03]), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const httpOptions = {
      remoteHttpRequest,
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }],
    };
    const accessService = toolAccessService(db, httpOptions);
    const gateway = createToolGatewayService(db, {
      ...httpOptions,
      toolActionSigningSecret: "elevenlabs-gateway-test-secret",
    });

    const connected = await accessService.connectGalleryApp(
      companyA.id,
      {
        galleryKey: "elevenlabs",
        connectionMethodKey: ELEVENLABS_REST_METHOD,
        name: "ElevenLabs Gateway Test",
        credentialValues: { "credentials.xiApiKey": "sk_valid_gateway_key" },
        configValues: { residency: "api.eu.residency.elevenlabs.io" },
      },
      actor,
    );

    const ttsEntry = connected.catalog.find((entry) => entry.toolName === "elevenlabs_text_to_speech");
    expect(ttsEntry).toBeDefined();

    // Configure Ask first on paid TTS and scope access to agentA.
    await accessService.finishGalleryAppConnection(
      companyA.id,
      connected.connectionId,
      {
        enabledCatalogEntryIds: connected.catalog.map((entry) => entry.id),
        askFirstCatalogEntryIds: [ttsEntry!.id],
        access: { agentIds: [agentA.id] },
      },
      actor,
    );

    const sessionA = await gateway.createSession({
      companyId: companyA.id,
      agentId: agentA.id,
      runId: runA.id,
      issueId: issueA.id,
    });
    const sessionB = await gateway.createSession({
      companyId: companyB.id,
      agentId: agentB.id,
      runId: runB.id,
      issueId: issueB.id,
    });

    const toolsA = await gateway.listToolsForSession(sessionA.token);
    const ttsTool = toolsA.find(
      (t) => t.connectionId === connected.connection.id && t.upstreamToolName === "elevenlabs_text_to_speech",
    );
    expect(ttsTool).toBeDefined();

    // Company isolation: another company's agent cannot discover or execute Company A's ElevenLabs connection.
    const toolsB = await gateway.listToolsForSession(sessionB.token);
    expect(toolsB.filter((t) => t.connectionId === connected.connection.id)).toEqual([]);
    await expect(
      gateway.executeTool({
        sessionToken: sessionB.token,
        tool: ttsTool!.name,
        parameters: { voiceId: "EXAVITQu4vr4xnSDxMaL", text: "Cross-company probe" },
      }),
    ).rejects.toThrow();
    expect(ttsRequests).toHaveLength(0);

    // Ask first: blocks paid TTS before any synthesis request reaches ElevenLabs.
    await expect(
      gateway.executeTool({
        sessionToken: sessionA.token,
        tool: ttsTool!.name,
        parameters: { voiceId: "EXAVITQu4vr4xnSDxMaL", text: "Needs approval first" },
      }),
    ).rejects.toMatchObject({ reasonCode: "approval_required" });
    expect(ttsRequests).toHaveLength(0);

    // Approving the pending action request allows the reviewed TTS synthesis to reach ElevenLabs once.
    const [actionRequest] = await db
      .select()
      .from(toolActionRequests)
      .where(eq(toolActionRequests.companyId, companyA.id));
    expect(actionRequest).toBeDefined();
    const [interaction] = await db
      .select()
      .from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.companyId, companyA.id));
    expect(interaction).toBeDefined();
    await db
      .update(issueThreadInteractions)
      .set({
        status: "accepted",
        resolvedByUserId: actor.actorId,
        resolvedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(issueThreadInteractions.id, interaction.id));

    const approvedResult = await gateway.executeTool({
      sessionToken: sessionA.token,
      tool: ttsTool!.name,
      approvedActionRequestId: actionRequest.id,
      parameters: { voiceId: "EXAVITQu4vr4xnSDxMaL", text: "Needs approval first" },
    });
    expect(approvedResult.status).toBe("completed");
    expect(ttsRequests).toHaveLength(1);
    expect(ttsRequests[0]!.url).toContain(`${ELEVENLABS_EU_API_URL}/text-to-speech/EXAVITQu4vr4xnSDxMaL`);

    // Off: disable paid TTS and verify an existing session cannot invoke it or reach ElevenLabs.
    await accessService.finishGalleryAppConnection(
      companyA.id,
      connected.connectionId,
      {
        enabledCatalogEntryIds: connected.catalog
          .filter((entry) => entry.id !== ttsEntry!.id)
          .map((entry) => entry.id),
        askFirstCatalogEntryIds: [],
        access: { agentIds: [agentA.id] },
      },
      actor,
    );

    const toolsAAfterOff = await gateway.listToolsForSession(sessionA.token);
    expect(toolsAAfterOff.some((t) => t.upstreamToolName === "elevenlabs_text_to_speech")).toBe(false);
    await expect(
      gateway.executeTool({
        sessionToken: sessionA.token,
        tool: ttsTool!.name,
        parameters: { voiceId: "EXAVITQu4vr4xnSDxMaL", text: "Blocked when off" },
      }),
    ).rejects.toThrow();
    expect(ttsRequests).toHaveLength(1);
  });
});
