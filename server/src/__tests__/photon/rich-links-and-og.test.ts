import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createHttpClient } from "@photon-ai/advanced-imessage";
import { describe, expect, it, vi } from "vitest";
import {
  extractPhotonLinkPreviewUrls,
  isStandalonePhotonRichLinkText,
  normalizeSafePhotonRichLinkUrl,
} from "../../services/photon/rich-links.js";
import {
  PhotonChatAdapter,
  photonThreadId,
} from "../../services/photon/adapter.js";
import {
  PhotonLineAuthentication,
  type PhotonCloudClient,
} from "../../services/photon/cloud.js";
import { PhotonState } from "../../services/photon/state.js";
import type { ChatSdkStatePersistence } from "../../services/chat-sdk-state.js";
import {
  applyRouteOpenGraph,
  resolveConfiguredPublicOrigin,
  resolveRouteOpenGraph,
} from "../../open-graph.js";

function createTestPersistence(): ChatSdkStatePersistence {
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

function createPhotonAdapterFixture() {
  const persistence = createTestPersistence();
  const state = new PhotonState(
    { companyId: "co-1", endpointId: "ep-1" },
    persistence,
  );
  const cloud: PhotonCloudClient = {
    inspectProject: vi.fn(),
    provisionLineToken: vi.fn(async () => ({
      token: "tok-1",
      expiresIn: 3600,
    })),
    reportLineHealth: vi.fn(),
  } as unknown as PhotonCloudClient;
  const auth = new PhotonLineAuthentication(
    {
      projectId: "proj-1",
      lineId: "line-1",
      phoneNumber: "+15555550100",
    },
    "key-1",
    cloud,
  );
  const chatGuid = "iMessage;-;+15555550101";
  let nextGuid = 1;
  const sendText = vi.fn(async (_chat: string, _text: string, _opts?: Record<string, unknown>) => ({
    guid: `msg-${nextGuid++}`,
    chatGuids: [chatGuid],
    isFromMe: true,
    dateCreated: new Date(),
  }));
  const edit = vi.fn(async () => ({
    guid: "msg-edited",
    chatGuids: [chatGuid],
    isFromMe: true,
    dateCreated: new Date(),
  }));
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
    messages: {
      sendText,
      edit,
      get: vi.fn(async (guid: string) => ({
        guid,
        chatGuids: [chatGuid],
        isFromMe: true,
        dateCreated: new Date(),
      })),
    },
  };
  const adapter = new PhotonChatAdapter(
    "Codie",
    auth,
    state,
    client as never,
  );
  const threadId = photonThreadId({
    lineId: "line-1",
    chatGuid,
    isGroup: false,
  });
  return { adapter, auth, state, persistence, client, sendText, edit, threadId, chatGuid };
}

