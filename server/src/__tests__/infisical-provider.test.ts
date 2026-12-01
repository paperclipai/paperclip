import { afterEach, describe, expect, it, vi } from "vitest";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { logger } from "../middleware/logger.js";
import { redactRegisteredSecretValues } from "../services/run-secret-redaction.js";
import {
  createInfisicalProvider,
  formatInfisicalRef,
  INFISICAL_READ_ONLY_MESSAGE,
  parseInfisicalRef,
} from "../secrets/infisical-provider.js";
import { listSecretProviders } from "../secrets/provider-registry.js";

// Invented fixtures only. Nothing here is a real Infisical credential or value.
const SITE = "https://infisical.test.invalid";
const CLIENT_SECRET = "fixture-client-secret-9f8e7d";
const ACCESS_TOKEN = "fixture-access-token-abc123";
const VALUE = "fixture-mercury-token-QWERTY-0001";
const OTHER_VALUE = "fixture-other-value-ZXCV-0002";

const ENV = {
  INFISICAL_SITE_URL: SITE,
  INFISICAL_CLIENT_ID: "fixture-client-id",
  INFISICAL_CLIENT_SECRET: CLIENT_SECRET,
  INFISICAL_PROJECT_ID: "proj-fixture",
  INFISICAL_ENVIRONMENT: "prod",
};

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function harness(options: { env?: Record<string, string | undefined>; routes?: Handler; expiresIn?: number } = {}) {
  let clock = 1_000_000;
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const fetch = vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    calls.push({ url, init });
    if (url.pathname === "/api/v1/auth/universal-auth/login") {
      return json({ accessToken: ACCESS_TOKEN, expiresIn: options.expiresIn ?? 600, tokenType: "Bearer" });
    }
    if (options.routes) return options.routes(url, init);
    const key = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
    if (url.pathname.startsWith("/api/v3/secrets/raw/")) {
      return json({ secret: { secretKey: key, secretValue: key === "MERCURY_API_TOKEN" ? VALUE : OTHER_VALUE, version: 3 } });
    }
    return json({ secrets: [] });
  });
  const provider = createInfisicalProvider({
    fetch,
    env: options.env ?? ENV,
    now: () => clock,
  });
  return {
    provider,
    fetch,
    calls,
    logins: () => calls.filter((call) => call.url.pathname.endsWith("/universal-auth/login")).length,
    reads: () => calls.filter((call) => call.url.pathname.startsWith("/api/v3/secrets/raw/")).length,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

async function linkAndMaterial(provider: ReturnType<typeof createInfisicalProvider>, ref: string) {
  return provider.linkExternalSecret({ externalRef: ref });
}

describe("infisical provider: auth token", () => {
  it("logs in once with the Machine Identity and reuses the token until it expires", async () => {
    const h = harness({ expiresIn: 600 });
    const a = await linkAndMaterial(h.provider, "/finance/MERCURY_API_TOKEN");
    const b = await linkAndMaterial(h.provider, "/finance/OTHER_KEY");

    await h.provider.resolveVersion({ material: a.material, externalRef: a.externalRef });
    await h.provider.resolveVersion({ material: b.material, externalRef: b.externalRef });
    expect(h.logins()).toBe(1);

    const login = h.calls.find((call) => call.url.pathname.endsWith("/universal-auth/login"))!;
    expect(login.url.origin).toBe(SITE);
    expect(login.init.method).toBe("POST");
    expect(JSON.parse(String(login.init.body))).toEqual({ clientId: "fixture-client-id", clientSecret: CLIENT_SECRET });
    const read = h.calls.find((call) => call.url.pathname.startsWith("/api/v3/secrets/raw/"))!;
    expect((read.init.headers as Record<string, string>).authorization).toBe(`Bearer ${ACCESS_TOKEN}`);

    // Past expiry (600s minus the refresh skew) a new token is fetched.
    h.advance(10 * 60_000);
    await h.provider.resolveVersion({ material: a.material, externalRef: a.externalRef });
    expect(h.logins()).toBe(2);
  });

  it("drops the token and retries once when Infisical answers 401", async () => {
    let rejected = false;
    const h = harness({
      routes: (url) => {
        if (!rejected) {
          rejected = true;
          return json({ message: "Token expired" }, 401);
        }
        return json({ secret: { secretKey: "MERCURY_API_TOKEN", secretValue: VALUE } });
      },
    });
    const linked = await linkAndMaterial(h.provider, "MERCURY_API_TOKEN");
    await expect(h.provider.resolveVersion({ material: linked.material, externalRef: linked.externalRef })).resolves.toBe(VALUE);
    expect(h.logins()).toBe(2);
  });

  it("shares one in-flight login across concurrent reads", async () => {
    const h = harness();
    const a = await linkAndMaterial(h.provider, "/A_KEY");
    const b = await linkAndMaterial(h.provider, "/B_KEY");
    await Promise.all([
      h.provider.resolveVersion({ material: a.material, externalRef: a.externalRef }),
      h.provider.resolveVersion({ material: b.material, externalRef: b.externalRef }),
    ]);
    expect(h.logins()).toBe(1);
  });
});

describe("infisical provider: read by reference", () => {
  it("stores only the reference and reads the value at use time", async () => {
    const h = harness();
    const linked = await linkAndMaterial(h.provider, "/finance/MERCURY_API_TOKEN");

    expect(h.fetch).not.toHaveBeenCalled();
    expect(linked.externalRef).toBe("infisical://proj-fixture/prod/finance/MERCURY_API_TOKEN");
    expect(linked.material).toEqual({
      scheme: "infisical_v1",
      source: "external_reference",
      projectId: "proj-fixture",
      environment: "prod",
      secretPath: "/finance",
      key: "MERCURY_API_TOKEN",
    });
    expect(JSON.stringify(linked)).not.toContain(VALUE);

    const value = await h.provider.resolveVersion({ material: linked.material, externalRef: linked.externalRef });
    expect(value).toBe(VALUE);
    const read = h.calls.find((call) => call.url.pathname.startsWith("/api/v3/secrets/raw/"))!;
    expect(read.url.pathname).toBe("/api/v3/secrets/raw/MERCURY_API_TOKEN");
    expect(Object.fromEntries(read.url.searchParams)).toEqual({
      workspaceId: "proj-fixture",
      environment: "prod",
      secretPath: "/finance",
    });
  });

  it("caches the value in memory for about five minutes, then refetches", async () => {
    const h = harness({ expiresIn: 3600 });
    const linked = await linkAndMaterial(h.provider, "/finance/MERCURY_API_TOKEN");
    const resolve = () => h.provider.resolveVersion({ material: linked.material, externalRef: linked.externalRef });

    await resolve();
    await resolve();
    expect(h.reads()).toBe(1);
    h.advance(4 * 60_000);
    await resolve();
    expect(h.reads()).toBe(1);
    h.advance(2 * 60_000);
    await resolve();
    expect(h.reads()).toBe(2);
  });

  it("clearCache forces the next read to refetch", async () => {
    const h = harness();
    const linked = await linkAndMaterial(h.provider, "/finance/MERCURY_API_TOKEN");
    const resolve = () => h.provider.resolveVersion({ material: linked.material, externalRef: linked.externalRef });
    await resolve();
    h.provider.clearCache({ externalRef: linked.externalRef });
    await resolve();
    expect(h.reads()).toBe(2);
    expect(h.logins()).toBe(1);
    h.provider.clearCache();
    await resolve();
    expect(h.reads()).toBe(3);
    expect(h.logins()).toBe(2);
  });

  it("parses canonical, path, and bare-key references against vault defaults", () => {
    const defaults = { projectId: "p1", environment: "dev", secretPath: "/team" };
    expect(parseInfisicalRef("infisical://p2/prod/a/b/KEY", defaults)).toEqual({
      projectId: "p2", environment: "prod", secretPath: "/a/b", key: "KEY",
    });
    expect(parseInfisicalRef("infisical://p2/prod/KEY", defaults).secretPath).toBe("/");
    expect(parseInfisicalRef("/x/KEY", defaults)).toEqual({ projectId: "p1", environment: "dev", secretPath: "/x", key: "KEY" });
    expect(parseInfisicalRef("KEY", defaults)).toEqual({ projectId: "p1", environment: "dev", secretPath: "/team", key: "KEY" });
    expect(formatInfisicalRef({ projectId: "p", environment: "e", secretPath: "/", key: "K" })).toBe("infisical://p/e/K");
    expect(() => parseInfisicalRef("infisical://p/e/../KEY", defaults)).toThrow();
    expect(() => parseInfisicalRef("/x/bad key", defaults)).toThrow();
  });

  it("uses non-secret vault overrides for project, environment, and path", async () => {
    const h = harness();
    const linked = await h.provider.linkExternalSecret({
      externalRef: "STRIPE_KEY",
      providerConfig: {
        id: "vault-1",
        provider: "infisical",
        status: "ready",
        config: { projectId: "proj-other", environment: "staging", secretPath: "/billing" },
      },
    });
    expect(linked.externalRef).toBe("infisical://proj-other/staging/billing/STRIPE_KEY");
  });
});

describe("infisical provider: linking existing secrets", () => {
  it("lists key names only, never values", async () => {
    const h = harness({
      routes: (url) => {
        expect(url.pathname).toBe("/api/v3/secrets/raw");
        return json({
          secrets: [
            { secretKey: "MERCURY_API_TOKEN", secretValue: VALUE, secretPath: "/finance", secretComment: VALUE },
            { secretKey: "OPENAI_KEY", secretValue: OTHER_VALUE, secretPath: "/" },
            { secretKey: "STRIPE_KEY", secretValue: OTHER_VALUE, secretPath: "/billing" },
          ],
          imports: [{ secrets: [{ secretKey: "IMPORTED", secretValue: VALUE }] }],
        });
      },
    });

    const listed = await h.provider.listRemoteSecrets!({});
    const serialized = JSON.stringify(listed);
    expect(serialized).not.toContain(VALUE);
    expect(serialized).not.toContain(OTHER_VALUE);
    expect(listed.secrets.map((entry) => entry.metadata?.displayPath)).toEqual([
      "/OPENAI_KEY",
      "/billing/STRIPE_KEY",
      "/finance/MERCURY_API_TOKEN",
    ]);
    expect(listed.secrets[2]).toEqual({
      externalRef: "infisical://proj-fixture/prod/finance/MERCURY_API_TOKEN",
      name: "MERCURY_API_TOKEN",
      providerVersionRef: null,
      metadata: { projectId: "proj-fixture", environment: "prod", secretPath: "/finance", displayPath: "/finance/MERCURY_API_TOKEN" },
    });
    const list = h.calls.find((call) => call.url.pathname === "/api/v3/secrets/raw")!;
    expect(list.url.searchParams.get("viewSecretValue")).toBe("false");
    expect(list.url.searchParams.get("workspaceId")).toBe("proj-fixture");
    expect(list.url.searchParams.get("environment")).toBe("prod");
  });

  it("filters by search text and pages through results", async () => {
    const h = harness({
      routes: () => json({
        secrets: Array.from({ length: 5 }, (_, index) => ({ secretKey: `KEY_${index}`, secretValue: VALUE, secretPath: "/" })),
      }),
    });
    const first = await h.provider.listRemoteSecrets!({ pageSize: 2 });
    expect(first.secrets.map((entry) => entry.name)).toEqual(["KEY_0", "KEY_1"]);
    expect(first.nextToken).toBe("2");
    const last = await h.provider.listRemoteSecrets!({ pageSize: 2, nextToken: "4" });
    expect(last.secrets.map((entry) => entry.name)).toEqual(["KEY_4"]);
    expect(last.nextToken).toBeNull();
    const searched = await h.provider.listRemoteSecrets!({ query: "key_3" });
    expect(searched.secrets.map((entry) => entry.name)).toEqual(["KEY_3"]);
  });
});

describe("infisical provider: writes", () => {
  it("refuses create, new version, and value updates by default without calling Infisical", async () => {
    const h = harness();
    const context = { companyId: "c1", secretKey: "mercury", secretName: "Mercury", version: 1 };
    await expect(h.provider.createSecret({ value: VALUE, context })).rejects.toThrow(INFISICAL_READ_ONLY_MESSAGE);
    await expect(h.provider.createVersion({ value: VALUE, context })).rejects.toThrow(INFISICAL_READ_ONLY_MESSAGE);
    await expect(
      h.provider.updateExternalSecretValue!({ externalRef: "/finance/MERCURY_API_TOKEN", value: VALUE }),
    ).rejects.toThrow(INFISICAL_READ_ONLY_MESSAGE);
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.provider.descriptor()).toMatchObject({
      id: "infisical",
      requiresExternalRef: true,
      supportsManagedValues: false,
      supportsExternalReferences: true,
      supportsExternalValueWrites: false,
      configured: true,
    });
  });

  it("writes only when INFISICAL_ALLOW_WRITE=true", async () => {
    const h = harness({
      env: { ...ENV, INFISICAL_ALLOW_WRITE: "true" },
      routes: () => json({ secret: { secretKey: "MERCURY" } }),
    });
    const prepared = await h.provider.createSecret({
      value: VALUE,
      context: { companyId: "c1", secretKey: "mercury", secretName: "Mercury", version: 1 },
    });
    const write = h.calls.find((call) => call.url.pathname === "/api/v3/secrets/raw/MERCURY")!;
    expect(write.init.method).toBe("POST");
    expect(JSON.parse(String(write.init.body))).toMatchObject({ workspaceId: "proj-fixture", environment: "prod", secretPath: "/" });
    // The prepared version stores a reference and a hash, never the value.
    expect(JSON.stringify(prepared)).not.toContain(VALUE);
    expect(h.provider.descriptor().supportsManagedValues).toBe(true);
  });
});

