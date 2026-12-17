import { createHash } from "node:crypto";
import vm from "node:vm";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { createInviteRateLimiter } from "../services/invite-rate-limit.js";

const mockToolAccessSvc = vi.hoisted(() => ({
  peekOAuthState: vi.fn(),
  getConnection: vi.fn(),
  completeOAuthCallback: vi.fn(),
  completePaperclipCloudConnectorCallback: vi.fn(),
  completeVercelConnectCallback: vi.fn(),
  startOAuth: vi.fn(),
  startAuthorizationForAgent: vi.fn(),
}));

const mockReadPhotonCard = vi.hoisted(() => vi.fn());
const mockRenderCardPng = vi.hoisted(() => vi.fn());

vi.mock("../routes/connection-management-authz.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../routes/connection-management-authz.js")>();
  return {
    ...actual,
    connectionManagementGuard: () => () => (_req: unknown, _res: unknown, next: () => void) =>
      next(),
  };
});

vi.mock("../services/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/index.js")>();
  return {
    ...actual,
    toolAccessService: () => mockToolAccessSvc,
    logActivity: vi.fn(async () => undefined),
  };
});

vi.mock("../services/photon/link-preview-cards.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../services/photon/link-preview-cards.js")>();
  return {
    ...actual,
    readPhotonLinkPreviewCard: (...args: unknown[]) => mockReadPhotonCard(...args),
    renderLinkPreviewCardPng: (...args: unknown[]) => mockRenderCardPng(...args),
  };
});

function sha256Source(body: string): string {
  return `'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`;
}

function parseCsp(policy: string): Map<string, string[]> {
  return new Map(
    policy
      .split(";")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const [name, ...sources] = entry.split(/\s+/);
        return [name!, sources];
      }),
  );
}

function extractInlineScripts(html: string): string[] {
  const scripts: string[] = [];
  for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    scripts.push(match[1] ?? "");
  }
  return scripts;
}

