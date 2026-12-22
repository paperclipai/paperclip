// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingCloudHandoff,
  OAuthHandoffError,
  prepareOAuthNavigation,
  readPendingCloudHandoff,
  savePendingCloudHandoff,
} from "./oauthHandoff";

const SESSION = "cloud_session_abcdefghijklmnop";

afterEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe("Paperclip Cloud OAuth handoff", () => {
  it("uses the legacy same-origin endpoint when custom paths are omitted", async () => {
    const request = vi.fn(async () => Response.json({
      authorizationUrl: "https://provider.example.test/authorize?state=one",
    }));

    const target = await prepareOAuthNavigation({
      authorizationUrl: "https://my.example.test/connections/confirm?session=legacy",
      handoff: { kind: "paperclip_cloud", session: SESSION },
    }, { request: request as typeof fetch });

    expect(request).toHaveBeenCalledWith("/cloud/connections/handoff", expect.objectContaining({
      method: "POST",
      credentials: "include",
      body: JSON.stringify({ session: SESSION }),
    }));
    expect(target).toMatchObject({ kind: "authorization", host: "provider.example.test" });
    expect(target.url).not.toContain("/connections/confirm");
  });

  it("uses validated server-provided same-origin handoff and reauthentication paths", async () => {
    const request = vi.fn(async () => Response.json({
      authorizationUrl: "https://provider.example.test/authorize?state=custom",
    }));

    const target = await prepareOAuthNavigation({
      authorizationUrl: "https://my.example.test/connections/confirm?session=legacy",
      handoff: {
        kind: "paperclip_cloud",
        session: SESSION,
        handoffPath: "/_plugins/connectors/oauth/handoff",
        reauthPath: "/_plugins/connectors/oauth/reauth",
      },
    }, { request: request as typeof fetch });

    expect(request).toHaveBeenCalledWith("/_plugins/connectors/oauth/handoff", expect.objectContaining({
      method: "POST",
      credentials: "include",
      body: JSON.stringify({ session: SESSION }),
    }));
    expect(target).toMatchObject({ kind: "authorization", host: "provider.example.test" });

    request.mockResolvedValueOnce(Response.json({
      error: "RECENT_LOGIN_REQUIRED",
      reauthenticationUrl: `${window.location.origin}/_plugins/connectors/oauth/reauth?session=${SESSION}`,
    }, { status: 401 }));

    await expect(prepareOAuthNavigation({
      authorizationUrl: "https://my.example.test/connections/confirm",
      handoff: {
        kind: "paperclip_cloud",
        session: SESSION,
        handoffPath: "/_plugins/connectors/oauth/handoff",
        reauthPath: "/_plugins/connectors/oauth/reauth",
      },
    }, { request: request as typeof fetch })).resolves.toMatchObject({
      kind: "reauthentication",
      url: `${window.location.origin}/_plugins/connectors/oauth/reauth?session=${SESSION}`,
    });

    // When a custom reauthPath is configured, the legacy reauth path is rejected.
    request.mockResolvedValueOnce(Response.json({
      error: "RECENT_LOGIN_REQUIRED",
      reauthenticationUrl: `${window.location.origin}/cloud/connections/reauth?session=${SESSION}`,
    }, { status: 401 }));

    await expect(prepareOAuthNavigation({
      authorizationUrl: "https://my.example.test/connections/confirm",
      handoff: {
        kind: "paperclip_cloud",
        session: SESSION,
        handoffPath: "/_plugins/connectors/oauth/handoff",
        reauthPath: "/_plugins/connectors/oauth/reauth",
      },
    }, { request: request as typeof fetch })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("rejects cross-origin, protocol-relative, traversal, and malformed handoff paths fail-closed", async () => {
    const invalidPaths = [
      "//evil.com/handoff",
      "https://evil.com/handoff",
      "http://evil.com/handoff",
      "/\\evil.com/handoff",
      "/cloud/../evil",
      "/cloud/./handoff",
      "/cloud/handoff?foo=bar",
      "/cloud/handoff#frag",
      "/cloud/handoff\r\nX-Injected: 1",
      "/cloud/handoff\u0000",
      "/cloud/handoff with-space",
      "",
      "cloud/connections/handoff",
    ];

    for (const invalidPath of invalidPaths) {
      const request = vi.fn();
      await expect(prepareOAuthNavigation({
        authorizationUrl: "https://provider.example.test/authorize",
        handoff: {
          kind: "paperclip_cloud",
          session: SESSION,
          handoffPath: invalidPath,
        },
      }, { request: request as typeof fetch })).rejects.toMatchObject({ code: "invalid_handoff" });
      expect(request).not.toHaveBeenCalled();

      await expect(prepareOAuthNavigation({
        authorizationUrl: "https://provider.example.test/authorize",
        handoff: {
          kind: "paperclip_cloud",
          session: SESSION,
          reauthPath: invalidPath,
        },
      }, { request: request as typeof fetch })).rejects.toMatchObject({ code: "invalid_handoff" });
      expect(request).not.toHaveBeenCalled();
    }
  });

  it("retries one transient failure with the identical opaque session", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ authorizationUrl: "https://provider.example.test/authorize" }));

    await prepareOAuthNavigation({
      authorizationUrl: "https://my.example.test/connections/confirm",
      handoff: { kind: "paperclip_cloud", session: SESSION },
    }, { request });

    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]?.[1]?.body).toBe(request.mock.calls[1]?.[1]?.body);
  });

  it("accepts only the fixed same-origin reauthentication route", async () => {
    const request = vi.fn(async () => Response.json({
      error: "RECENT_LOGIN_REQUIRED",
      reauthenticationUrl: `${window.location.origin}/cloud/connections/reauth?session=${SESSION}`,
    }, { status: 401 }));

    await expect(prepareOAuthNavigation({
      authorizationUrl: "https://my.example.test/connections/confirm",
      handoff: { kind: "paperclip_cloud", session: SESSION },
    }, { request: request as typeof fetch })).resolves.toMatchObject({ kind: "reauthentication" });

    request.mockResolvedValueOnce(Response.json({
      error: "RECENT_LOGIN_REQUIRED",
      reauthenticationUrl: `https://evil.example/cloud/connections/reauth?session=${SESSION}`,
    }, { status: 401 }));
    await expect(prepareOAuthNavigation({
      authorizationUrl: "https://my.example.test/connections/confirm",
      handoff: { kind: "paperclip_cloud", session: SESSION },
    }, { request: request as typeof fetch })).rejects.toMatchObject({ code: "forbidden" });
  });

  it("rejects malformed descriptors without making a request", async () => {
    const request = vi.fn();
    await expect(prepareOAuthNavigation({
      authorizationUrl: "https://provider.example.test/authorize",
      handoff: { kind: "paperclip_cloud", session: "bad session" },
    }, { request: request as typeof fetch })).rejects.toBeInstanceOf(OAuthHandoffError);
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps the opaque handoff and optional custom paths in per-tab storage for reauthentication resume", () => {
    savePendingCloudHandoff(SESSION);
    expect(readPendingCloudHandoff()).toEqual({ kind: "paperclip_cloud", session: SESSION });
    clearPendingCloudHandoff();
    expect(readPendingCloudHandoff()).toBeNull();

    savePendingCloudHandoff({
      kind: "paperclip_cloud",
      session: SESSION,
      handoffPath: "/_plugins/connectors/oauth/handoff",
      reauthPath: "/_plugins/connectors/oauth/reauth",
    });
    expect(readPendingCloudHandoff()).toEqual({
      kind: "paperclip_cloud",
      session: SESSION,
      handoffPath: "/_plugins/connectors/oauth/handoff",
      reauthPath: "/_plugins/connectors/oauth/reauth",
    });
    clearPendingCloudHandoff();
    expect(readPendingCloudHandoff()).toBeNull();
  });

  it("keeps direct and legacy OAuth on the validated authorization URL", async () => {
    await expect(prepareOAuthNavigation({
      authorizationUrl: "https://provider.example.test/authorize",
    })).resolves.toMatchObject({ kind: "authorization", host: "provider.example.test" });
  });

  it("honors validated custom same-origin handoffPath and reauthPath from broker plugins", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({
        error: "RECENT_LOGIN_REQUIRED",
        reauthenticationUrl: `${window.location.origin}/plugin/oauth/reauth?session=${SESSION}`,
      }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({
        authorizationUrl: "https://provider.example.test/authorize?state=custom",
      }));

    const customHandoff = {
      kind: "tenant_background" as const,
      session: SESSION,
      handoffPath: "/plugin/oauth/handoff",
      reauthPath: "/plugin/oauth/reauth",
    };

    const reauthTarget = await prepareOAuthNavigation({
      authorizationUrl: "https://broker.example.test/connections/confirm",
      handoff: customHandoff,
    }, { request: request as typeof fetch });
    expect(request).toHaveBeenNthCalledWith(1, "/plugin/oauth/handoff", expect.objectContaining({
      method: "POST",
      credentials: "include",
      body: JSON.stringify({ session: SESSION }),
    }));
    expect(reauthTarget).toMatchObject({
      kind: "reauthentication",
      url: `${window.location.origin}/plugin/oauth/reauth?session=${SESSION}`,
    });

    savePendingCloudHandoff(customHandoff);
    expect(readPendingCloudHandoff()).toEqual(customHandoff);

    const authTarget = await prepareOAuthNavigation({
      authorizationUrl: "",
      handoff: readPendingCloudHandoff()!,
    }, { request: request as typeof fetch });
    expect(request).toHaveBeenNthCalledWith(2, "/plugin/oauth/handoff", expect.anything());
    expect(authTarget).toMatchObject({ kind: "authorization", host: "provider.example.test" });

    // Reject unsafe custom handoff paths
    await expect(prepareOAuthNavigation({
      authorizationUrl: "https://provider.example.test/authorize",
      handoff: { kind: "tenant_background", session: SESSION, handoffPath: "//evil.example/steal" },
    }, { request: request as typeof fetch })).rejects.toBeInstanceOf(OAuthHandoffError);
  });
});
