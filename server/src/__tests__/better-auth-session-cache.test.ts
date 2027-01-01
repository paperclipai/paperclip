import { eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { authSessions, authUsers, createDb } from "@paperclipai/db";
import type { Config } from "../config.js";
import {
  createBetterAuthHandler,
  createBetterAuthInstance,
  resolveBetterAuthSession,
  resolveBetterAuthSessionFromHeaders,
} from "../auth/better-auth.js";
import { actorMiddleware } from "../middleware/auth.js";
import { authRoutes } from "../routes/auth.js";
import {
  cacheInvalidationBus,
  type PeerCacheInvalidationEnvelope,
} from "../services/cache-invalidation-bus.js";
import { ensureMembershipReadCacheHooks } from "../services/membership-read-cache.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  cacheInvalidationBus.resetForTests();
});

describe("Better Auth session cache and invalidation", () => {
  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
  });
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

  it("never caches null, rejected promises, empty cookies, or unrelated session_token cookies", async () => {
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("transient db error"))
      .mockResolvedValueOnce({
        session: { id: "sess-ok", userId: "user-2" },
        user: { id: "user-2", email: "user2@example.test", name: "User Two" },
      })
      .mockResolvedValue({
        session: { id: "sess-unkeyed", userId: "user-2" },
        user: { id: "user-2", email: "user2@example.test", name: "User Two" },
      });

    const fakeAuth = {
      handler: async () => new Response(null, { status: 200 }),
      api: { getSession },
    };
    const validHeaders = new Headers({
      host: "board.example.test",
      cookie: "paperclip-default.session_token=tok-invalid-first",
    });

    expect(await resolveBetterAuthSessionFromHeaders(fakeAuth, validHeaders)).toBeNull();
    await expect(resolveBetterAuthSessionFromHeaders(fakeAuth, validHeaders)).rejects.toThrow("transient db error");
    const recovered = await resolveBetterAuthSessionFromHeaders(fakeAuth, validHeaders);
    expect(recovered?.session?.id).toBe("sess-ok");
    expect(getSession).toHaveBeenCalledTimes(3);

    await resolveBetterAuthSessionFromHeaders(fakeAuth, new Headers({ host: "board.example.test" }));
    await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({ host: "board.example.test", cookie: "theme=dark; paperclip-default.session_token=" }),
    );
    await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({ host: "board.example.test", cookie: "other.session_token=junk" }),
    );
    await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({ host: "board.example.test", cookie: "session_token=bare-junk" }),
    );
    expect(getSession).toHaveBeenCalledTimes(7);
  });

  it("isolates loopback vs default cache keys, ignores unrelated .session_token cookies, and orders cookies deterministically", async () => {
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
      cookie: "__Secure-paperclip-default.session_token=s1; paperclip-default.session_token=s2; other.session_token=junk",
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
        new Headers({ host: "board.example.test", cookie: `paperclip-default.session_token=tok-${i}` }),
      );
    }
    expect(getSession).toHaveBeenCalledTimes(1_024);

    await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({ host: "board.example.test", cookie: "paperclip-default.session_token=tok-0" }),
    );
    expect(getSession).toHaveBeenCalledTimes(1_024);

    await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({ host: "board.example.test", cookie: "paperclip-default.session_token=tok-1024" }),
    );
    expect(getSession).toHaveBeenCalledTimes(1_025);

    await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({ host: "board.example.test", cookie: "paperclip-default.session_token=tok-0" }),
    );
    expect(getSession).toHaveBeenCalledTimes(1_025);

    await resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({ host: "board.example.test", cookie: "paperclip-default.session_token=tok-1" }),
    );
    expect(getSession).toHaveBeenCalledTimes(1_026);
  });

  it("flushes cached sessions at 0ms on POST /api/auth/sign-out including racing calls and alias .session_token cookies", async () => {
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

    const user1AliasWarm = await request(app)
      .get("/session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-user-1-alias; other.session_token=junk");
    expect(user1AliasWarm.body.session?.user?.id).toBe("user-1");

    const inFlightDeferred = createDeferred<unknown>();
    firstInFlightDeferred = inFlightDeferred;
    const racingReadPromise = resolveBetterAuthSessionFromHeaders(
      fakeAuth,
      new Headers({
        host: "board.example.test",
        cookie: "paperclip-default.session_token=tok-user-1; other.session_token=junk",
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
      .set("Cookie", "paperclip-default.session_token=tok-user-1; other.session_token=junk");
    expect(postSignOutDuringPending.body.session).toBeNull();

    signOutDeferred.resolve(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    expect((await signOutPromise).status).toBe(200);

    const afterSignOutWithAlias = await request(app)
      .get("/session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-user-1-alias; other.session_token=junk");
    expect(afterSignOutWithAlias.body.session).toBeNull();

    const callsBeforeUser2Recheck = getSession.mock.calls.length;
    const user2Refetched = await request(app)
      .get("/session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-user-2");
    expect(user2Refetched.body.session?.user?.id).toBe("user-2");
    expect(getSession).toHaveBeenCalledTimes(callsBeforeUser2Recheck + 1);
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

  it("leaves existing cached sessions intact on unauthenticated POST 404 and simulated 429 responses", async () => {
    const getSession = vi.fn(async () => ({
      session: { id: "sess-warm", userId: "user-warm" },
      user: { id: "user-warm", email: "warm@example.test", name: "Warm User" },
    }));

    const fakeAuth = {
      handler: vi.fn(async (webReq: Request) => {
        const pathname = new URL(webReq.url).pathname;
        if (pathname === "/api/auth/rate-limited") {
          return new Response(JSON.stringify({ error: "too_many_requests" }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ error: "not_found" }), {
          status: 404,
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

    const first = await request(app)
      .get("/session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-warm");
    expect(first.body.session?.user?.id).toBe("user-warm");
    expect(getSession).toHaveBeenCalledTimes(1);

    const notFoundRes = await request(app)
      .post("/api/auth/nonexistent")
      .set("Host", "board.example.test")
      .send({});
    expect(notFoundRes.status).toBe(404);

    const forgedCookieNotFoundRes = await request(app)
      .post("/api/auth/nonexistent")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=forged-garbage; other.session_token=junk")
      .send({});
    expect(forgedCookieNotFoundRes.status).toBe(404);

    const rateLimitedRes = await request(app)
      .post("/api/auth/rate-limited")
      .set("Host", "board.example.test")
      .send({});
    expect(rateLimitedRes.status).toBe(429);

    const stillWarm = await request(app)
      .get("/session")
      .set("Host", "board.example.test")
      .set("Cookie", "paperclip-default.session_token=tok-warm");
    expect(stillWarm.body.session?.user?.id).toBe("user-warm");
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it("invalidates cached sessions immediately when remote peer auth_users or auth_sessions bus events arrive", async () => {
    let user1Name = "User One Initial";
    const getSession = vi.fn(async ({ headers }: { headers: Headers }) => {
      const cookie = headers.get("cookie") ?? "";
      if (cookie.includes("tok-user-2")) {
        return {
          session: { id: "sess-2", userId: "user-2" },
          user: { id: "user-2", email: "user2@example.test", name: "User Two" },
        };
      }
      return {
        session: { id: "sess-1", userId: "user-1" },
        user: { id: "user-1", email: "user1@example.test", name: user1Name },
      };
    });

    const fakeAuth = {
      handler: async () => new Response(null, { status: 200 }),
      api: { getSession },
    };

    const user1Headers = new Headers({
      host: "board.example.test",
      cookie: "paperclip-default.session_token=tok-user-1",
    });
    const user2Headers = new Headers({
      host: "board.example.test",
      cookie: "paperclip-default.session_token=tok-user-2",
    });

    expect((await resolveBetterAuthSessionFromHeaders(fakeAuth, user1Headers))?.user?.name).toBe("User One Initial");
    expect((await resolveBetterAuthSessionFromHeaders(fakeAuth, user2Headers))?.user?.name).toBe("User Two");
    expect(getSession).toHaveBeenCalledTimes(2);

    user1Name = "User One Renamed";
    const userInvalidation = cacheInvalidationBus.receivePeerInvalidation(
      {
        version: 1,
        originBootId: "remote-peer-boot-1",
        originSeq: 1,
        emittedAtMs: Date.now(),
        scope: "auth_users",
        userId: "user-1",
      },
      { localBootId: "local-boot-1" },
    );
    expect(userInvalidation.applied).toBe(true);

    expect((await resolveBetterAuthSessionFromHeaders(fakeAuth, user1Headers))?.user?.name).toBe("User One Renamed");
    expect((await resolveBetterAuthSessionFromHeaders(fakeAuth, user2Headers))?.user?.name).toBe("User Two");
    expect(getSession).toHaveBeenCalledTimes(3);

    const sessionInvalidation = cacheInvalidationBus.receivePeerInvalidation(
      {
        version: 1,
        originBootId: "remote-peer-boot-1",
        originSeq: 2,
        emittedAtMs: Date.now(),
        scope: "auth_sessions",
      },
      { localBootId: "local-boot-1" },
    );
    expect(sessionInvalidation.applied).toBe(true);

    expect((await resolveBetterAuthSessionFromHeaders(fakeAuth, user2Headers))?.user?.name).toBe("User Two");
    expect(getSession).toHaveBeenCalledTimes(4);
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("Better Auth session cache against embedded Postgres", () => {
  const origin = "http://127.0.0.1:41997";
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let meter: ReturnType<typeof meterDatabaseStatements> | null = null;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-better-auth-cache-");
    db = createDb(database.connectionString);
    meter = meterDatabaseStatements(db, database.connectionString);
  }, 30_000);

  afterAll(async () => {
    meter?.uninstall();
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
  });

  function createTestAuth() {
    ensureMembershipReadCacheHooks(db);
    return createBetterAuthInstance(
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
  }

  function extractSessionCookie(rawSetCookie: string | string[] | undefined): string {
    const setCookies = Array.isArray(rawSetCookie) ? rawSetCookie : rawSetCookie ? [rawSetCookie] : [];
    const sessionCookie = setCookies.find((cookie) => cookie.includes("session_token="))?.split(";", 1)[0];
    expect(sessionCookie).toBeTruthy();
    return sessionCookie!;
  }

  it("cuts a 40-request burst to <=2 statements/waits and 0 on warm hits via meterDatabaseStatements, and invalidates on sign-out with alias cookies", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "better-auth-session-cache-test-secret");
    vi.stubEnv("PAPERCLIP_AUTH_RATE_LIMIT_ENABLED", "false");

    const auth = createTestAuth();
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
    const sessionCookie = extractSessionCookie(signUp.headers["set-cookie"]);

    const beforeBurst = meter!.read();
    const burst = await Promise.all(
      Array.from({ length: 40 }, () =>
        request(app)
          .get("/session-check")
          .set("Host", "127.0.0.1:41997")
          .set("Cookie", `${sessionCookie}; other.session_token=alias-junk`),
      ),
    );
    const afterBurst = meter!.read();

    for (const res of burst) {
      expect(res.status).toBe(200);
      expect(res.body.userId).toBe(signUp.body.user.id);
    }

    const burstStatements = afterBurst.statements - beforeBurst.statements;
    const burstWaits = afterBurst.waits - beforeBurst.waits;
    expect(burstStatements).toBeGreaterThan(0);
    expect(burstStatements).toBeLessThanOrEqual(2);
    expect(burstWaits).toBeGreaterThan(0);
    expect(burstWaits).toBeLessThanOrEqual(2);

    const beforeWarm = meter!.read();
    const warmRes = await request(app)
      .get("/session-check")
      .set("Host", "127.0.0.1:41997")
      .set("Cookie", sessionCookie);
    const afterWarm = meter!.read();

    expect(warmRes.body.userId).toBe(signUp.body.user.id);
    expect(afterWarm.statements - beforeWarm.statements).toBe(0);
    expect(afterWarm.waits - beforeWarm.waits).toBe(0);

    const signOut = await request(app)
      .post("/api/auth/sign-out")
      .set("origin", origin)
      .set("Host", "127.0.0.1:41997")
      .set("Cookie", sessionCookie);
    expect(signOut.status).toBe(200);

    const afterSignOut = await request(app)
      .get("/session-check")
      .set("Host", "127.0.0.1:41997")
      .set("Cookie", `${sessionCookie}; other.session_token=alias-junk`);
    expect(afterSignOut.body.userId).toBeNull();
  });

  it("updates resolved user.name and req.actor.userName immediately after PATCH /api/auth/profile and Drizzle authUsers/authSessions mutations", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "better-auth-session-cache-test-secret");
    vi.stubEnv("PAPERCLIP_AUTH_RATE_LIMIT_ENABLED", "false");

    const auth = createTestAuth();
    const broadcasted: PeerCacheInvalidationEnvelope[] = [];
    const detachTransport = cacheInvalidationBus.attachPeerTransport({
      localBootId: "local-profile-test",
      broadcast: (envelope) => {
        broadcasted.push(envelope);
      },
    });

    try {
      const app = express();
      app.use(express.json());
      app.use(
        actorMiddleware(db, {
          deploymentMode: "authenticated",
          resolveSession: (req) => resolveBetterAuthSession(auth, req),
        }),
      );
      app.use("/api/auth", authRoutes(db));
      app.all("/api/auth/{*authPath}", createBetterAuthHandler(auth));
      app.get("/actor-check", async (req, res) => {
        const session = await resolveBetterAuthSession(auth, req);
        res.status(200).json({
          actorUserName: req.actor.type === "board" ? req.actor.userName ?? null : null,
          sessionUserName: session?.user?.name ?? null,
          userId: session?.user?.id ?? null,
        });
      });

      const signUp = await request(app)
        .post("/api/auth/sign-up/email")
        .set("origin", origin)
        .send({
          email: "profile-edit@example.test",
          password: "correct-horse-battery-staple",
          name: "Initial Name",
        });
      expect(signUp.status).toBe(200);
      const userId = signUp.body.user.id as string;
      const sessionCookie = extractSessionCookie(signUp.headers["set-cookie"]);

      const initialActor = await request(app)
        .get("/actor-check")
        .set("Host", "127.0.0.1:41997")
        .set("Cookie", sessionCookie);
      expect(initialActor.status).toBe(200);
      expect(initialActor.body).toEqual({
        actorUserName: "Initial Name",
        sessionUserName: "Initial Name",
        userId,
      });

      broadcasted.length = 0;
      const patchRes = await request(app)
        .patch("/api/auth/profile")
        .set("origin", origin)
        .set("Host", "127.0.0.1:41997")
        .set("Cookie", sessionCookie)
        .send({ name: "Updated Name" });
      expect(patchRes.status).toBe(200);
      expect(patchRes.body.name).toBe("Updated Name");

      const afterProfilePatch = await request(app)
        .get("/actor-check")
        .set("Host", "127.0.0.1:41997")
        .set("Cookie", sessionCookie);
      expect(afterProfilePatch.status).toBe(200);
      expect(afterProfilePatch.body).toEqual({
        actorUserName: "Updated Name",
        sessionUserName: "Updated Name",
        userId,
      });
      expect(broadcasted.some((ev) => ev.scope === "auth_users" && ev.userId === userId)).toBe(true);

      broadcasted.length = 0;
      await db
        .update(authUsers)
        .set({ name: "Drizzle Updated Name", updatedAt: new Date() })
        .where(eq(authUsers.id, userId));

      const afterDrizzleUserUpdate = await request(app)
        .get("/actor-check")
        .set("Host", "127.0.0.1:41997")
        .set("Cookie", sessionCookie);
      expect(afterDrizzleUserUpdate.body).toEqual({
        actorUserName: "Drizzle Updated Name",
        sessionUserName: "Drizzle Updated Name",
        userId,
      });
      expect(broadcasted.some((ev) => ev.scope === "auth_users")).toBe(true);

      broadcasted.length = 0;
      await db.delete(authSessions).where(eq(authSessions.userId, userId));

      const afterDrizzleSessionDelete = await request(app)
        .get("/actor-check")
        .set("Host", "127.0.0.1:41997")
        .set("Cookie", sessionCookie);
      expect(afterDrizzleSessionDelete.body.userId).toBeNull();
      expect(broadcasted.some((ev) => ev.scope === "auth_sessions")).toBe(true);
    } finally {
      detachTransport();
    }
  });
});