describe("OAuth callback HTML CSP, rate limiting, returnTo sanitization, and /p/:token headers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("hardens OAuth callback HTML responses with exact SHA-256 script CSP, X-Frame-Options: DENY, no-referrer, and no-store", async () => {
    const { toolAccessRoutes } = await import("../routes/tool-access.js");
    mockToolAccessSvc.peekOAuthState.mockImplementation(async (state: string) => {
      if (state === "valid-state") {
        return {
          companyId: "11111111-1111-4111-8111-111111111111",
          connectionId: "22222222-2222-4222-8222-222222222222",
          subjectUserId: "user-1",
          interactionId: null,
          issueId: null,
          returnTo: null,
        };
      }
      return null;
    });
    mockToolAccessSvc.getConnection.mockResolvedValue({
      id: "22222222-2222-4222-8222-222222222222",
      companyId: "11111111-1111-4111-8111-111111111111",
      credentialPolicy: "per_user",
      createdByUserId: "user-1",
      config: {},
    });

    const dbStub = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: () => Promise.resolve([]),
          }),
        }),
      }),
    };

    const app = express();
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "user-1",
        source: "local_implicit",
        isInstanceAdmin: true,
        companyIds: ["11111111-1111-4111-8111-111111111111"],
      } as typeof req.actor;
      next();
    });
    app.use("/api", toolAccessRoutes(dbStub as never));
    app.use(errorHandler);

    for (const callbackPath of [
      "/api/tools/oauth/callback",
      "/api/tools/oauth/cloud-connector/callback",
      "/api/tools/oauth/paperclip-id/callback",
      "/api/tools/vercel-connect/callback",
    ]) {
      const res = await request(app)
        .get(callbackPath)
        .set("Accept", "text/html")
        .query({ state: "missing-state" })
        .expect(200);

      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(res.headers["cache-control"]).toBe("no-store");

      const scripts = extractInlineScripts(res.text);
      expect(scripts).toHaveLength(1);

      const csp = parseCsp(String(res.headers["content-security-policy"] ?? ""));
      expect(csp.get("default-src")).toEqual(["'none'"]);
      expect(csp.get("script-src")).toEqual([sha256Source(scripts[0]!)]);
      expect(csp.get("style-src")).toEqual(["'none'"]);
      expect(csp.get("base-uri")).toEqual(["'none'"]);
      expect(csp.get("form-action")).toEqual(["'none'"]);
      expect(csp.get("frame-ancestors")).toEqual(["'none'"]);

      // Verify popup postMessage + close AND fallback redirect execute cleanly under the hashed script.
      const postMessage = vi.fn();
      const close = vi.fn();
      const popupWindow = {
        opener: { postMessage },
        location: { origin: "https://acme.paperclip.app", replace: vi.fn() },
        close,
      };
      vm.runInNewContext(scripts[0]!, { window: popupWindow });
      expect(postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "paperclip.connection-intent.oauth",
          outcome: "failed",
          code: "oauth_state_missing",
        }),
        "https://acme.paperclip.app",
      );
      expect(close).toHaveBeenCalledOnce();

      const replace = vi.fn();
      const topWindow = {
        opener: null,
        location: { origin: "https://acme.paperclip.app", replace },
        close: vi.fn(),
      };
      vm.runInNewContext(scripts[0]!, { window: topWindow });
      expect(replace).toHaveBeenCalledWith("/issues");
    }

    // Cross-site navigation interstitial HTML is script-free and receives strict CSP + DENY headers.
    const interstitial = await request(app)
      .get("/api/tools/oauth/callback")
      .set("Accept", "text/html")
      .set("Sec-Fetch-Site", "cross-site")
      .set("Sec-Fetch-Mode", "navigate")
      .query({ state: "valid-state", code: "abc" })
      .expect(200);

    expect(interstitial.headers["x-frame-options"]).toBe("DENY");
    expect(interstitial.headers["x-content-type-options"]).toBe("nosniff");
    expect(interstitial.headers["referrer-policy"]).toBe("no-referrer");
    expect(interstitial.headers["cache-control"]).toBe("no-store");
    const interstitialCsp = parseCsp(String(interstitial.headers["content-security-policy"] ?? ""));
    expect(interstitialCsp.get("default-src")).toEqual(["'none'"]);
    expect(interstitialCsp.get("script-src")).toEqual(["'none'"]);
    expect(interstitialCsp.get("frame-ancestors")).toEqual(["'none'"]);
  });

  it("rate limits /api/tools/oauth/* callback and complete-code endpoints per IP using req.ip", async () => {
    const { toolAccessRoutes } = await import("../routes/tool-access.js");
    mockToolAccessSvc.peekOAuthState.mockResolvedValue(null);
    mockToolAccessSvc.getConnection.mockResolvedValue({
      id: "22222222-2222-4222-8222-222222222222",
      companyId: "11111111-1111-4111-8111-111111111111",
      credentialPolicy: "per_user",
      createdByUserId: "user-1",
      config: {},
    });

    const now = 1_700_000_000_000;
    const limiter = createInviteRateLimiter({
      maxRequests: 2,
      windowMs: 60_000,
      now: () => now,
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "user-1",
        source: "local_implicit",
        isInstanceAdmin: true,
        companyIds: ["11111111-1111-4111-8111-111111111111"],
      } as typeof req.actor;
      next();
    });
    app.use(
      "/api",
      toolAccessRoutes({} as never, { oauthCallbackRateLimiter: limiter }),
    );
    app.use(errorHandler);

    const first = await request(app)
      .get("/api/tools/oauth/callback")
      .set("Accept", "text/html")
      .set("X-Forwarded-For", "198.51.100.10")
      .query({ state: "s1" })
      .expect(200);
    expect(first.headers["x-ratelimit-limit"]).toBe("2");
    expect(first.headers["x-ratelimit-remaining"]).toBe("1");

    const second = await request(app)
      .post("/api/tools/oauth/22222222-2222-4222-8222-222222222222/complete-code")
      .set("X-Forwarded-For", "198.51.100.11")
      .send({ input: "code-1", state: "s2" })
      .expect(400);
    expect(second.headers["x-ratelimit-remaining"]).toBe("0");

    // Rotating X-Forwarded-For must NOT mint a fresh rate-limit budget when trust proxy is off.
    const blocked = await request(app)
      .get("/api/tools/oauth/callback")
      .set("Accept", "text/html")
      .set("X-Forwarded-For", "198.51.100.12")
      .query({ state: "s3" })
      .expect(429);
    expect(blocked.headers["retry-after"]).toBe("60");
  });

  it("ignores untrusted external returnTo origins on both start-authorization endpoints", async () => {
    const { toolAccessRoutes } = await import("../routes/tool-access.js");
    const companyId = "11111111-1111-4111-8111-111111111111";
    const connectionId = "22222222-2222-4222-8222-222222222222";
    mockToolAccessSvc.getConnection.mockResolvedValue({
      id: connectionId,
      companyId,
      credentialPolicy: "per_user",
      createdByUserId: "user-1",
      config: {},
    });
    mockToolAccessSvc.startOAuth.mockResolvedValue({
      authorizationUrl: "https://provider.example/authorize?state=st-1",
    });
    mockToolAccessSvc.startAuthorizationForAgent.mockResolvedValue({
      authorizationUrl: "https://provider.example/authorize?state=st-2",
    });

    const boardApp = express();
    boardApp.use(express.json());
    boardApp.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId: "user-1",
        source: "local_implicit",
        isInstanceAdmin: true,
        companyIds: [companyId],
      } as typeof req.actor;
      next();
    });
    boardApp.use(
      "/api",
      toolAccessRoutes({} as never, {
        authPublicBaseUrl: "https://acme.paperclip.app",
      }),
    );
    boardApp.use(errorHandler);

    await request(boardApp)
      .post(`/api/companies/${companyId}/tools/connections/${connectionId}/start-authorization`)
      .set("Host", "acme.paperclip.app")
      .set("X-Forwarded-Host", "acme.paperclip.app")
      .set("Origin", "https://acme.paperclip.app")
      .send({
        subjectUserId: "user-1",
        returnTo: "https://evil.example/steal-postmessage",
      })
      .expect(200);

    expect(mockToolAccessSvc.startOAuth).toHaveBeenCalledWith(
      companyId,
      connectionId,
      expect.objectContaining({
        returnTo: "https://acme.paperclip.app",
      }),
    );

    mockToolAccessSvc.startOAuth.mockClear();
    await request(boardApp)
      .post(`/api/companies/${companyId}/tools/connections/${connectionId}/start-authorization`)
      .set("Host", "acme.paperclip.app")
      .set("X-Forwarded-Host", "acme.paperclip.app")
      .set("Origin", "https://acme.paperclip.app")
      .send({
        subjectUserId: "user-1",
        returnTo: "/\t/evil.example/steal-postmessage",
      })
      .expect(200);

    expect(mockToolAccessSvc.startOAuth).toHaveBeenCalledWith(
      companyId,
      connectionId,
      expect.objectContaining({
        returnTo: "https://acme.paperclip.app",
      }),
    );

    mockToolAccessSvc.startOAuth.mockClear();
    await request(boardApp)
      .post(`/api/companies/${companyId}/tools/connections/${connectionId}/start-authorization`)
      .set("Host", "acme.paperclip.app")
      .set("X-Forwarded-Host", "acme.paperclip.app")
      .set("Origin", "https://acme.paperclip.app")
      .send({
        subjectUserId: "user-1",
        returnTo: "/apps/conn-1/permissions",
      })
      .expect(200);

    expect(mockToolAccessSvc.startOAuth).toHaveBeenCalledWith(
      companyId,
      connectionId,
      expect.objectContaining({
        returnTo: "https://acme.paperclip.app/apps/conn-1/permissions",
      }),
    );

    const agentApp = express();
    agentApp.use(express.json());
    agentApp.use((req, _res, next) => {
      req.actor = {
        type: "agent",
        agentId: "33333333-3333-4333-8333-333333333333",
        companyId,
        runId: "44444444-4444-4444-8444-444444444444",
        onBehalfOfUserId: "user-1",
        source: "agent_jwt",
      } as typeof req.actor;
      next();
    });
    agentApp.use(
      "/api",
      toolAccessRoutes({} as never, {
        authPublicBaseUrl: "https://acme.paperclip.app",
      }),
    );
    agentApp.use(errorHandler);

    await request(agentApp)
      .post(`/api/agents/me/connections/${connectionId}/start-authorization`)
      .set("Host", "acme.paperclip.app")
      .send({
        subjectUserId: "user-1",
        returnTo: "https://evil.example/steal-agent-flow",
      })
      .expect(200);

    expect(mockToolAccessSvc.startAuthorizationForAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        returnTo: undefined,
      }),
    );
  });

  it("hardens /p/:token preview HTML and 404 HTML with CSP, X-Frame-Options: DENY, nosniff, and no-referrer", async () => {
    const { photonLinkPreviewRoutes } = await import("../routes/photon-link-previews.js");
    const app = express();
    app.use(photonLinkPreviewRoutes({} as never, () => "https://acme.paperclip.app"));

    mockReadPhotonCard.mockResolvedValueOnce(null);
    const missing = await request(app).get("/p/missing-token").expect(404);
    expect(missing.headers["x-frame-options"]).toBe("DENY");
    expect(missing.headers["x-content-type-options"]).toBe("nosniff");
    expect(missing.headers["referrer-policy"]).toBe("no-referrer");
    expect(missing.headers["cache-control"]).toBe("no-store");
    const missingCsp = parseCsp(String(missing.headers["content-security-policy"] ?? ""));
    expect(missingCsp.get("default-src")).toEqual(["'none'"]);
    expect(missingCsp.get("script-src")).toEqual(["'none'"]);
    expect(missingCsp.get("frame-ancestors")).toEqual(["'none'"]);

    mockReadPhotonCard.mockResolvedValueOnce({
      previewExpired: false,
      card: {
        schema: 1,
        kind: "issue",
        eyebrow: "ACM-12",
        title: "Security hardening",
        subtitle: "Paperclip task",
        status: "In Progress",
        destinationPath: "/ACM/issues/ACM-12",
      },
    });
    const ok = await request(app).get("/p/valid-token").expect(200);
    expect(ok.headers["x-frame-options"]).toBe("DENY");
    expect(ok.headers["x-content-type-options"]).toBe("nosniff");
    expect(ok.headers["referrer-policy"]).toBe("no-referrer");
    const okCsp = parseCsp(String(ok.headers["content-security-policy"] ?? ""));
    expect(okCsp.get("default-src")).toEqual(["'none'"]);
    expect(okCsp.get("frame-ancestors")).toEqual(["'none'"]);
    expect(okCsp.get("base-uri")).toEqual(["'none'"]);
    expect(okCsp.get("form-action")).toEqual(["'none'"]);
    expect(okCsp.get("script-src")).not.toContain("'unsafe-inline'");
    expect(okCsp.get("style-src")).not.toContain("'unsafe-inline'");
    const okScripts = extractInlineScripts(ok.text);
    if (okScripts.length > 0) {
      expect(okCsp.get("script-src")).toEqual([sha256Source(okScripts[0]!)]);
    } else {
      expect(okCsp.get("script-src")).toEqual(["'none'"]);
    }
  });
});
