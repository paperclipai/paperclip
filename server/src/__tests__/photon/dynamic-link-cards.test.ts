import { randomBytes, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  approvals,
  channels,
  chatEndpoints,
  chatSdkState,
  companies,
  createDb,
  issueApprovals,
  issues,
  projects,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import {
  decodeLinkPreviewToken,
  encodeLinkPreviewToken,
  mintPhotonLinkPreviewUrl,
  parseSameOriginPaperclipPreviewTarget,
  renderLinkPreviewCardPng,
} from "../../services/photon/link-preview-cards.js";
import { photonLinkPreviewRoutes } from "../../routes/photon-link-previews.js";
import { PhotonChatAdapter, photonThreadId } from "../../services/photon/adapter.js";
import { PhotonLineAuthentication } from "../../services/photon/cloud.js";
import { PhotonState } from "../../services/photon/state.js";
import type { ChatSdkStatePersistence } from "../../services/chat-sdk-state.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../helpers/embedded-postgres.js";

function createInMemoryPersistence(): ChatSdkStatePersistence {
  const store = new Map<string, { value: unknown; version: number }>();
  const persistence: Partial<ChatSdkStatePersistence> = {
    async read(_scope, key) {
      const entry = store.get(key);
      return entry
        ? { value: structuredClone(entry.value), version: entry.version, expiresAt: null }
        : null;
    },
    async compareAndSet(input) {
      const current = store.get(input.key);
      if ((current?.version ?? null) !== input.expectedVersion) return false;
      store.set(input.key, {
        value: structuredClone(input.value),
        version: (current?.version ?? 0) + 1,
      });
      return true;
    },
  };
  return persistence as ChatSdkStatePersistence;
}

describe("Tier 2B dynamic link preview tokens, parsing, PNG rendering, and adapter pinning", () => {
  it("encodes/decodes opaque tokens and parses only same-origin Paperclip targets", () => {
    const endpointId = randomUUID();
    const secret = randomBytes(16).toString("base64url");
    const token = encodeLinkPreviewToken(endpointId, secret);
    expect(token).toMatch(/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/);
    expect(decodeLinkPreviewToken(token!)).toEqual({ endpointId, secret });
    expect(decodeLinkPreviewToken("not-a-valid-token")).toBeNull();

    expect(
      parseSameOriginPaperclipPreviewTarget(
        "https://paperclip.example/PAP/issues/PAP-42?tab=docs#comment-123",
        "https://paperclip.example",
      ),
    ).toEqual({
      kind: "issue",
      ref: "PAP-42",
      destinationPath: "/PAP/issues/PAP-42?tab=docs#comment-123",
    });
    expect(
      parseSameOriginPaperclipPreviewTarget(
        "https://github.com/paperclipai/paperclip/issues/42",
        "https://paperclip.example",
      ),
    ).toBeNull();
  });

  it("renders a valid 1200x630 PNG card with XML-escaped titles", async () => {
    const png = await renderLinkPreviewCardPng({
      schema: 1,
      kind: "issue",
      eyebrow: "PAP-42",
      title: "Fix <script> & \"quotes\" in iMessage preview cards for long task names",
      subtitle: "Assigned to Codie",
      status: "In Progress",
      destinationPath: "/PAP/issues/PAP-42",
    });
    const metadata = await sharp(png).metadata();
    expect(metadata.format).toBe("png");
    expect(metadata.width).toBe(1200);
    expect(metadata.height).toBe(630);
  });

  it("pins substituted preview URLs in PhotonState so retries never re-mint or break receipts", async () => {
    const persistence = createInMemoryPersistence();
    const state = new PhotonState({ companyId: "co-1", endpointId: "ep-1" }, persistence);
    const auth = new PhotonLineAuthentication(
      { projectId: "proj-1", lineId: "line-1", phoneNumber: "+15555550100" },
      "key-1",
    );
    const chatGuid = "any;-;+15555550101";
    let seq = 1;
    const sendText = vi.fn(
      async (_chat: string, _text: string, _opts?: Record<string, unknown>) => ({
        guid: `msg-${seq++}`,
        chatGuids: [chatGuid],
        isFromMe: true,
        dateCreated: new Date(),
      }),
    );
    const client = {
      chats: {
        get: vi.fn(async () => ({
          guid: chatGuid,
          displayName: "DM",
          isGroup: false,
          isArchived: false,
          service: "iMessage",
          participants: [],
        })),
        setTyping: vi.fn(async () => {}),
      },
      messages: { sendText },
    };
    const adapter = new PhotonChatAdapter("Codie", auth, state, client as never);
    const threadId = photonThreadId({ lineId: "line-1", chatGuid, isGroup: false });
    let mintCount = 0;
    const resolvePreviewUrl = vi.fn(async () => {
      mintCount += 1;
      return `https://paperclip.example/p/token-${mintCount}`;
    });

    const first = await adapter.publish(
      threadId,
      "pub-dynamic-1",
      "Check https://paperclip.example/PAP/issues/PAP-42",
      { assertCurrent: async () => {}, resolvePreviewUrl },
    );
    expect(resolvePreviewUrl).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledTimes(2);
    expect(sendText.mock.calls[1]?.[1]).toBe("https://paperclip.example/p/token-1");
    expect(sendText.mock.calls[1]?.[2]).toMatchObject({ enableLinkPreview: true });

    const restarted = new PhotonChatAdapter(
      "Codie",
      auth,
      new PhotonState(state.scope, persistence),
      client as never,
    );
    const replay = await restarted.publish(
      threadId,
      "pub-dynamic-1",
      "Check https://paperclip.example/PAP/issues/PAP-42",
      { assertCurrent: async () => {}, resolvePreviewUrl },
    );
    expect(replay).toEqual(first);
    expect(resolvePreviewUrl).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledTimes(2);
  });
});

const pgSupport = await getEmbeddedPostgresTestSupport();
const pgSuite = pgSupport.supported ? describe : describe.skip;

pgSuite("Tier 2B dynamic link preview routes & privacy scoping (Postgres)", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const origin = "https://paperclip.example";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("photon-dynamic-cards-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 60_000);

  async function seedCompanyAndEndpoint(prefix: string) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const appId = randomUUID();
    const connectionId = randomUUID();
    const endpointId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Co ${prefix}`,
      issuePrefix: prefix,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codie",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
    });
    await db.insert(toolApplications).values({
      id: appId,
      companyId,
      name: "iMessage Photon",
      type: "rest_api",
    });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId: appId,
      name: "Photon Dev",
      uid: `photon-${connectionId.slice(0, 8)}`,
      connectionPurpose: "channel",
      transport: "chat_sdk",
    });
    await db.insert(chatEndpoints).values({
      id: endpointId,
      companyId,
      connectionId,
      assignedAgentId: agentId,
      provider: "imessage-photon",
      publicId: `pub-${endpointId.slice(0, 8)}`,
      status: "active",
    });
    return { companyId, agentId, endpointId };
  }

  it("mints dynamic cards for open issues and approvals, serves HTML+PNG, and blocks private/cross-company/expired links", async () => {
    const coA = await seedCompanyAndEndpoint("PAP");
    const coB = await seedCompanyAndEndpoint("OTH");

    const openIssueId = randomUUID();
    const privateIssueId = randomUUID();
    const childUnderPrivateParentId = randomUUID();
    const privateProjectId = randomUUID();
    const issueInPrivateProjectId = randomUUID();
    const privateChannelId = randomUUID();
    const issueInPrivateChannelId = randomUUID();
    const otherCompanyIssueId = randomUUID();
    const approvalId = randomUUID();
    const privateLinkedApprovalId = randomUUID();

    await db.insert(projects).values({
      id: privateProjectId,
      companyId: coA.companyId,
      name: "Secret Project",
      visibility: "private",
    });
    await db.insert(channels).values({
      id: privateChannelId,
      companyId: coA.companyId,
      path: `secret-${privateChannelId.slice(0, 8)}`,
      visibility: "private",
    });

    await db.insert(issues).values([
      {
        id: openIssueId,
        companyId: coA.companyId,
        identifier: "PAP-42",
        title: "Ship dynamic iMessage cards",
        status: "in_progress",
        visibility: "open",
        assigneeAgentId: coA.agentId,
      },
      {
        id: privateIssueId,
        companyId: coA.companyId,
        identifier: "PAP-99",
        title: "Top secret private task",
        status: "in_progress",
        visibility: "private",
        assigneeAgentId: coA.agentId,
      },
      {
        id: childUnderPrivateParentId,
        companyId: coA.companyId,
        identifier: "PAP-100",
        title: "Child under private parent",
        status: "in_progress",
        visibility: "open",
        privacyParentIssueId: privateIssueId,
        assigneeAgentId: coA.agentId,
      },
      {
        id: issueInPrivateProjectId,
        companyId: coA.companyId,
        identifier: "PAP-101",
        title: "Open task in private project",
        status: "in_progress",
        visibility: "open",
        projectId: privateProjectId,
        assigneeAgentId: coA.agentId,
      },
      {
        id: issueInPrivateChannelId,
        companyId: coA.companyId,
        identifier: "PAP-102",
        title: "Open task in private channel",
        status: "in_progress",
        visibility: "open",
        channelId: privateChannelId,
        assigneeAgentId: coA.agentId,
      },
      {
        id: otherCompanyIssueId,
        companyId: coB.companyId,
        identifier: "OTH-7",
        title: "Other company task",
        status: "in_progress",
        visibility: "open",
        assigneeAgentId: coB.agentId,
      },
    ]);

    await db.insert(approvals).values([
      {
        id: approvalId,
        companyId: coA.companyId,
        type: "hire_agent",
        status: "pending",
        requestedByAgentId: coA.agentId,
        payload: { secretSalaryField: "$999999" },
      },
      {
        id: privateLinkedApprovalId,
        companyId: coA.companyId,
        type: "tool_action",
        status: "pending",
        requestedByAgentId: coA.agentId,
        payload: { issueId: privateIssueId },
      },
    ]);
    await db.insert(issueApprovals).values({
      companyId: coA.companyId,
      issueId: privateIssueId,
      approvalId: privateLinkedApprovalId,
    });

    const openUrl = `${origin}/PAP/issues/PAP-42#comment-abc`;
    const mintedIssueUrl = await mintPhotonLinkPreviewUrl(db, {
      companyId: coA.companyId,
      endpointId: coA.endpointId,
      assignedAgentId: coA.agentId,
      baseUrl: origin,
      url: openUrl,
    });
    expect(mintedIssueUrl).toMatch(/^https:\/\/paperclip\.example\/p\/[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/);

    for (const blockedUrl of [
      `${origin}/PAP/issues/PAP-99`,
      `${origin}/PAP/issues/PAP-100`,
      `${origin}/PAP/issues/PAP-101`,
      `${origin}/PAP/issues/PAP-102`,
      `${origin}/OTH/issues/OTH-7`,
      `${origin}/PAP/approvals/${privateLinkedApprovalId}`,
    ]) {
      expect(
        await mintPhotonLinkPreviewUrl(db, {
          companyId: coA.companyId,
          endpointId: coA.endpointId,
          assignedAgentId: coA.agentId,
          baseUrl: origin,
          url: blockedUrl,
        }),
      ).toBe(blockedUrl);
    }

    const approvalUrl = `${origin}/PAP/approvals/${approvalId}`;
    const mintedApprovalUrl = await mintPhotonLinkPreviewUrl(db, {
      companyId: coA.companyId,
      endpointId: coA.endpointId,
      assignedAgentId: coA.agentId,
      baseUrl: origin,
      url: approvalUrl,
    });
    expect(mintedApprovalUrl).not.toBe(approvalUrl);

    const app = express();
    app.use(photonLinkPreviewRoutes(db, () => origin));

    const issueToken = new URL(mintedIssueUrl).pathname.slice(3);
    const htmlRes = await request(app).get(`/p/${issueToken}`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers["referrer-policy"]).toBe("no-referrer");
    expect(htmlRes.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(htmlRes.text).toContain('property="og:title" content="PAP-42 · Ship dynamic iMessage cards"');
    expect(htmlRes.text).toContain('property="og:description" content="In Progress · Assigned to Codie"');
    expect(htmlRes.text).toContain(`property="og:image" content="${origin}/p/${issueToken}/card.png"`);
    expect(htmlRes.text).toContain('window.location.replace("/PAP/issues/PAP-42#comment-abc")');

    const pngRes = await request(app).get(`/p/${issueToken}/card.png`);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers["content-type"]).toBe("image/png");
    const pngMeta = await sharp(pngRes.body).metadata();
    expect(pngMeta.width).toBe(1200);
    expect(pngMeta.height).toBe(630);

    const approvalToken = new URL(mintedApprovalUrl).pathname.slice(3);
    const approvalHtmlRes = await request(app).get(`/p/${approvalToken}`);
    expect(approvalHtmlRes.status).toBe(200);
    expect(approvalHtmlRes.text).toContain('property="og:title" content="Approval · Agent hire approval"');
    expect(approvalHtmlRes.text).not.toContain("secretSalaryField");
    expect(approvalHtmlRes.text).not.toContain("999999");

    const expiredSecret = randomBytes(16).toString("base64url");
    const expiredToken = encodeLinkPreviewToken(coA.endpointId, expiredSecret)!;
    await db.insert(chatSdkState).values({
      companyId: coA.companyId,
      endpointId: coA.endpointId,
      stateKey: `link-preview:${expiredSecret}`,
      version: 1,
      value: {
        schema: 1,
        kind: "issue",
        eyebrow: "PAP-1",
        title: "Expired",
        subtitle: "Paperclip task",
        status: "Done",
        destinationPath: "/PAP/issues/PAP-1#comment-old",
        previewExpiresAt: "2020-01-01T00:00:00Z",
      },
      expiresAt: null,
    });
    const expiredHtmlRes = await request(app).get(`/p/${expiredToken}`);
    expect(expiredHtmlRes.status).toBe(302);
    expect(expiredHtmlRes.headers.location).toBe("/PAP/issues/PAP-1#comment-old");
    expect(expiredHtmlRes.text).not.toContain("Expired");
    expect((await request(app).get(`/p/${expiredToken}/card.png`)).status).toBe(404);
  });
});
