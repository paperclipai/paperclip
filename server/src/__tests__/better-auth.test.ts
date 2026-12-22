import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BetterAuthOptions } from "better-auth";
import { getCookies } from "better-auth/cookies";
import { createDb } from "@paperclipai/db";
import * as betterAuthModule from "../auth/better-auth.js";
import type { Config } from "../config.js";
import {
  buildBetterAuthAdvancedOptions,
  buildBetterAuthRateLimitOptions,
  createBetterAuthHandler,
  createBetterAuthInstance,
  deriveAuthCookiePrefix,
  deriveAuthTrustedOrigins,
  legacyAccountIssuerForCreate,
  resolveBetterAuthSession,
  resolveBetterAuthSessionFromHeaders,
  shouldDisableSecureAuthCookies,
} from "../auth/better-auth.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const ORIGINAL_INSTANCE_ID = process.env.PAPERCLIP_INSTANCE_ID;
const ORIGINAL_PUBLIC_URL = process.env.PAPERCLIP_PUBLIC_URL;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  if (ORIGINAL_INSTANCE_ID === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
  else process.env.PAPERCLIP_INSTANCE_ID = ORIGINAL_INSTANCE_ID;
  if (ORIGINAL_PUBLIC_URL === undefined) delete process.env.PAPERCLIP_PUBLIC_URL;
  else process.env.PAPERCLIP_PUBLIC_URL = ORIGINAL_PUBLIC_URL;
});

describe("Better Auth legacy account issuer", () => {
  it("keeps credential identities readable by the previous credential reader", () => {
    expect(legacyAccountIssuerForCreate({ providerId: "credential" })).toBe("local:credential");
  });
  it("preserves a trusted internal OAuth issuer without normalizing its identity", () => {
    expect(legacyAccountIssuerForCreate({ providerId: "google", issuer: "https://accounts.google.com" }))
      .toBe("https://accounts.google.com");
    expect(legacyAccountIssuerForCreate({ providerId: "custom", issuer: "local:oauth:custom" }))
      .toBe("local:oauth:custom");
  });
  it("does not invent a legacy issuer for unconfigured or dynamic providers", () => {
    expect(legacyAccountIssuerForCreate({ providerId: "unknown" })).toBeNull();
    expect(legacyAccountIssuerForCreate({ providerId: "google", issuer: " " })).toBeNull();
  });
});

