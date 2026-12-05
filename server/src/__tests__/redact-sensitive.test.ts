import { describe, expect, it } from "vitest";
import {
  collectSensitiveStringValues,
  redactSensitive,
  redactSensitiveValueOccurrences,
  stripSecretBearingUrlParts,
} from "../middleware/redact-sensitive.js";

it("redacts Slack manager grants and sealed OAuth handoffs", () => {
  const result = redactSensitive({ managerToken: "manager-canary", refreshToken: "refresh-canary", sealed: { ct: "sealed-canary" }, handoff: { token: "handoff-canary" }, claim_id: "claim-canary" });
  expect(JSON.stringify(result)).not.toContain("canary");
});

describe("redactSensitive", () => {
  it("redacts a plaintext password field on a sign-in body", () => {
    const body = {
      email: "user@example.com",
      password: "founding6gomez6croaking",
    };

    const out = redactSensitive(body) as Record<string, unknown>;

    expect(out.email).toBe("user@example.com");
    expect(out.password).toBe("[REDACTED]");
    expect((body as Record<string, unknown>).password).toBe(
      "founding6gomez6croaking",
    );
  });

  it("redacts password key regardless of casing", () => {
    expect(
      (redactSensitive({ Password: "x" }) as Record<string, unknown>).Password,
    ).toBe("[REDACTED]");
    expect(
      (redactSensitive({ PASSWORD: "x" }) as Record<string, unknown>).PASSWORD,
    ).toBe("[REDACTED]");
  });

  it("redacts known credential-shaped keys", () => {
    const out = redactSensitive({
      currentPassword: "a",
      newPassword: "b",
      access_token: "c",
      refresh_token: "d",
      api_key: "e",
      authorization: "Bearer f",
    }) as Record<string, string>;

    for (const value of Object.values(out)) {
      expect(value).toBe("[REDACTED]");
    }
  });

  it("drops provider credential envelopes and redacts provider keys outside them", () => {
    const out = redactSensitive({
      credentials: {
        botToken: "nested-bot-canary",
        futureCredential: "nested-future-canary",
      },
      botToken: "bot-canary",
      signing_secret: "signing-canary",
      webhookSecret: "webhook-canary",
      app_secret: "app-canary",
      applicationSecret: "application-canary",
    }) as Record<string, unknown>;

    expect(out).toEqual({
      credentials: "[REDACTED]",
      botToken: "[REDACTED]",
      signing_secret: "[REDACTED]",
      webhookSecret: "[REDACTED]",
      app_secret: "[REDACTED]",
      applicationSecret: "[REDACTED]",
    });
    expect(JSON.stringify(out)).not.toContain("canary");
  });

  it("removes raw, JSON-escaped, and URL-encoded submitted credentials from prose", () => {
    const credential = "secret value/with\nnewline";
    const submittedValues = collectSensitiveStringValues({
      action: "configure",
      credentials: { botToken: credential },
    });
    const out = redactSensitiveValueOccurrences(
      {
        raw: `Provider rejected ${credential}`,
        json: `Provider rejected ${JSON.stringify(credential).slice(1, -1)}`,
        url: `Provider rejected ${encodeURIComponent(credential)}`,
        form: `Provider rejected ${encodeURIComponent(credential).replaceAll("%20", "+")}`,
        scopes: ["chat:write", "reactions:write"],
      },
      submittedValues,
    );

    expect(JSON.stringify(out)).not.toContain("secret value");
    expect(JSON.stringify(out)).not.toContain("secret%20value");
    expect(out).toMatchObject({ scopes: ["chat:write", "reactions:write"] });
  });

  it("sanitizes malformed UTF-16 credential values without throwing", () => {
    const malformedCredential = "\ud800";

    expect(() =>
      redactSensitiveValueOccurrences(
        `Provider rejected ${malformedCredential}`,
        [malformedCredential],
      ),
    ).not.toThrow();
    expect(
      redactSensitiveValueOccurrences(
        `Provider rejected ${malformedCredential}`,
        [malformedCredential],
      ),
    ).toBe("Provider rejected [REDACTED]");
  });

  it("removes a normalized provider echo of a whitespace-padded credential", () => {
    expect(
      redactSensitiveValueOccurrences("Provider rejected padded-token-canary", [
        "  padded-token-canary \n",
      ]),
    ).toBe("Provider rejected [REDACTED]");
  });

  it("redacts an OAuth provider's error_description and error_uri from a callback query", () => {
    const out = redactSensitive({
      state: "paperclip-state",
      error: "access_denied",
      error_description:
        "\u001b[31mPaste your recovery key\u001b[0m sk-live-canary",
      error_uri: "https://attacker.example/explain?leak=sk-live-canary",
    }) as Record<string, unknown>;

    // The `error` code is Paperclip's one allowlisted label, so it stays legible
    // in logs; the provider's prose does not.
    expect(out.error).toBe("access_denied");
    expect(out.state).toBe("paperclip-state");
    expect(out.error_description).toBe("[REDACTED]");
    expect(out.error_uri).toBe("[REDACTED]");
    expect(JSON.stringify(out)).not.toContain("sk-live-canary");
    expect(JSON.stringify(out)).not.toContain("\\u001b");
  });

  it("redacts bare value and token fields recursively", () => {
    const out = redactSensitive({
      token: "secret-token",
      nested: { value: "secret-value" },
      entries: [{ value: "array-secret" }],
      limit: 20,
    }) as Record<string, unknown>;

    expect(out.token).toBe("[REDACTED]");
    expect((out.nested as Record<string, unknown>).value).toBe("[REDACTED]");
    expect((out.entries as Array<Record<string, unknown>>)[0].value).toBe(
      "[REDACTED]",
    );
    expect(out.limit).toBe(20);
    expect(JSON.stringify(out)).not.toMatch(
      /secret-token|secret-value|array-secret/,
    );
  });

  it("strips secret-bearing query and fragment values from source URLs", () => {
    const out = redactSensitive({
      source: "https://github.com/acme/private-skill?token=secret#token=secret",
    }) as Record<string, unknown>;

    expect(out.source).toBe("https://github.com/acme/private-skill");
  });

  it("recurses into nested objects and arrays", () => {
    const out = redactSensitive({
      user: { email: "user@example.com", password: "secret-pass" },
      tokens: [{ access_token: "t1" }, { access_token: "t2" }],
    }) as Record<string, unknown>;

    expect((out.user as Record<string, unknown>).email).toBe(
      "user@example.com",
    );
    expect((out.user as Record<string, unknown>).password).toBe("[REDACTED]");
    const tokens = out.tokens as Array<Record<string, unknown>>;
    expect(tokens[0].access_token).toBe("[REDACTED]");
    expect(tokens[1].access_token).toBe("[REDACTED]");
  });

  it("leaves primitives and non-sensitive keys untouched", () => {
    const body = {
      email: "a@b.c",
      name: "Alice",
      count: 7,
      active: true,
      missing: null,
    };

    expect(redactSensitive(body)).toEqual(body);
  });

  it("returns primitives unchanged", () => {
    expect(redactSensitive("hello")).toBe("hello");
    expect(redactSensitive(42)).toBe(42);
    expect(redactSensitive(null)).toBe(null);
    expect(redactSensitive(undefined)).toBe(undefined);
  });

  it("caps recursion depth so cycles do not pin the logger", () => {
    const cycle: Record<string, unknown> = { name: "root" };
    cycle.self = cycle;

    expect(() => redactSensitive(cycle)).not.toThrow();
  });

  it("omits deeply-nested arrays at the depth cap instead of leaking null entries to JSON", () => {
    // Build an object whose array field is reached at MAX_DEPTH. Recursing
    // into the array elements would exceed the cap; without the array-level
    // guard, `value.map` would produce `[undefined, ...]` which JSON.stringify
    // renders as `[null, ...]`. Object properties at the same cap are
    // already absent from the JSON output (JSON.stringify skips undefined
    // values on objects), so this test pins the array path to the same
    // contract: silently absent, not visible as nulls.
    let payload: Record<string, unknown> = { values: [1, 2, 3] };
    for (let i = 0; i < 5; i++) payload = { nested: payload };

    const out = redactSensitive(payload);

    const json = JSON.stringify(out);
    expect(json).not.toContain("null");
    expect(json).not.toContain("[1,2,3]");
  });

  it("redacts secret-shaped object keys so accidental tokens in env var names never leak into 4xx logs", () => {
    const githubPat = ["github", "pat", "11ABCDEF0123456789", "secretTokenValue99"].join("_");
    const ghpToken = ["ghp", "0123456789abcdef0123456789abcdef"].join("_");
    const openaiKey = ["sk", "proj", "secretApiKey1234567890abcdef"].join("-");
    const out = redactSensitive({
      adapterConfig: {
        env: {
          [githubPat]: { type: "plain", value: "x" },
          [ghpToken]: { type: "plain", value: "y" },
          [openaiKey]: { type: "plain", value: "z" },
          NODE_ENV: { type: "plain", value: "production" },
        },
      },
    });
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain(githubPat);
    expect(serialized).not.toContain(ghpToken);
    expect(serialized).not.toContain(openaiKey);
    expect(serialized).toContain("NODE_ENV");
  });

  it("handles thousands of distinct credential-shaped object keys in linear time without leaking them", () => {
    const env: Record<string, unknown> = { "[REDACTED]": "existing", "[REDACTED]_2": "existing2" };
    const prefix = ["xoxb", "1234567890"].join("-");
    for (let index = 0; index < 4_000; index += 1) {
      env[`${prefix}-${String(index).padStart(6, "0")}abcdef`] = "secret";
    }
    const startedAt = performance.now();
    const out = redactSensitive({ env }) as { env: Record<string, unknown> };
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeLessThan(1_000);
    expect(Object.keys(out.env)).toHaveLength(4_002);
    expect(JSON.stringify(out)).not.toContain(prefix);
  });
});