describe("infisical provider: values never leak", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps values, tokens, and the client secret out of errors and logs", async () => {
    const logged: string[] = [];
    const capture = (...args: unknown[]) => {
      logged.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
    };
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation(capture);
    }
    for (const method of ["info", "warn", "error", "debug"] as const) {
      vi.spyOn(logger, method).mockImplementation(capture as never);
    }

    const failures: Handler[] = [
      () => json({ message: `bad ${VALUE} ${ACCESS_TOKEN}`, secretValue: VALUE }, 500),
      () => json({ message: `missing ${VALUE}` }, 404),
      () => json({ message: `denied ${VALUE}` }, 403),
      () => {
        throw new Error(`socket hang up ${VALUE}`);
      },
      () => new Response(`not json ${VALUE}`, { status: 200 }),
    ];
    const errors: unknown[] = [];
    for (const route of failures) {
      const h = harness({ routes: route });
      const linked = await linkAndMaterial(h.provider, "/finance/MERCURY_API_TOKEN");
      errors.push(await h.provider.resolveVersion({ material: linked.material, externalRef: linked.externalRef }).catch((e) => e));
      errors.push(await h.provider.listRemoteSecrets!({}).catch((e) => e));
    }
    // A failed login must not echo the client secret either.
    const badLogin = createInfisicalProvider({
      env: ENV,
      fetch: async () => json({ message: `invalid ${CLIENT_SECRET}` }, 401),
    });
    errors.push(await badLogin.listRemoteSecrets!({}).catch((e) => e));

    expect(errors).toHaveLength(11);
    for (const error of errors) {
      expect(error).toBeInstanceOf(Error);
      const err = error as Error & { rawMessage?: string; cause?: unknown };
      const surface = [
        err.message,
        err.rawMessage,
        err.stack,
        String(err.cause ?? ""),
        JSON.stringify(err),
        JSON.stringify(Object.getOwnPropertyDescriptors(err)),
      ].join("\n");
      for (const secret of [VALUE, ACCESS_TOKEN, CLIENT_SECRET]) expect(surface).not.toContain(secret);
    }
    for (const line of logged) {
      for (const secret of [VALUE, ACCESS_TOKEN, CLIENT_SECRET]) expect(line).not.toContain(secret);
    }
  });

  it("a resolved value is removed from run output by the existing run-secret redaction", async () => {
    const h = harness();
    const linked = await linkAndMaterial(h.provider, "/finance/MERCURY_API_TOKEN");
    const value = await h.provider.resolveVersion({ material: linked.material, externalRef: linked.externalRef });
    const redacted = redactRegisteredSecretValues({
      stdoutExcerpt: `curl -H "Authorization: Bearer ${value}"`,
      events: [{ message: value, payload: { output: `token=${value}` } }],
    }, [value]);
    expect(JSON.stringify(redacted)).not.toContain(VALUE);
    expect(redacted.events[0]?.message).toBe(REDACTED_EVENT_VALUE);
  });
});