describe("Better Auth cookie scoping", () => {
  it("derives an instance-scoped cookie prefix", () => {
    expect(deriveAuthCookiePrefix("default")).toBe("paperclip-default");
    expect(deriveAuthCookiePrefix("PAP-1601-worktree")).toBe("paperclip-PAP-1601-worktree");
  });

  it("uses PAPERCLIP_INSTANCE_ID for the Better Auth cookie prefix", () => {
    process.env.PAPERCLIP_INSTANCE_ID = "sat-worktree";

    const advanced = buildBetterAuthAdvancedOptions({ disableSecureCookies: false });

    expect(advanced).toEqual({
      cookiePrefix: "paperclip-sat-worktree",
      ipAddress: {
        ipAddressHeaders: ["x-paperclip-verified-client-ip"],
      },
    });
    expect(getCookies({ advanced } as BetterAuthOptions).sessionToken.name).toMatch(
      /paperclip-sat-worktree\.session_token$/,
    );
  });

  it("keeps local http auth cookies non-secure while preserving the scoped prefix", () => {
    process.env.PAPERCLIP_INSTANCE_ID = "pap-worktree";

    expect(buildBetterAuthAdvancedOptions({ disableSecureCookies: true })).toEqual({
      cookiePrefix: "paperclip-pap-worktree",
      useSecureCookies: false,
      ipAddress: {
        ipAddressHeaders: ["x-paperclip-verified-client-ip"],
      },
    });
    expect(getCookies({
      advanced: buildBetterAuthAdvancedOptions({ disableSecureCookies: true }),
    } as BetterAuthOptions).sessionToken.name).toBe("paperclip-pap-worktree.session_token");
  });

  it("enables Better Auth rate limiting for authenticated private instances by default", () => {
    expect(buildBetterAuthRateLimitOptions({
      deploymentMode: "authenticated",
      deploymentExposure: "private",
    })).toEqual({ enabled: true });
  });

  it("keeps Better Auth rate limiting enabled for authenticated public instances", () => {
    expect(buildBetterAuthRateLimitOptions({
      deploymentMode: "authenticated",
      deploymentExposure: "public",
    })).toEqual({ enabled: true });
  });

  it("allows an explicit Better Auth rate-limit override", () => {
    expect(buildBetterAuthRateLimitOptions({
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      override: "true",
    })).toEqual({ enabled: true });

    expect(buildBetterAuthRateLimitOptions({
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      override: "false",
    })).toEqual({ enabled: false });
  });

  it("disables secure cookies for authenticated private auto-origin dev servers", () => {
    expect(shouldDisableSecureAuthCookies({
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      authBaseUrlMode: "auto",
      authPublicBaseUrl: undefined,
      publicUrl: undefined,
    })).toBe(true);
  });

  it("keeps secure cookies for authenticated public auto-origin servers", () => {
    expect(shouldDisableSecureAuthCookies({
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      authBaseUrlMode: "auto",
      authPublicBaseUrl: undefined,
      publicUrl: undefined,
    })).toBe(false);
  });

  it("uses an explicit public URL when deciding whether secure cookies are required", () => {
    expect(shouldDisableSecureAuthCookies({
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      authBaseUrlMode: "auto",
      authPublicBaseUrl: undefined,
      publicUrl: "https://paperclip.example.test",
    })).toBe(false);

    expect(shouldDisableSecureAuthCookies({
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      authBaseUrlMode: "explicit",
      authPublicBaseUrl: "http://paperclip.local.test:3100",
      publicUrl: undefined,
    })).toBe(true);
  });

  it("disables secure cookies when no canonical public auth URL is configured", () => {
    delete process.env.PAPERCLIP_PUBLIC_URL;

    expect(shouldDisableSecureAuthCookies({
      deploymentMode: "authenticated",
      authBaseUrlMode: "auto",
      authPublicBaseUrl: undefined,
    } as Parameters<typeof shouldDisableSecureAuthCookies>[0])).toBe(true);
  });

  it("derives secure cookie behavior from the configured public auth URL", () => {
    delete process.env.PAPERCLIP_PUBLIC_URL;

    expect(shouldDisableSecureAuthCookies({
      deploymentMode: "authenticated",
      authBaseUrlMode: "explicit",
      authPublicBaseUrl: "http://paperclip-dev:46259",
    } as Parameters<typeof shouldDisableSecureAuthCookies>[0])).toBe(true);
    expect(shouldDisableSecureAuthCookies({
      deploymentMode: "authenticated",
      authBaseUrlMode: "explicit",
      authPublicBaseUrl: "https://paperclip.example.test",
    } as Parameters<typeof shouldDisableSecureAuthCookies>[0])).toBe(false);
  });

  it("uses the caller-resolved public URL for cookie security", () => {
    process.env.PAPERCLIP_PUBLIC_URL = "https://ignored.example.test";

    expect(shouldDisableSecureAuthCookies({
      deploymentMode: "authenticated",
      authBaseUrlMode: "explicit",
      authPublicBaseUrl: "https://paperclip.example.test",
      publicUrl: "http://paperclip-dev:46259",
    } as Parameters<typeof shouldDisableSecureAuthCookies>[0])).toBe(true);
  });

  it("disables secure cookies for private authenticated auto mode without a public URL", () => {
    expect(shouldDisableSecureAuthCookies({
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      authBaseUrlMode: "auto",
      authPublicBaseUrl: undefined,
    })).toBe(true);
  });

  it("disables secure cookies for explicit HTTP public URLs", () => {
    expect(shouldDisableSecureAuthCookies({
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      authBaseUrlMode: "explicit",
      authPublicBaseUrl: "http://board.example.test:3101",
    })).toBe(true);
  });

  it("keeps secure cookies for explicit HTTPS public URLs", () => {
    expect(shouldDisableSecureAuthCookies({
      deploymentMode: "authenticated",
      deploymentExposure: "public",
      authBaseUrlMode: "explicit",
      authPublicBaseUrl: "https://board.example.test",
    })).toBe(false);
  });

  it("disables secure cookies only for HTTP loopback requests in a managed HTTPS runtime", () => {
    const managedRuntimeInput = {
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      authBaseUrlMode: "explicit",
      authPublicBaseUrl: "https://worktree.example.test",
      publicUrl: "https://worktree.example.test",
      managedRuntimePublicUrl: "https://worktree.example.test",
    } as const;

    expect(shouldDisableSecureAuthCookies({
      ...managedRuntimeInput,
      requestUrl: "http://127.0.0.1:42013/api/auth/sign-in/email",
    } as Parameters<typeof shouldDisableSecureAuthCookies>[0])).toBe(true);
    expect(shouldDisableSecureAuthCookies({
      ...managedRuntimeInput,
      requestUrl: "https://worktree.example.test/api/auth/sign-in/email",
    } as Parameters<typeof shouldDisableSecureAuthCookies>[0])).toBe(false);
    expect(shouldDisableSecureAuthCookies({
      ...managedRuntimeInput,
      managedRuntimePublicUrl: undefined,
      requestUrl: "http://127.0.0.1:42013/api/auth/sign-in/email",
    } as Parameters<typeof shouldDisableSecureAuthCookies>[0])).toBe(false);
    expect(shouldDisableSecureAuthCookies({
      ...managedRuntimeInput,
      requestUrl: "http://board.example.test:42013/api/auth/sign-in/email",
    } as Parameters<typeof shouldDisableSecureAuthCookies>[0])).toBe(false);
  });

  it("adds hostname port variants for authenticated mode on non-default ports", () => {
    const trustedOrigins = deriveAuthTrustedOrigins({
      deploymentMode: "authenticated",
      authBaseUrlMode: "auto",
      authPublicBaseUrl: undefined,
      allowedHostnames: ["Board.Example.Test"],
      port: 3101,
    } as Parameters<typeof deriveAuthTrustedOrigins>[0]);

    expect(trustedOrigins).toEqual(expect.arrayContaining([
      "https://board.example.test",
      "http://board.example.test",
      "https://board.example.test:3101",
      "http://board.example.test:3101",
    ]));
  });

  it("prefers an explicit resolved listen port over the configured port", () => {
    const trustedOrigins = deriveAuthTrustedOrigins({
      deploymentMode: "authenticated",
      authBaseUrlMode: "auto",
      authPublicBaseUrl: undefined,
      allowedHostnames: ["board.example.test"],
      port: 3100,
    } as Parameters<typeof deriveAuthTrustedOrigins>[0], { listenPort: 3101 });

    expect(trustedOrigins).toEqual(expect.arrayContaining([
      "https://board.example.test:3101",
      "http://board.example.test:3101",
    ]));
    expect(trustedOrigins).not.toContain("https://board.example.test:3100");
    expect(trustedOrigins).not.toContain("http://board.example.test:3100");
  });
});