describe("stripSecretBearingUrlParts", () => {
  it("redacts the connector credentialValues envelope on an app-connect body", () => {
    const out = redactSensitive({
      galleryKey: "github",
      name: "GitHub",
      credentialValues: {
        "credentials.authorization": "authorization-canary",
        "headers.X-Api-Key": "header-canary",
      },
    }) as Record<string, unknown>;

    // Diagnostics that make the failed connect debuggable must survive.
    expect(out.galleryKey).toBe("github");
    expect(out.name).toBe("GitHub");
    expect(out.credentialValues).toBe("[REDACTED]");
    expect(JSON.stringify(out)).not.toContain("canary");
  });

  it("redacts a credentialValues envelope nested below the top level", () => {
    const out = redactSensitive({
      connection: {
        credentialValues: { "credentials.authorization": "nested-canary" },
      },
    });

    expect(JSON.stringify(out)).not.toContain("nested-canary");
  });

  it("keeps a request path legible while dropping its complete query and fragment", () => {
    expect(
      stripSecretBearingUrlParts(
        "/api/tools/oauth/callback?code=authorization-code&error_description=provider-prose#fragment",
      ),
    ).toBe("/api/tools/oauth/callback");
  });
});

describe("flattened credential paths", () => {
  it("redacts an api_key connector setup body whose credential fields are dotted config paths", () => {
    // The Apps setup screen posts every vaulted credential field as a
    // `credentials.<field>` path inside `credentialValues`. A rejected provider
    // check answers 422 and the failure log keeps the body for diagnosis.
    const out = redactSensitive({
      galleryKey: "tailscale",
      connectionMethodKey: "oauth_client",
      credentialValues: {
        "credentials.oauthClientId": "client-id-canary",
        "credentials.oauthClientSecret": "client-secret-canary",
      },
      configValues: { tailnet: "-", agentTag: "tag:paperclip-agent" },
    }) as Record<string, unknown>;

    expect(out.galleryKey).toBe("tailscale");
    expect(out.connectionMethodKey).toBe("oauth_client");
    expect(out.configValues).toEqual({ tailnet: "-", agentTag: "tag:paperclip-agent" });
    expect(out.credentialValues).toBe("[REDACTED]");
    expect(JSON.stringify(out)).not.toContain("canary");
  });

  it("redacts dotted credential paths that appear outside a known envelope", () => {
    // The envelope name is only one half of the policy. A flattened path keeps
    // its sensitive segment, so a payload that carries the same keys under a
    // different or missing envelope must still lose the values.
    const out = redactSensitive({
      "credentials.oauthClientId": "client-id-canary",
      "credentials.oauthClientSecret": "client-secret-canary",
      "credentials.authorization": "authorization-canary",
      "headers.X-Api-Key": "header-canary",
      "config.tailnet": "-",
      settings: { "credentials.token": "nested-token-canary", tailnet: "-" },
    }) as Record<string, unknown>;

    expect(out).toEqual({
      "credentials.oauthClientId": "[REDACTED]",
      "credentials.oauthClientSecret": "[REDACTED]",
      "credentials.authorization": "[REDACTED]",
      "headers.X-Api-Key": "[REDACTED]",
      "config.tailnet": "-",
      settings: { "credentials.token": "[REDACTED]", tailnet: "-" },
    });
    expect(JSON.stringify(out)).not.toContain("canary");
  });

  it("collects dotted-path credential values for provider echo scrubbing", () => {
    const values = collectSensitiveStringValues({
      "credentials.oauthClientSecret": "client-secret-canary",
      "config.tailnet": "-",
    });
    expect(values).toContain("client-secret-canary");
    expect(values).not.toContain("-");
  });

  it("redacts OAuth client secret leaves outside an envelope", () => {
    const out = redactSensitive({
      oauthClientId: "client-id",
      oauthClientSecret: "client-secret-canary",
      oauth_client_secret: "snake-secret-canary",
    }) as Record<string, unknown>;

    // The client id identifies the OAuth app and keeps a failed setup
    // debuggable; only the secret is credential material.
    expect(out.oauthClientId).toBe("client-id");
    expect(out.oauthClientSecret).toBe("[REDACTED]");
    expect(out.oauth_client_secret).toBe("[REDACTED]");
  });
});

