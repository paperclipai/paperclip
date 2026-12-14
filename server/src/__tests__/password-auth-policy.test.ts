import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { authUsers, createDb } from "@paperclipai/db";
import { createBetterAuthHandler, createBetterAuthInstance } from "../auth/better-auth.js";
import { isPasswordAuthDisabled, isPasswordAuthPath, passwordAuthGuard } from "../auth/password-auth-policy.js";
import type { Config } from "../config.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const ORIGIN = "http://127.0.0.1:41998";
const PASSWORD = "correct-horse-battery-staple";

describe("password auth policy", () => {
  it("is closed on Cloud-managed instances and open on self-hosted ones by default", () => {
    expect(isPasswordAuthDisabled({})).toBe(false);
    expect(isPasswordAuthDisabled({ PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN: "tenant-token" })).toBe(true);
    expect(isPasswordAuthDisabled({ PAPERCLIP_MANAGED_CONFIG: "{}" })).toBe(true);
    expect(isPasswordAuthDisabled({ PAPERCLIP_AUTH_DISABLE_PASSWORD: "true" })).toBe(true);
    // A Cloud-managed instance cannot opt back in.
    expect(isPasswordAuthDisabled({ PAPERCLIP_MANAGED_CONFIG: "{}", PAPERCLIP_AUTH_DISABLE_PASSWORD: "false" })).toBe(true);
  });

  it("matches every password route, including case and slash variants, and nothing else", () => {
    for (const path of [
      "/sign-up/email", "/SIGN-UP/Email", "/sign-up/email/", "//sign-up//email", "/sign-in/email",
      "/sign-in/username", "/request-password-reset", "/forget-password", "/reset-password",
      "/reset-password/abc", "/change-password", "/set-password", "/verify-password",
    ]) expect(isPasswordAuthPath(path), path).toBe(true);
    for (const path of ["/get-session", "/profile", "/sign-out", "/sign-in/social", "/callback/google"]) {
      expect(isPasswordAuthPath(path), path).toBe(false);
    }
  });

  it("answers 404 for password routes only while disabled", async () => {
    const build = (disabled: boolean) => {
      const app = express();
      app.use("/api/auth", passwordAuthGuard({ disabled }));
      app.all("/api/auth/{*authPath}", (_req, res) => { res.status(200).json({ reached: true }); });
      return app;
    };
    const closed = build(true);
    expect((await request(closed).post("/api/auth/sign-up/email")).status).toBe(404);
    expect((await request(closed).post("/api/auth/Sign-In/Email")).status).toBe(404);
    expect((await request(closed).get("/api/auth/get-session")).status).toBe(200);
    expect((await request(build(false)).post("/api/auth/sign-up/email")).status).toBe(200);
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("password auth on a Cloud-managed instance", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-password-auth-policy-");
    db = createDb(database.connectionString);
  }, 30_000);

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await database?.cleanup();
  });

  function mount() {
    vi.stubEnv("BETTER_AUTH_SECRET", "password-auth-policy-test-secret");
    vi.stubEnv("PAPERCLIP_AUTH_RATE_LIMIT_ENABLED", "false");
    const auth = createBetterAuthInstance(db, {
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      authBaseUrlMode: "explicit",
      authPublicBaseUrl: ORIGIN,
      authDisableSignUp: false,
      allowedHostnames: ["127.0.0.1"],
      port: 41998,
    } as unknown as Config, [ORIGIN]);
    const app = express();
    // Mounted the way `createApp` mounts it.
    app.use("/api/auth", passwordAuthGuard({ disabled: isPasswordAuthDisabled() }));
    app.all("/api/auth/{*authPath}", createBetterAuthHandler(auth));
    return { auth, app };
  }

  it("refuses email sign-up and sign-in and creates no user", async () => {
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "tenant-token");
    const { auth, app } = mount();
    const email = "cloud-signup@example.com";
    const signUp = await request(app).post("/api/auth/sign-up/email").set("origin", ORIGIN)
      .set("authorization", "Basic x").send({ email, password: PASSWORD, name: "Nobody" });
    expect(signUp.status).toBe(404);
    const signIn = await request(app).post("/api/auth/sign-in/email").set("origin", ORIGIN)
      .send({ email, password: PASSWORD });
    expect(signIn.status).toBe(404);

    // Belt and braces: the auth library itself has password auth turned off.
    const direct = await auth.handler(new Request(`${ORIGIN}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email, password: PASSWORD, name: "Nobody" }),
    }));
    expect(direct.ok).toBe(false);
    expect(await db.select().from(authUsers)).toHaveLength(0);
  });

  it("keeps email sign-up and sign-in working on a self-hosted instance", async () => {
    vi.stubEnv("PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN", "");
    vi.stubEnv("PAPERCLIP_MANAGED_CONFIG", undefined);
    const { app } = mount();
    const email = "self-hosted@example.com";
    const signUp = await request(app).post("/api/auth/sign-up/email").set("origin", ORIGIN)
      .send({ email, password: PASSWORD, name: "Founder" });
    expect(signUp.status).toBe(200);
    const signIn = await request(app).post("/api/auth/sign-in/email").set("origin", ORIGIN)
      .send({ email, password: PASSWORD });
    expect(signIn.status).toBe(200);
  });
});