describe("Better Auth proxy-validated client IP forwarding", () => {
  it("strips spoofed client IP headers when trust proxy is unset and forwards Express-validated req.ip behind trusted proxies", async () => {
    const capturedHeaders: Headers[] = [];
    const fakeAuth = {
      handler: async (webReq: Request) => {
        capturedHeaders.push(webReq.headers);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          capturedHeaders.push(headers);
          return null;
        },
      },
    };

    const untrustedApp = express();
    untrustedApp.all("/api/auth/*authPath", createBetterAuthHandler(fakeAuth as never));
    untrustedApp.get("/session", async (req, res) => {
      await resolveBetterAuthSession(fakeAuth as never, req);
      res.status(204).end();
    });

    await request(untrustedApp)
      .post("/api/auth/sign-in/email")
      .set("X-Forwarded-For", "203.0.113.99")
      .set("X-Paperclip-Verified-Client-Ip", "203.0.113.99")
      .send({});
    await request(untrustedApp)
      .get("/session")
      .set("X-Forwarded-For", "203.0.113.99")
      .set("X-Paperclip-Verified-Client-Ip", "203.0.113.99");

    expect(capturedHeaders).toHaveLength(2);
    expect(["127.0.0.1", "::1"]).toContain(capturedHeaders[0]!.get("x-paperclip-verified-client-ip"));
    expect(["127.0.0.1", "::1"]).toContain(capturedHeaders[1]!.get("x-paperclip-verified-client-ip"));

    capturedHeaders.length = 0;
    const trustedProxyApp = express();
    trustedProxyApp.set("trust proxy", ["loopback", "uniquelocal"]);
    trustedProxyApp.all("/api/auth/*authPath", createBetterAuthHandler(fakeAuth as never));

    await request(trustedProxyApp)
      .post("/api/auth/sign-in/email")
      .set("X-Forwarded-For", "198.51.100.11, 10.0.0.1")
      .set("X-Paperclip-Verified-Client-Ip", "203.0.113.1")
      .send({});
    await request(trustedProxyApp)
      .post("/api/auth/sign-in/email")
      .set("X-Forwarded-For", "198.51.100.12, 10.0.0.1")
      .send({});

    expect(capturedHeaders).toHaveLength(2);
    expect(capturedHeaders[0]!.get("x-paperclip-verified-client-ip")).toBe("198.51.100.11");
    expect(capturedHeaders[1]!.get("x-paperclip-verified-client-ip")).toBe("198.51.100.12");

    const normalizeIp = (betterAuthModule as Record<string, unknown>).normalizeClientIpForBetterAuth as
      | ((value: string | undefined | null) => string | null)
      | undefined;
    expect(normalizeIp).toEqual(expect.any(Function));
    expect(normalizeIp!("::ffff:198.51.100.42")).toBe("198.51.100.42");
    expect(normalizeIp!("2001:db8::1%en0")).toBe("2001:db8::1");
  });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Better Auth session cache and invalidation", () => {
  it("coalesces a burst of 40 concurrent calls and serves within the 3s TTL with a single getSession call", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2099-01-01T00:00:00.000Z"));

    const deferred = createDeferred<{
      session: { id: string; userId: string; expiresAt: Date };
      user: { id: string; email: string; name: string };
    }>();
    const getSession = vi.fn().mockImplementation(() => deferred.promise);
    const fakeAuth = {
      handler: async () => new Response(null, { status: 200 }),
      api: { getSession },
    };

    const burstPromises = Array.from({ length: 40 }, (_, index) =>
      resolveBetterAuthSessionFromHeaders(
        fakeAuth,
        new Headers({
          host: "board.example.test",
          cookie: `theme=mode-${index}; paperclip-default.session_token=tok-burst-1`,
        }),
      ),
    );

    expect(getSession).toHaveBeenCalledTimes(1);

    deferred.resolve({
      session: {
        id: "sess-1",
        userId: "user-1",
        expiresAt: new Date("2099-01-02T00:00:00.000Z"),
      },
      user: { id: "user-1", email: "user1@example.test", name: "User One" },
    });

    const burstResults = await Promise.all(burstPromises);
    expect(burstResults).toHaveLength(40);
    for (const res of burstResults) {
      expect(res).toEqual({
        session: { id: "sess-1", userId: "user-1" },
        user: { id: "user-1", email: "user1@example.test", name: "User One" },
      });
    }

    burstResults[0]!.user!.email = "mutated@example.test";
    burstResults[0]!.session!.userId = "mutated-user";

    const warmHit = await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({
        host: "board.example.test",
        cookie: "paperclip-default.session_token=tok-burst-1; unrelated=abc",
      }),
    );
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(warmHit).toEqual({
      session: { id: "sess-1", userId: "user-1" },
      user: { id: "user-1", email: "user1@example.test", name: "User One" },
    });

    warmHit!.user!.name = "Mutated Name";
    const secondWarmHit = await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({
        host: "board.example.test",
        cookie: "paperclip-default.session_token=tok-burst-1",
      }),
    );
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(secondWarmHit?.user?.name).toBe("User One");

    vi.advanceTimersByTime(3_001);
    await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({
        host: "board.example.test",
        cookie: "paperclip-default.session_token=tok-burst-1",
      }),
    );
    expect(getSession).toHaveBeenCalledTimes(2);
  });

  it("never serves an expired session.expiresAt from cache", async () => {
    vi.useFakeTimers();
    const baseNow = new Date("2099-01-01T00:00:00.000Z").getTime();
    vi.setSystemTime(baseNow);

    const getSession = vi
      .fn()
      .mockResolvedValueOnce({
        session: {
          id: "sess-already-expired",
          userId: "user-1",
          expiresAt: new Date(baseNow - 1_000),
        },
        user: { id: "user-1", email: "user1@example.test", name: "User One" },
      })
      .mockResolvedValueOnce({
        session: {
          id: "sess-short-lived",
          userId: "user-1",
          expiresAt: new Date(baseNow + 500),
        },
        user: { id: "user-1", email: "user1@example.test", name: "User One" },
      })
      .mockResolvedValueOnce(null);

    const fakeAuth = {
      handler: async () => new Response(null, { status: 200 }),
      api: { getSession },
    };
    const headers = new Headers({
      host: "board.example.test",
      cookie: "paperclip-default.session_token=tok-expiring",
    });

    await resolveBetterAuthSessionFromHeaders(fakeAuth, headers);
    expect(getSession).toHaveBeenCalledTimes(1);

    const shortLived = await resolveBetterAuthSessionFromHeaders(fakeAuth, headers);
    expect(getSession).toHaveBeenCalledTimes(2);
    expect(shortLived?.session?.id).toBe("sess-short-lived");

    vi.advanceTimersByTime(400);
    const stillValid = await resolveBetterAuthSessionFromHeaders(fakeAuth, headers);
    expect(getSession).toHaveBeenCalledTimes(2);
    expect(stillValid?.session?.id).toBe("sess-short-lived");

    vi.advanceTimersByTime(200);
    const expiredResult = await resolveBetterAuthSessionFromHeaders(fakeAuth, headers);
    expect(getSession).toHaveBeenCalledTimes(3);
    expect(expiredResult).toBeNull();
  });

  it("never caches null, rejected promises, empty cookies, or requests without a session cookie", async () => {
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("transient db error"))
      .mockResolvedValueOnce({
        session: { id: "sess-ok", userId: "user-2" },
        user: { id: "user-2", email: "user2@example.test", name: "User Two" },
      })
      .mockResolvedValue(null);

    const fakeAuth = {
      handler: async () => new Response(null, { status: 200 }),
      api: { getSession },
    };
    const validHeaders = new Headers({
      host: "board.example.test",
      cookie: "session_token=tok-invalid-first",
    });

    expect(await resolveBetterAuthSessionFromHeaders(fakeAuth, validHeaders)).toBeNull();
    await expect(resolveBetterAuthSessionFromHeaders(fakeAuth, validHeaders)).rejects.toThrow("transient db error");
    const recovered = await resolveBetterAuthSessionFromHeaders(fakeAuth, validHeaders);
    expect(recovered?.session?.id).toBe("sess-ok");
    expect(getSession).toHaveBeenCalledTimes(3);

    await resolveBetterAuthSessionFromHeaders(fakeAuth, new Headers({ host: "board.example.test" }));
    await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({ host: "board.example.test", cookie: "theme=dark; session_token=" }),
    );
    expect(getSession).toHaveBeenCalledTimes(5);
  });

  it("isolates loopback vs default cache keys and orders cookies deterministically", async () => {
    const getSession = vi.fn(async ({ headers }: { headers: Headers }) => ({
      session: {
        id: headers.get("host")?.startsWith("127.0.0.1") ? "sess-loopback" : "sess-public",
        userId: "user-1",
      },
      user: { id: "user-1", email: "user1@example.test", name: "User One" },
    }));
    const fakeAuth = {
      handler: async () => new Response(null, { status: 200 }),
      api: { getSession },
    };

    const publicHeaders = new Headers({
      host: "board.example.test",
      cookie: "__Secure-paperclip-default.session_token=s1; paperclip-default.session_token=s2",
    });
    const reorderedPublicHeaders = new Headers({
      host: "board.example.test",
      cookie: "paperclip-default.session_token=s2; __Secure-paperclip-default.session_token=s1",
    });
    const loopbackHeaders = new Headers({
      host: "127.0.0.1:3100",
      cookie: "paperclip-default.session_token=s2; __Secure-paperclip-default.session_token=s1",
    });

    expect((await resolveBetterAuthSessionFromHeaders(fakeAuth, publicHeaders))?.session?.id).toBe("sess-public");
    expect((await resolveBetterAuthSessionFromHeaders(fakeAuth, reorderedPublicHeaders))?.session?.id).toBe("sess-public");
    expect((await resolveBetterAuthSessionFromHeaders(fakeAuth, loopbackHeaders))?.session?.id).toBe("sess-loopback");
    expect(getSession).toHaveBeenCalledTimes(2);
  });

  it("evicts least-recently-used entries at max 1,024 entries", async () => {
    const getSession = vi.fn(async ({ headers }: { headers: Headers }) => {
      const cookie = headers.get("cookie") ?? "";
      return {
        session: { id: `sess-${cookie}`, userId: "user-1" },
        user: { id: "user-1", email: "user1@example.test", name: "User One" },
      };
    });
    const fakeAuth = {
      handler: async () => new Response(null, { status: 200 }),
      api: { getSession },
    };

    for (let i = 0; i < 1_024; i++) {
      await resolveBetterAuthSessionFromHeaders(
        fakeAuth,
        new Headers({ host: "board.example.test", cookie: `session_token=tok-${i}` }),
      );
    }
    expect(getSession).toHaveBeenCalledTimes(1_024);

    await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({ host: "board.example.test", cookie: "session_token=tok-0" }),
    );
    expect(getSession).toHaveBeenCalledTimes(1_024);

    await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({ host: "board.example.test", cookie: "session_token=tok-1024" }),
    );
    expect(getSession).toHaveBeenCalledTimes(1_025);

    await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({ host: "board.example.test", cookie: "session_token=tok-0" }),
    );
    expect(getSession).toHaveBeenCalledTimes(1_025);

    await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({ host: "board.example.test", cookie: "session_token=tok-1" }),
    );
    expect(getSession).toHaveBeenCalledTimes(1_026);
  });

  it("invalidates immediately at 0ms on POST /api/auth/sign-out including racing in-flight calls", async () => {
    let user1Active = true;
    let firstInFlightDeferred: ReturnType<typeof createDeferred<unknown>> | null = null;
    const signOutEntered = createDeferred<void>();
    const signOutDeferred = createDeferred<Response>();

    const getSession = vi.fn(async ({ headers }: { headers: Headers }) => {
      const cookie = headers.get("cookie") ?? "";
      if (cookie.includes("tok-user-2")) {
        return {
          session: { id: "sess-2", userId: "user-2" },
          user: { id: "user-2", email: "user2@example.test", name: "User Two" },
        };
      }
      if (firstInFlightDeferred) {
        const pending = firstInFlightDeferred;
        firstInFlightDeferred = null;
        return pending.promise;
      }
      return user1Active
        ? {
            session: { id: "sess-1", userId: "user-1" },
            user: { id: "user-1", email: "user1@example.test", name: "User One" },
          }
        : null;
    });

    const fakeAuth = {
      handler: vi.fn(async (webReq: Request) => {
        if (new URL(webReq.url).pathname === "/api/auth/sign-out") {
          user1Active = false;
          signOutEntered.resolve();
          return signOutDeferred.promise;
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
      api: { getSession },
    };

    const app = express();
    app.all("/api/auth/{*authPath}", createBetterAuthHandler(fakeAuth as never));
    app.get("/session", async (req, res) => {
      const result = await resolveBetterAuthSession(fakeAuth as never, req);
      res.status(200).json({ session: result });
    });

    const user2Initial = await request(app)
      .get("/session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-user-2");
    expect(user2Initial.body.session?.user?.id).toBe("user-2");

    const inFlightDeferred = createDeferred<unknown>();
    firstInFlightDeferred = inFlightDeferred;
    const racingReadPromise = resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({
        host: "board.example.test",
        cookie: "paperclip-default.session_token=tok-user-1",
      }),
    );

    const signOutPromise = request(app)
      .post("/api/auth/sign-out")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-user-1")
      .then((res) => res);

    await signOutEntered.promise;

    inFlightDeferred.resolve({
      session: { id: "sess-1", userId: "user-1" },
      user: { id: "user-1", email: "user1@example.test", name: "User One" },
    });
    const racingResult = await racingReadPromise;
    expect(racingResult?.user?.id).toBe("user-1");

    const postSignOutDuringPending = await request(app)
      .get("/session")
      .set("Host", "127.0.0.1:3100")
      .set("Cookie", "paperclip-default.session_token=tok-user-1");
    expect(postSignOutDuringPending.body.session).toBeNull();

    signOutDeferred.resolve(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    expect((await signOutPromise).status).toBe(200);

    const afterSignOut = await request(app)
      .get("/session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-user-1");
    expect(afterSignOut.body.session).toBeNull();

    const callsBeforeUser2Check = getSession.mock.calls.length;
    const user2StillCached = await request(app)
      .get("/session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-user-2");
    expect(user2StillCached.body.session?.user?.id).toBe("user-2");
    expect(getSession).toHaveBeenCalledTimes(callsBeforeUser2Check);
  });

  it("invalidates all sessions at 0ms on POST /api/auth/revoke-session and mutating GET paths, but not on GET /api/auth/get-session", async () => {
    let revoked = false;
    let racingDeferred: ReturnType<typeof createDeferred<unknown>> | null = null;
    const revokeEntered = createDeferred<void>();
    const revokeDeferred = createDeferred<Response>();

    const getSession = vi.fn(async ({ headers }: { headers: Headers }) => {
      const cookie = headers.get("cookie") ?? "";
      if (racingDeferred && cookie.includes("tok-a")) {
        const pending = racingDeferred;
        racingDeferred = null;
        return pending.promise;
      }
      if (revoked) return null;
      return {
        session: { id: `sess-${cookie}`, userId: "user-a" },
        user: { id: "user-a", email: "usera@example.test", name: "User A" },
      };
    });

    const fakeAuth = {
      handler: vi.fn(async (webReq: Request) => {
        if (new URL(webReq.url).pathname === "/api/auth/revoke-session") {
          revoked = true;
          revokeEntered.resolve();
          return revokeDeferred.promise;
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
      api: { getSession },
    };

    const app = express();
    app.all("/api/auth/{*authPath}", createBetterAuthHandler(fakeAuth as never));
    app.get("/session", async (req, res) => {
      const result = await resolveBetterAuthSession(fakeAuth as never, req);
      res.status(200).json({ session: result });
    });

    await request(app)
      .get("/session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-b");
    expect(getSession).toHaveBeenCalledTimes(1);

    await request(app)
      .get("/api/auth/get-session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-b");
    await request(app)
      .get("/session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-b");
    expect(getSession).toHaveBeenCalledTimes(1);

    const inFlightRevokeDeferred = createDeferred<unknown>();
    racingDeferred = inFlightRevokeDeferred;
    const racingRead = resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({ host: "board.example.test", cookie: "paperclip-default.session_token=tok-a" }),
    );

    const revokePromise = request(app)
      .post("/api/auth/revoke-session")
      .set("Host", "board.example.test")
      .send({ token: "tok-b" })
      .then((res) => res);

    await revokeEntered.promise;

    inFlightRevokeDeferred.resolve({
      session: { id: "sess-stale", userId: "user-a" },
      user: { id: "user-a", email: "usera@example.test", name: "User A" },
    });
    await racingRead;

    revokeDeferred.resolve(
      new Response(JSON.stringify({ status: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    expect((await revokePromise).status).toBe(200);

    const tokAAfterRevoke = await request(app)
      .get("/session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-a");
    const tokBAfterRevoke = await request(app)
      .get("/session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-b");
    expect(tokAAfterRevoke.body.session).toBeNull();
    expect(tokBAfterRevoke.body.session).toBeNull();

    revoked = false;
    await request(app)
      .get("/session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-b");
    const callsBeforeCallback = getSession.mock.calls.length;
    await request(app)
      .get("/api/auth/callback/google?code=123")
      .set("Host", "board.example.test");
    await request(app)
      .get("/session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-b");
    expect(getSession).toHaveBeenCalledTimes(callsBeforeCallback + 1);
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("Better Auth session cache against embedded Postgres", () => {
  const origin = "http://127.0.0.1:41997";
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-better-auth-cache-");
    db = createDb(database.connectionString);
  }, 30_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  it("cuts a 40-request burst from 80 SQL queries down to 2 and invalidates immediately on sign-out", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "better-auth-session-cache-test-secret");
    vi.stubEnv("PAPERCLIP_AUTH_RATE_LIMIT_ENABLED", "false");

    const auth = createBetterAuthInstance(
      db,
      {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        authBaseUrlMode: "explicit",
        authPublicBaseUrl: origin,
        authDisableSignUp: false,
        allowedHostnames: ["127.0.0.1"],
        port: 41997,
      } as unknown as Config,
      [origin],
    );

    const app = express();
    app.all("/api/auth/{*authPath}", createBetterAuthHandler(auth));
    app.get("/session-check", async (req, res) => {
      const session = await resolveBetterAuthSession(auth, req);
      res.status(200).json({ userId: session?.user?.id ?? null });
    });

    const signUp = await request(app)
      .post("/api/auth/sign-up/email")
      .set("origin", origin)
      .send({
        email: "cache-burst@example.test",
        password: "correct-horse-battery-staple",
        name: "Cache Burst",
      });
    expect(signUp.status).toBe(200);

    const rawSetCookie = signUp.headers["set-cookie"];
    const setCookies = Array.isArray(rawSetCookie) ? rawSetCookie : rawSetCookie ? [rawSetCookie] : [];
    const sessionCookie = setCookies.find((cookie) => cookie.includes("session_token="))?.split(";", 1)[0];
    expect(sessionCookie).toBeTruthy();

    const capturedQueries: string[] = [];
    const prevDebug = db.$client.options.debug;
    db.$client.options.debug = (_connection, query) => {
      const trimmed = query.trim();
      if (/^select /i.test(trimmed) && !/pg_catalog\.pg_type/i.test(trimmed)) {
        capturedQueries.push(trimmed);
      }
    };

    try {
      const burst = await Promise.all(
        Array.from({ length: 40 }, () =>
          request(app)
            .get("/session-check")
            .set("Host", "127.0.0.1:41997")
            .set("Cookie", sessionCookie!),
        ),
      );
      for (const res of burst) {
        expect(res.status).toBe(200);
        expect(res.body.userId).toBe(signUp.body.user.id);
      }

      const sessionAndUserSelects = capturedQueries.filter(
        (query) => /from "session"/i.test(query) || /from "user"/i.test(query),
      );
      expect(sessionAndUserSelects.length).toBeLessThanOrEqual(2);
      expect(sessionAndUserSelects.length).toBeGreaterThan(0);

      capturedQueries.length = 0;
      const warmRes = await request(app)
        .get("/session-check")
        .set("Host", "127.0.0.1:41997")
        .set("Cookie", sessionCookie!);
      expect(warmRes.body.userId).toBe(signUp.body.user.id);
      expect(capturedQueries).toHaveLength(0);
    } finally {
      db.$client.options.debug = prevDebug;
    }

    const signOut = await request(app)
      .post("/api/auth/sign-out")
      .set("origin", origin)
      .set("Host", "127.0.0.1:41997")
      .set("Cookie", sessionCookie!);
    expect(signOut.status).toBe(200);

    const afterSignOut = await request(app)
      .get("/session-check")
      .set("Host", "127.0.0.1:41997")
      .set("Cookie", sessionCookie!);
    expect(afterSignOut.body.userId).toBeNull();
  });
});