it("redacts Grok routine URL and key in setup failure logs", () => {
  const payload = { webhookUrl: "https://bot.example/routine/url-canary", webhookKey: "key-canary" };
  expect(JSON.stringify(redactSensitive(payload))).not.toContain("canary");
  expect(collectSensitiveStringValues(payload)).toContain(payload.webhookUrl);
  expect(collectSensitiveStringValues(payload)).toContain(payload.webhookKey);
});

it("redacts hosted Google redirect URLs and browser codes unconditionally", () => {
  const payload = {
    browserCode: "http://127.0.0.1:41234/?state=state-canary&code=code-canary",
    redirectUrl: "http://127.0.0.1:41234/?state=state-canary-2&code=code-canary-2",
    redirect_url: "http://127.0.0.1:41234/?state=state-canary-3&code=code-canary-3",
  };
  const redacted = redactSensitive(payload) as Record<string, unknown>;
  expect(redacted).toEqual({
    browserCode: "[REDACTED]",
    redirectUrl: "[REDACTED]",
    redirect_url: "[REDACTED]",
  });
  expect(JSON.stringify(redacted)).not.toContain("canary");
  expect(collectSensitiveStringValues(payload)).toContain(payload.browserCode);
  expect(collectSensitiveStringValues(payload)).toContain(payload.redirectUrl);
});

describe("invitation bearer URL paths", () => {
  it.each([
    ["/api/invites/invite-bearer-canary/accept?token=query-canary", "/api/invites/[REDACTED]/accept"],
    ["/invites/invite-bearer-canary/onboarding.txt", "/invites/[REDACTED]/onboarding.txt"],
    ["/invite/invite-bearer-canary", "/invite/[REDACTED]"],
    ["/API/INVITES/encoded%2Fbearer/skills/paperclip", "/API/INVITES/[REDACTED]/skills/paperclip"],
    ["https://user:password@board.example/api/invites/invite-bearer-canary/accept#fragment", "https://board.example/api/invites/[REDACTED]/accept"],
    ["/api/invites/invite-record-id/revoke", "/api/invites/invite-record-id/revoke"],
    ["/invites/invite-record-id/revoke/", "/invites/invite-record-id/revoke/"],
    ["/invite/invite-bearer-canary/revoke", "/invite/[REDACTED]/revoke"],
    ["/api/companies/company/invites/invite-record-id", "/api/companies/company/invites/invite-record-id"],
  ])("sanitizes %s without hiding the route", (input, expected) => {
    expect(stripSecretBearingUrlParts(input)).toBe(expected);
  });
});