describe("Photon Tier 1 rich link preview bubbles", () => {
  it("extracts up to 3 safe public https URLs and rejects unsafe or spammy URL sets", () => {
    expect(
      extractPhotonLinkPreviewUrls(
        "Opened PR #24766 (https://github.com/paperclipai/paperclip/pull/24766) and wiki (https://en.wikipedia.org/wiki/Paper_clip_(disambiguation)).",
      ),
    ).toEqual([
      "https://github.com/paperclipai/paperclip/pull/24766",
      "https://en.wikipedia.org/wiki/Paper_clip_(disambiguation)",
    ]);

    expect(
      isStandalonePhotonRichLinkText("https://paperclip.staging.paperclip.app/PAP/issues/PAP-1"),
    ).toBe(true);
    expect(
      extractPhotonLinkPreviewUrls("https://paperclip.staging.paperclip.app/PAP/issues/PAP-1"),
    ).toEqual([]);

    expect(
      extractPhotonLinkPreviewUrls(
        "https://a.example.com https://b.example.com https://c.example.com https://d.example.com",
      ),
    ).toEqual([]);

    expect(normalizeSafePhotonRichLinkUrl("http://example.com")).toBeNull();
    expect(normalizeSafePhotonRichLinkUrl("https://localhost:3100/issues/1")).toBeNull();
    expect(normalizeSafePhotonRichLinkUrl("https://127.0.0.1/issues/1")).toBeNull();
    expect(normalizeSafePhotonRichLinkUrl("https://169.254.169.254/latest/meta-data")).toBeNull();
    expect(normalizeSafePhotonRichLinkUrl("https://10.0.0.1/internal")).toBeNull();
    expect(normalizeSafePhotonRichLinkUrl("https://[::1]/admin")).toBeNull();
    expect(normalizeSafePhotonRichLinkUrl("https://service.internal/secret")).toBeNull();
    expect(normalizeSafePhotonRichLinkUrl("https://user:pass@example.com/private")).toBeNull();
  });

  it("sends standalone rich-link bubbles with enableLinkPreview and reuses receipts across restart", async () => {
    const f = createPhotonAdapterFixture();
    const guard = async () => {};

    const first = await f.adapter.publish(
      f.threadId,
      "pub-inline-links",
      {
        markdown:
          "Check [PR #24766](https://github.com/paperclipai/paperclip/pull/24766) or open [the task](https://paperclip.staging.paperclip.app/PAP/issues/PAP-8997).",
      },
      { assertCurrent: guard },
    );

    expect(f.sendText).toHaveBeenCalledTimes(3);
    expect(f.sendText.mock.calls[0]?.[1]).toContain(
      "PR #24766 (https://github.com/paperclipai/paperclip/pull/24766)",
    );
    expect(f.sendText.mock.calls[0]?.[2]).not.toHaveProperty("enableLinkPreview");
    expect(f.sendText.mock.calls[1]?.[1]).toBe(
      "https://github.com/paperclipai/paperclip/pull/24766",
    );
    expect(f.sendText.mock.calls[1]?.[2]).toMatchObject({ enableLinkPreview: true });
    expect(f.sendText.mock.calls[2]?.[1]).toBe(
      "https://paperclip.staging.paperclip.app/PAP/issues/PAP-8997",
    );
    expect(f.sendText.mock.calls[2]?.[2]).toMatchObject({ enableLinkPreview: true });
    expect(first.messageIds).toEqual(["msg-1", "msg-2", "msg-3"]);

    const restarted = new PhotonChatAdapter(
      "Codie",
      f.auth,
      new PhotonState(f.state.scope, f.persistence),
      f.client as never,
    );
    const replay = await restarted.publish(
      f.threadId,
      "pub-inline-links",
      {
        markdown:
          "Check [PR #24766](https://github.com/paperclipai/paperclip/pull/24766) or open [the task](https://paperclip.staging.paperclip.app/PAP/issues/PAP-8997).",
      },
      { assertCurrent: guard },
    );
    expect(replay).toEqual(first);
    expect(f.sendText).toHaveBeenCalledTimes(3);
  });

  it("enables link preview directly on a single standalone URL without duplicating the bubble", async () => {
    const f = createPhotonAdapterFixture();
    await f.adapter.publish(
      f.threadId,
      "pub-single-url",
      "https://paperclip.staging.paperclip.app/PAP/issues/PAP-8997",
      { assertCurrent: async () => {} },
    );

    expect(f.sendText).toHaveBeenCalledTimes(1);
    expect(f.sendText.mock.calls[0]?.[1]).toBe(
      "https://paperclip.staging.paperclip.app/PAP/issues/PAP-8997",
    );
    expect(f.sendText.mock.calls[0]?.[2]).toMatchObject({ enableLinkPreview: true });
  });

  it("skips rich-link fan-out on edits and on replies with more than 3 URLs", async () => {
    const f = createPhotonAdapterFixture();
    await f.adapter.publish(
      f.threadId,
      "pub-many-urls",
      "1) https://a.example.com 2) https://b.example.com 3) https://c.example.com 4) https://d.example.com",
      { assertCurrent: async () => {} },
    );
    expect(f.sendText).toHaveBeenCalledTimes(1);
    expect(f.sendText.mock.calls[0]?.[2]).not.toHaveProperty("enableLinkPreview");

    await f.adapter.publish(
      f.threadId,
      "pub-edit-url",
      "Updated https://github.com/paperclipai/paperclip/pull/24766",
      { assertCurrent: async () => {}, replaceMessageId: "msg-1" },
    );
    expect(f.edit).toHaveBeenCalledTimes(1);
    expect(f.sendText).toHaveBeenCalledTimes(1);
  });

  it("preserves legacy digest compatibility when retrying a pre-upgrade standalone URL record", async () => {
    const f = createPhotonAdapterFixture();
    const url = "https://paperclip.staging.paperclip.app/PAP/issues/PAP-8997";
    const legacyDigest = createHash("sha256")
      .update(
        JSON.stringify({
          chatGuid: f.chatGuid,
          text: url,
          replyTo: undefined,
          replaceMessageId: undefined,
        }),
      )
      .digest("hex");
    await f.state.update("send:pub-legacy-url:text-0", () => ({
      schema: 1,
      digest: legacyDigest,
      phase: "sending",
    }));

    const result = await f.adapter.publish(f.threadId, "pub-legacy-url", url, {
      assertCurrent: async () => {},
      retryUnknown: true,
    });
    expect(result.id).toBe("msg-1");
    expect(f.sendText).toHaveBeenCalledTimes(1);
    expect(f.sendText.mock.calls[0]?.[2]).toMatchObject({ enableLinkPreview: true });
  });

  it("serializes enableLinkPreview through the real @photon-ai/advanced-imessage SDK client", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const chatGuid = "any;-;+15555550199";
    let seq = 1;
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      res.setHeader("Content-Type", "application/json");
      if (req.url?.includes("/v1/chats:get")) {
        res.end(
          JSON.stringify({
            chat: {
              guid: chatGuid,
              displayName: "DM",
              isGroup: false,
              isArchived: false,
              service: "CHAT_SERVICE_TYPE_IMESSAGE",
              participants: [],
            },
          }),
        );
        return;
      }
      if (req.url?.toLowerCase().includes("typing")) {
        res.end(JSON.stringify({}));
        return;
      }
      capturedBodies.push(parsed);
      res.end(
        JSON.stringify({
          message: {
            guid: `real-msg-${seq++}`,
            chatGuids: [chatGuid],
            isFromMe: true,
            dateCreated: new Date().toISOString(),
            appliedReactions: [],
            placedStickers: [],
            content: {
              attachments: [],
              formatting: [],
              mentions: [],
              text: typeof parsed.text === "string" ? parsed.text : "",
            },
          },
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const realClient = createHttpClient({
        address: `http://127.0.0.1:${port}`,
        tls: false,
        token: "test-token",
        retry: false,
      });
      const persistence = createTestPersistence();
      const state = new PhotonState({ companyId: "co-1", endpointId: "ep-1" }, persistence);
      const auth = new PhotonLineAuthentication(
        { projectId: "proj-1", lineId: "line-1", phoneNumber: "+15555550100" },
        "key-1",
      );
      const adapter = new PhotonChatAdapter("Codie", auth, state, realClient as never);
      const threadId = photonThreadId({ lineId: "line-1", chatGuid, isGroup: false });

      const result = await adapter.publish(
        threadId,
        "pub-real-sdk",
        "Check https://nonexistent.invalid/unavailable-preview",
        { assertCurrent: async () => {} },
      );

      expect(result.messageIds).toEqual(["real-msg-1", "real-msg-2"]);
      expect(capturedBodies).toHaveLength(2);
      expect(capturedBodies[0]?.enableLinkPreview).toBeUndefined();
      expect(capturedBodies[1]?.enableLinkPreview).toBe(true);
      expect(capturedBodies[1]?.text).toBe("https://nonexistent.invalid/unavailable-preview");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("Tier 2A route-aware Open Graph metadata", () => {
  const origin = "https://paperclip.staging.paperclip.app";

  it("returns privacy-safe branded OG metadata per route without leaking IDs or tokens", () => {
    expect(resolveRouteOpenGraph("/PAP/issues/PAP-8997", origin)).toEqual({
      title: "Open task in Paperclip",
      description: "Review task details, progress, and agent updates in Paperclip.",
      imageUrl: `${origin}/og-card.png`,
      canonicalUrl: `${origin}/issues`,
    });

    expect(resolveRouteOpenGraph("/PAP/approvals/apr-secret-id", origin)).toEqual({
      title: "Review approval in Paperclip",
      description: "Approve or decline this agent action in Paperclip.",
      imageUrl: `${origin}/og-card.png`,
      canonicalUrl: `${origin}/approvals`,
    });

    const confirm = resolveRouteOpenGraph(
      "/chat-identity/confirm?token=super-secret-token",
      origin,
    );
    expect(confirm.title).toBe("Confirm your chat identity — Paperclip");
    expect(confirm.canonicalUrl).toBe(`${origin}/chat-identity/confirm`);
    expect(JSON.stringify(confirm)).not.toContain("super-secret-token");

    const invite = resolveRouteOpenGraph("/invite/secret-invite-code", origin);
    expect(invite.title).toBe("You’re invited to Paperclip");
    expect(invite.canonicalUrl).toBe(`${origin}/invite`);
    expect(JSON.stringify(invite)).not.toContain("secret-invite-code");

    expect(resolveRouteOpenGraph("/PAP/connections/github", origin).title).toBe(
      "Connect app in Paperclip",
    );

    expect(resolveRouteOpenGraph("/", null)).toEqual({
      title: "Paperclip",
      description: "Control plane for AI-agent companies.",
      imageUrl: "/og-card.png",
      canonicalUrl: null,
    });

    expect(
      resolveConfiguredPublicOrigin({
        BETTER_AUTH_BASE_URL: "https://selfhosted.example.com/app",
      }),
    ).toBe("https://selfhosted.example.com");
    expect(
      resolveConfiguredPublicOrigin({
        PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL: "https://runtime.example.com",
      }),
    ).toBe("https://runtime.example.com");
  });

  it("injects route OG tags into ui/index.html and ships ui/public/og-card.png", () => {
    const uiDir = path.resolve(import.meta.dirname, "../../../../ui");
    const indexHtml = fs.readFileSync(path.join(uiDir, "index.html"), "utf8");
    const rendered = applyRouteOpenGraph(indexHtml, "/PAP/issues/PAP-8997", origin);

    expect(rendered).toContain('<meta property="og:title" content="Open task in Paperclip" />');
    expect(rendered).toContain(
      `<meta property="og:image" content="${origin}/og-card.png" />`,
    );
    expect(rendered).toContain(`<meta property="og:url" content="${origin}/issues" />`);
    expect(rendered).not.toContain("PAP-8997");

    const ogCardPath = path.join(uiDir, "public/og-card.png");
    expect(fs.existsSync(ogCardPath)).toBe(true);
    expect(fs.statSync(ogCardPath).size).toBeGreaterThan(1000);
  });
});
