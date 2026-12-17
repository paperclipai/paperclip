import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { authRoutes } from "../routes/auth.js";
import { authUsers } from "@paperclipai/db";

function createSelectChain(rows: unknown[]) {
  const query = {
    leftJoin() {
      return query;
    },
    where() {
      return Promise.resolve(rows);
    },
  };
  return {
    from() {
      return query;
    },
  };
}

function createUpdateChain(row: unknown) {
  return {
    set(values: unknown) {
      return {
        where() {
          return {
            returning() {
              return Promise.resolve([{ ...(row as Record<string, unknown>), ...(values as Record<string, unknown>) }]);
            },
          };
        },
      };
    },
  };
}

function createDb(row: Record<string, unknown>) {
  return {
    select: () => createSelectChain([row]),
    update: () => createUpdateChain(row),
  } as any;
}

function createApp(
  actor: Express.Request["actor"],
  row: Record<string, unknown>,
  opts: { passkeyOrigin?: string | null } = {},
) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api/auth", authRoutes(createDb(row), opts));
  app.use(errorHandler);
  return app;
}

describe("auth routes", () => {
  const baseUser = {
    id: "user-1",
    name: "Jane Example",
    email: "jane@example.com",
    image: "https://example.com/jane.png",
  };
  const originalSentryDsn = process.env.SENTRY_DSN;
  const originalSentryDsnFrontend = process.env.SENTRY_DSN_FRONTEND;
  const originalSentryDsnBackend = process.env.SENTRY_DSN_BACKEND;

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalSentryDsn === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = originalSentryDsn;
    if (originalSentryDsnFrontend === undefined) delete process.env.SENTRY_DSN_FRONTEND;
    else process.env.SENTRY_DSN_FRONTEND = originalSentryDsnFrontend;
    if (originalSentryDsnBackend === undefined) delete process.env.SENTRY_DSN_BACKEND;
    else process.env.SENTRY_DSN_BACKEND = originalSentryDsnBackend;
  });

  it("returns the persisted user profile in the session payload", async () => {
    vi.stubEnv("SENTRY_ENVIRONMENT", undefined);
    delete process.env.SENTRY_DSN;
    const app = await createApp(
      {
        type: "board",
        userId: "user-1",
        source: "session",
      },
      baseUser,
    );

    const res = await request(app).get("/api/auth/get-session");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      session: {
        id: "paperclip:session:user-1",
        userId: "user-1",
      },
      user: baseUser,
      sentryDsn: null,
      sentryEnvironment: null,
      browserTracing: null,
      browserAnalytics: null,
      onboardingVariant: "baseline",
    });
  });

  it("returns the authenticated actor's user id verbatim, the id browser analytics identifies with", async () => {
    const actorId = "paperclip-id:uf2X8Ha4H9hNdAMnc1rOy91VIRos5pch";
    const actor = { type: "board", userId: actorId, source: "cloud_tenant" } as Express.Request["actor"];
    const res = await request(createApp(actor, { ...baseUser, id: actorId })).get("/api/auth/get-session");
    expect(res.status).toBe(200);
    // ProductAnalyticsGate calls identify(session.userId); server events use the actor id as distinct_id.
    expect(res.body.session.userId).toBe(actorId);
  });

  it("sends browserAnalytics only on Cloud with a PostHog token and the browser switch", async () => {
    const actor = { type: "board", userId: "user-1", source: "session" } as Express.Request["actor"];
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "tenant-token");
    vi.stubEnv("PAPERCLIP_CLOUD_STACK_ID", "stack-1");
    vi.stubEnv("PAPERCLIP_POSTHOG_PROJECT_TOKEN", "phc_test");
    vi.stubEnv("PAPERCLIP_POSTHOG_BROWSER_ENABLED", undefined);
    vi.stubEnv("PAPERCLIP_POSTHOG_REPLAY_WORK_CONTENT_ENABLED", undefined);

    const off = await request(createApp(actor, baseUser)).get("/api/auth/get-session");
    expect(off.status).toBe(200);
    expect(off.body.browserAnalytics).toBeNull();

    vi.stubEnv("PAPERCLIP_POSTHOG_BROWSER_ENABLED", "1");
    vi.stubEnv("PAPERCLIP_POSTHOG_ENVIRONMENT", "staging");
    const on = await request(createApp(actor, baseUser)).get("/api/auth/get-session");
    expect(on.status).toBe(200);
    expect(on.body.browserAnalytics).toEqual({
      token: "phc_test",
      apiHost: "/_ph",
      uiHost: "https://us.posthog.com",
      environment: "staging",
      stackId: "stack-1",
      replayEnabled: true,
      replayWorkContentEnabled: false,
      consentRequired: false,
      cloudTrialInferenceEnabled: false,
      onboardingVariant: "baseline",
    });

    vi.stubEnv("PAPERCLIP_POSTHOG_REPLAY_WORK_CONTENT_ENABLED", "1");
    const workContentOn = await request(createApp(actor, baseUser)).get("/api/auth/get-session");
    expect(workContentOn.status).toBe(200);
    expect(workContentOn.body.browserAnalytics.replayWorkContentEnabled).toBe(true);

    vi.stubEnv("PAPERCLIP_POSTHOG_COUNTRY_HEADER", "cf-ipcountry");
    const eu = await request(createApp(actor, baseUser)).get("/api/auth/get-session").set("CF-IPCountry", "FR");
    expect(eu.body.browserAnalytics.consentRequired).toBe(false);
    const us = await request(createApp(actor, baseUser)).get("/api/auth/get-session").set("CF-IPCountry", "US");
    expect(us.body.browserAnalytics.consentRequired).toBe(false);
  });

  it("preserves the session when optional navigation bootstrap cannot load", async () => {
    const app = createApp({ type: "board", userId: "user-1", source: "session", companyIds: [] }, baseUser);
    // This profile-only database cannot execute the bootstrap's company join.
    const response = await request(app).get("/api/auth/get-session");
    expect(response.status).toBe(200);
    expect(response.body.user.id).toBe("user-1");
    expect(response.body.boardBootstrap).toBeUndefined();
  });

  it("sends sentryDsn for a board actor when SENTRY_DSN is set", async () => {
    process.env.SENTRY_DSN = "https://public@o0.ingest.sentry.io/1";
    const app = await createApp(
      {
        type: "board",
        userId: "user-1",
        source: "session",
      },
      baseUser,
    );

    const res = await request(app).get("/api/auth/get-session");

    expect(res.status).toBe(200);
    expect(res.body.sentryDsn).toBe("https://public@o0.ingest.sentry.io/1");
  });

  it("sends sentryDsn for a board actor when only SENTRY_DSN_FRONTEND is set", async () => {
    delete process.env.SENTRY_DSN;
    delete process.env.SENTRY_DSN_BACKEND;
    process.env.SENTRY_DSN_FRONTEND = "https://public-frontend@o0.ingest.sentry.io/1";
    const app = await createApp(
      {
        type: "board",
        userId: "user-1",
        source: "session",
      },
      baseUser,
    );

    const res = await request(app).get("/api/auth/get-session");

    expect(res.status).toBe(200);
    expect(res.body.sentryDsn).toBe("https://public-frontend@o0.ingest.sentry.io/1");
  });

  it("sends a null sentryDsn when only SENTRY_DSN_BACKEND is set", async () => {
    delete process.env.SENTRY_DSN;
    delete process.env.SENTRY_DSN_FRONTEND;
    process.env.SENTRY_DSN_BACKEND = "https://public-backend@o0.ingest.sentry.io/2";
    const app = await createApp(
      {
        type: "board",
        userId: "user-1",
        source: "session",
      },
      baseUser,
    );

    const res = await request(app).get("/api/auth/get-session");

    expect(res.status).toBe(200);
    expect(res.body.sentryDsn).toBe(null);
  });

  it("sends only the front-end DSN when SENTRY_DSN_FRONTEND and SENTRY_DSN_BACKEND differ", async () => {
    delete process.env.SENTRY_DSN;
    process.env.SENTRY_DSN_FRONTEND = "https://public-frontend@o0.ingest.sentry.io/1";
    process.env.SENTRY_DSN_BACKEND = "https://public-backend@o0.ingest.sentry.io/2";
    const app = await createApp(
      {
        type: "board",
        userId: "user-1",
        source: "session",
      },
      baseUser,
    );

    const res = await request(app).get("/api/auth/get-session");

    expect(res.status).toBe(200);
    expect(res.body.sentryDsn).toBe("https://public-frontend@o0.ingest.sentry.io/1");
    expect(res.body.sentryDsn).not.toBe("https://public-backend@o0.ingest.sentry.io/2");
  });

  it("answers 401 and sends no DSN when the actor type is none", async () => {
    process.env.SENTRY_DSN = "https://public@o0.ingest.sentry.io/1";
    const app = await createApp(
      {
        type: "none",
        source: "none",
      },
      baseUser,
    );

    const res = await request(app).get("/api/auth/get-session");

    expect(res.status).toBe(401);
    expect(res.body.sentryDsn).toBeUndefined();
  });

  it.each(["staging", "production", "preview"])(
    "sends the configured Sentry environment %s to board actors",
    async (environment) => {
      vi.stubEnv("SENTRY_ENVIRONMENT", environment);
      const app = createApp({ type: "board", userId: "user-1", source: "session" }, baseUser);

      const res = await request(app).get("/api/auth/get-session");

      expect(res.status).toBe(200);
      expect(res.body.sentryEnvironment).toBe(environment);
    },
  );

  it.each([undefined, ""])("sends null for an unset Sentry environment (%s)", async (environment) => {
    vi.stubEnv("SENTRY_ENVIRONMENT", environment);
    const app = createApp({ type: "board", userId: "user-1", source: "session" }, baseUser);

    const res = await request(app).get("/api/auth/get-session");

    expect(res.status).toBe(200);
    expect(res.body.sentryEnvironment).toBeNull();
  });

  it.each([
    { type: "none", source: "none" },
    { type: "agent", agentId: "agent-1", companyId: "company-1", source: "agent_key" },
  ] satisfies Express.Request["actor"][])("withholds Sentry settings from a $type actor", async (actor) => {
    vi.stubEnv("SENTRY_ENVIRONMENT", "staging");
    vi.stubEnv("SENTRY_DSN_FRONTEND", "https://public@o0.ingest.sentry.io/1");
    const app = createApp(actor, baseUser);

    const res = await request(app).get("/api/auth/get-session");

    expect(res.status).toBe(401);
    expect(res.body.sentryDsn).toBeUndefined();
    expect(res.body.sentryEnvironment).toBeUndefined();
  });

  describe("when the pooled database socket breaks during the profile read", () => {
    // Sentry PAPERCLIP-BACKEND-B5: postgres.js wrote the query to a pooled
    // socket the peer had already closed, and the driver rejected with EPIPE.
    function brokenSocketQueryError() {
      const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32, syscall: "write" });
      return new Error('Failed query: select "id", "email", "name", "image" from "user" where "user"."id" = $1', { cause: epipe });
    }

    function dbFailingProfileReads(failures: unknown[]) {
      let calls = 0;
      const db = {
        select: () => ({
          from: (table: unknown) => ({
            where: () => {
              // get-session also runs optional reads; count only the profile lookup.
              if (table !== authUsers) return Promise.resolve([]);
              const failure = failures[calls];
              calls += 1;
              return failure === undefined ? Promise.resolve([baseUser]) : Promise.reject(failure);
            },
          }),
        }),
      } as any;
      return { db, calls: () => calls };
    }

    function appFor(db: unknown) {
      const app = express();
      app.use((req, _res, next) => {
        req.actor = { type: "board", userId: "user-1", source: "local_implicit" } as Express.Request["actor"];
        next();
      });
      app.use("/api/auth", authRoutes(db as any));
      app.use(errorHandler);
      return app;
    }

    it.each(["/api/auth/get-session", "/api/auth/profile"])("replays the read-only lookup for %s", async (path) => {
      const { db, calls } = dbFailingProfileReads([brokenSocketQueryError()]);
      const res = await request(appFor(db)).get(path);
      expect(res.status).toBe(200);
      expect(path.endsWith("profile") ? res.body : res.body.user).toMatchObject({ id: "user-1", email: "jane@example.com" });
      expect(calls()).toBe(2);
    });

    it("does not replay a lookup that failed for a non-connection reason", async () => {
      const denied = Object.assign(new Error("permission denied for table user"), { code: "42501" });
      const { db, calls } = dbFailingProfileReads([new Error("Failed query", { cause: denied })]);
      const res = await request(appFor(db)).get("/api/auth/profile");
      expect(res.status).toBe(500);
      expect(calls()).toBe(1);
    });
  });

  it("updates the signed-in profile", async () => {
    const app = await createApp(
      {
        type: "board",
        userId: "user-1",
        source: "local_implicit",
      },
      baseUser,
    );

    const res = await request(app)
      .patch("/api/auth/profile")
      .send({ name: "Board Operator", image: "" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: "user-1",
      name: "Board Operator",
      email: "jane@example.com",
      image: null,
    });
  });

  it("preserves the existing avatar when updating only the profile name", async () => {
    const app = await createApp(
      {
        type: "board",
        userId: "user-1",
        source: "local_implicit",
      },
      baseUser,
    );

    const res = await request(app)
      .patch("/api/auth/profile")
      .send({ name: "Board Operator" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: "user-1",
      name: "Board Operator",
      email: "jane@example.com",
      image: "https://example.com/jane.png",
    });
  });

  it("accepts Paperclip asset paths for avatars", async () => {
    const app = await createApp(
      {
        type: "board",
        userId: "user-1",
        source: "session",
      },
      baseUser,
    );

    const res = await request(app)
      .patch("/api/auth/profile")
      .send({ name: "Jane Example", image: "/api/assets/asset-1/content" });

    expect(res.status).toBe(200);
    expect(res.body.image).toBe("/api/assets/asset-1/content");
  });

  it("rejects invalid avatar image references", async () => {
    const app = await createApp(
      {
        type: "board",
        userId: "user-1",
        source: "session",
      },
      baseUser,
    );

    const res = await request(app)
      .patch("/api/auth/profile")
      .send({ name: "Jane Example", image: "not-a-url" });

    expect(res.status).toBe(400);
  });

  it("reports the passkey relying-party origin to anonymous callers", async () => {
    const disabled = createApp({ type: "none", source: "none" }, baseUser);
    const enabled = createApp({ type: "none", source: "none" }, baseUser, {
      passkeyOrigin: "https://paperclip.example.com",
    });

    const off = await request(disabled).get("/api/auth/sign-in-options");
    const on = await request(enabled).get("/api/auth/sign-in-options");

    expect(off.status).toBe(200);
    expect(off.body).toEqual({ passkeyOrigin: null });
    expect(on.status).toBe(200);
    expect(on.body).toEqual({ passkeyOrigin: "https://paperclip.example.com" });
  });

  it("returns the signed-in user's two-factor and password state", async () => {
    const app = createApp(
      { type: "board", userId: "user-1", source: "session" },
      { twoFactorEnabled: true, credentialAccountId: "account-1" },
    );

    const res = await request(app).get("/api/auth/account-security");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ twoFactorEnabled: true, hasPassword: true });
  });

  it("reports no password for an account without a credential login", async () => {
    const app = createApp(
      { type: "board", userId: "user-1", source: "session" },
      { twoFactorEnabled: false, credentialAccountId: null },
    );

    const res = await request(app).get("/api/auth/account-security");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ twoFactorEnabled: false, hasPassword: false });
  });

  it("rejects account security reads without a board session", async () => {
    const app = createApp({ type: "none", source: "none" }, { twoFactorEnabled: false });

    const res = await request(app).get("/api/auth/account-security");

    expect(res.status).toBe(401);
  });
});