describe("infisical provider: health check", () => {
  it("reports setup steps without calling Infisical when not configured", async () => {
    const h = harness({ env: { INFISICAL_SITE_URL: SITE } });
    const health = await h.provider.healthCheck();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(health).toMatchObject({
      provider: "infisical",
      status: "warn",
      details: {
        configured: false,
        authenticated: false,
        missingConfig: ["INFISICAL_CLIENT_ID", "INFISICAL_CLIENT_SECRET", "INFISICAL_PROJECT_ID"],
      },
    });
    expect((health.details?.setupSteps as string[])[0]).toContain("Machine Identity with Universal Auth");
    expect(h.provider.descriptor().configured).toBe(false);
  });

  it("reports configured, authenticated, and the project and environment it reaches", async () => {
    const h = harness({
      routes: () => json({ secrets: [{ secretKey: "MERCURY_API_TOKEN", secretValue: VALUE }] }),
    });
    const health = await h.provider.healthCheck();
    expect(health).toMatchObject({
      provider: "infisical",
      status: "ok",
      message: "Reading from Infisical project proj-fixture, environment prod.",
      details: {
        configured: true,
        authenticated: true,
        reachable: true,
        projectId: "proj-fixture",
        environment: "prod",
        writesAllowed: false,
      },
    });
    const serialized = JSON.stringify(health);
    for (const secret of [VALUE, ACCESS_TOKEN, CLIENT_SECRET]) expect(serialized).not.toContain(secret);
  });

  it("reports a failed sign-in as not authenticated", async () => {
    const provider = createInfisicalProvider({ env: ENV, fetch: async () => json({}, 401) });
    const health = await provider.healthCheck();
    expect(health).toMatchObject({ status: "error", details: { configured: true, authenticated: false, code: "access_denied" } });
  });

  it("is listed in the provider registry", () => {
    expect(listSecretProviders().map((descriptor) => descriptor.id)).toContain("infisical");
  });
});
