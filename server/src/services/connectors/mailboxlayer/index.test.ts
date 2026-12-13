import { afterEach, describe, expect, it, vi } from "vitest";
import { restConnectorFor } from "../rest-registry.js";
import {
  MAILBOXLAYER_DEFAULT_URL,
  MAILBOXLAYER_METHOD,
  MAILBOXLAYER_TOOLS,
  isCurrentMailboxlayerCatalogEntry,
  isMailboxlayerConnection,
  mailboxlayerClient,
  mailboxlayerRisk,
} from "./index.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

const ACCESS_KEY = "ml_live_secret_key+abc/123";
const HEADERS = { Authorization: `Bearer ${ACCESS_KEY}` };

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

describe("Mailboxlayer Track B REST connector", () => {
  it("matches restConnectorFor and exposes 3 read-only tools with accurate annotations and hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "mailboxlayer",
        connectionMethodKey: MAILBOXLAYER_METHOD,
        url: MAILBOXLAYER_DEFAULT_URL,
      },
    };
    expect(isMailboxlayerConnection(conn)).toBe(true);
    expect(isMailboxlayerConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "mailboxlayer", connectionMethodKey: MAILBOXLAYER_METHOD, url: `${MAILBOXLAYER_DEFAULT_URL}/` },
    })).toBe(true);
    expect(isMailboxlayerConnection({
      transport: "rest_api",
      config: { sourceTemplateKey: "mailboxlayer", connectionMethodKey: MAILBOXLAYER_METHOD, url: "https://evil.example.com/api" },
    })).toBe(false);

    const registered = restConnectorFor(conn);
    expect(registered?.sourceTemplateKey).toBe("mailboxlayer");
    expect(MAILBOXLAYER_TOOLS.map((t) => t.name)).toEqual([
      "mailboxlayer_verify_email",
      "mailboxlayer_check_syntax_and_mx",
      "mailboxlayer_verify_emails_batch",
    ]);

    for (const tool of MAILBOXLAYER_TOOLS) {
      expect(mailboxlayerRisk(tool.name)).toBe("read");
      expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
      expect(
        isCurrentMailboxlayerCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, "read"),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(true);
      expect(
        isCurrentMailboxlayerCatalogEntry({
          toolName: tool.name,
          versionHash: "stale-hash",
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: "read",
        }),
      ).toBe(false);
    }
  });

  it("executes probe and all 3 tools with stripped Authorization, deduplicated batch, and raw+encoded secret redaction", async () => {
    const calls: Array<{ method: string; url: string; authHeader: string | null }> = [];
    const client = mailboxlayerClient(HEADERS, async (url, init) => {
      const h = new Headers(init.headers);
      calls.push({ method: init.method ?? "GET", url, authHeader: h.get("authorization") });
      const parsed = new URL(url);
      const email = parsed.searchParams.get("email") ?? "";
      return jsonResponse({
        email,
        normalized_email: email.toLowerCase(),
        user: email.split("@")[0],
        domain: email.split("@")[1],
        did_you_mean: "",
        format_valid: true,
        mx_found: true,
        smtp_check: parsed.searchParams.get("smtp") === "1",
        catch_all: parsed.searchParams.get("catch_all") === "1" ? false : null,
        role: email.startsWith("support@"),
        disposable: email.endsWith("@mailinator.com"),
        free: email.endsWith("@gmail.com"),
        score: 0.87654321,
        status: "deliverable",
        sub_status: "ok",
        reason: `Checked with ${ACCESS_KEY} and ${encodeURIComponent(ACCESS_KEY)}`,
        confidence: 0.991234,
        mx_provider: "google",
        billable: true,
      });
    });

    expect(await client.probe()).toEqual({
      ok: true,
      formatValid: true,
      status: "deliverable",
    });

    const single = await client.invoke("mailboxlayer_verify_email", {
      email: "support@github.com",
      smtp: true,
      catchAll: true,
    }) as {
      email: string;
      score: number;
      confidence: number;
      reason: string;
      role: boolean;
      catchAll: boolean;
    };
    expect(single.email).toBe("support@github.com");
    expect(single.score).toBe(0.87654321);
    expect(single.confidence).toBe(0.991234);
    expect(single.role).toBe(true);
    expect(single.catchAll).toBe(false);
    expect(single.reason).not.toContain(ACCESS_KEY);
    expect(single.reason).not.toContain(encodeURIComponent(ACCESS_KEY));

    const fast = await client.invoke("mailboxlayer_check_syntax_and_mx", {
      email: "user@gmail.com",
    }) as { smtpCheck: boolean; free: boolean };
    expect(fast.smtpCheck).toBe(false);
    expect(fast.free).toBe(true);

    const batch = await client.invoke("mailboxlayer_verify_emails_batch", {
      emails: ["alice@example.com", "ALICE@example.com", "throwaway@mailinator.com"],
      smtp: true,
    }) as {
      total: number;
      validFormatCount: number;
      disposableCount: number;
      smtpPassedCount: number;
      results: Array<{ email: string }>;
    };
    expect(batch.total).toBe(2);
    expect(batch.validFormatCount).toBe(2);
    expect(batch.disposableCount).toBe(1);
    expect(batch.smtpPassedCount).toBe(2);
    expect(batch.results.map((r) => r.email)).toEqual([
      "alice@example.com",
      "throwaway@mailinator.com",
    ]);

    const encodedKey = encodeURIComponent(ACCESS_KEY);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${MAILBOXLAYER_DEFAULT_URL}/check?email=probe%40example.com&smtp=0&access_key=${encodedKey}`,
      `GET ${MAILBOXLAYER_DEFAULT_URL}/check?email=support%40github.com&smtp=1&catch_all=1&access_key=${encodedKey}`,
      `GET ${MAILBOXLAYER_DEFAULT_URL}/check?email=user%40gmail.com&smtp=0&access_key=${encodedKey}`,
      `GET ${MAILBOXLAYER_DEFAULT_URL}/check?email=alice%40example.com&smtp=1&access_key=${encodedKey}`,
      `GET ${MAILBOXLAYER_DEFAULT_URL}/check?email=throwaway%40mailinator.com&smtp=1&access_key=${encodedKey}`,
    ]);
    for (const c of calls) {
      expect(c.authHeader).toBeNull();
    }
  });

  it("rejects invalid inputs with zero calls, enforces payload/error/4 MiB guards, and retries 429 cleanly", async () => {
    let calls = 0;
    const guardClient = mailboxlayerClient(HEADERS, async () => {
      calls += 1;
      return jsonResponse({});
    });

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["mailboxlayer_verify_email", { email: "" }],
      ["mailboxlayer_verify_email", { email: "not-an-email" }],
      ["mailboxlayer_verify_email", { email: "two@@at.com" }],
      ["mailboxlayer_verify_email", { email: "bad space@example.com" }],
      ["mailboxlayer_verify_email", { email: "a@b.com", extra: true }],
      ["mailboxlayer_check_syntax_and_mx", { email: "@missinglocal.com" }],
      ["mailboxlayer_verify_emails_batch", { emails: [] }],
      ["mailboxlayer_verify_emails_batch", { emails: Array.from({ length: 11 }, (_, i) => `u${i}@example.com`) }],
    ];
    for (const [tool, params] of badCases) {
      await expect(guardClient.invoke(tool, params)).rejects.toMatchObject({
        status: 422,
        details: { code: "mailboxlayer_invalid_arguments" },
      });
    }
    expect(calls).toBe(0);

    // Empty {} and [null] upstream payloads -> 502 mailboxlayer_invalid_response
    const emptyClient = mailboxlayerClient(HEADERS, async () => jsonResponse({}));
    await expect(emptyClient.probe()).rejects.toMatchObject({ status: 502, details: { code: "mailboxlayer_invalid_response" } });
    await expect(emptyClient.invoke("mailboxlayer_verify_email", { email: "a@b.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "mailboxlayer_invalid_response" },
    });

    const arrayClient = mailboxlayerClient(HEADERS, async () => jsonResponse([null]));
    await expect(arrayClient.invoke("mailboxlayer_verify_email", { email: "a@b.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "mailboxlayer_invalid_response" },
    });

    // APILayer error mapping + secret redaction in error message
    const authErrClient = mailboxlayerClient(HEADERS, async () =>
      jsonResponse({
        success: false,
        error: { code: 101, type: "invalid_access_key", info: `Bad key ${ACCESS_KEY}` },
      }),
    );
    await expect(authErrClient.probe()).rejects.toSatisfy((err: { status: number; message: string; details?: { code?: string } }) =>
      err.status === 401 &&
      err.details?.code === "mailboxlayer_auth_failed" &&
      !err.message.includes(ACCESS_KEY),
    );

    const quotaErrClient = mailboxlayerClient(HEADERS, async () =>
      jsonResponse({
        success: false,
        error: { code: 104, type: "usage_limit_reached", info: "Monthly limit reached." },
      }),
    );
    await expect(quotaErrClient.invoke("mailboxlayer_verify_email", { email: "a@b.com" })).rejects.toMatchObject({
      status: 429,
      details: { code: "mailboxlayer_rate_limited" },
    });

    // 429 Retry-After=0 retry succeeds on 2nd attempt
    let attempts = 0;
    const retryClient = mailboxlayerClient(HEADERS, async () => {
      attempts += 1;
      if (attempts === 1) {
        return jsonResponse({ message: "Too many requests" }, 429, { "retry-after": "0" });
      }
      return jsonResponse({ email: "ok@example.com", format_valid: true, mx_found: true, smtp_check: true, score: 0.9 });
    });
    const retried = await retryClient.invoke("mailboxlayer_verify_email", { email: "ok@example.com" }) as { formatValid: boolean };
    expect(retried.formatValid).toBe(true);
    expect(attempts).toBe(2);

    // 4 MiB response cap
    const hugeClient = mailboxlayerClient(HEADERS, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 128), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(hugeClient.invoke("mailboxlayer_verify_email", { email: "a@b.com" })).rejects.toMatchObject({
      status: 502,
      details: { code: "mailboxlayer_response_too_large" },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("honors HTTP-date Retry-After, aborts mid-wait, and fails fast when Retry-After exceeds deadlineAt", async () => {
    vi.useFakeTimers();
    const baseNow = Date.UTC(2026, 11, 13, 12, 0, 0);
    vi.setSystemTime(baseNow);

    // (a) HTTP-date Retry-After delayed retry succeeds after timer advances
    let dateAttempts = 0;
    const retryDate = new Date(baseNow + 1_500).toUTCString();
    const dateClient = mailboxlayerClient(HEADERS, async () => {
      dateAttempts += 1;
      if (dateAttempts === 1) {
        return jsonResponse({ message: "Too many requests" }, 429, { "retry-after": retryDate });
      }
      return jsonResponse({ email: "ok@example.com", format_valid: true, mx_found: true, smtp_check: true, score: 0.9 });
    });
    const datePromise = dateClient.invoke("mailboxlayer_verify_email", { email: "ok@example.com" });
    await vi.advanceTimersByTimeAsync(1_500);
    const dateResult = await datePromise as { formatValid: boolean };
    expect(dateResult.formatValid).toBe(true);
    expect(dateAttempts).toBe(2);

    // (b) AbortSignal cancellation mid-wait rejects with 504 mailboxlayer_deadline_exceeded
    const controller = new AbortController();
    const abortClient = mailboxlayerClient(
      HEADERS,
      async () => jsonResponse({ message: "Too many requests" }, 429, { "retry-after": "2" }),
      controller.signal,
      baseNow + 10_000,
    );
    const abortPromise = abortClient.invoke("mailboxlayer_verify_email", { email: "abort@example.com" });
    const abortRejection = expect(abortPromise).rejects.toMatchObject({
      status: 504,
      details: { code: "mailboxlayer_deadline_exceeded" },
    });
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await abortRejection;

    // (c) Retry-After crossing deadlineAt fails fast with 429 (no sleep / single upstream attempt)
    let deadlineAttempts = 0;
    const deadlineClient = mailboxlayerClient(
      HEADERS,
      async () => {
        deadlineAttempts += 1;
        return jsonResponse({ message: "Too many requests" }, 429, { "retry-after": "5" });
      },
      undefined,
      Date.now() + 1_000,
    );
    await expect(deadlineClient.invoke("mailboxlayer_verify_email", { email: "fast@example.com" })).rejects.toMatchObject({
      status: 429,
      details: { code: "mailboxlayer_rate_limited" },
    });
    expect(deadlineAttempts).toBe(1);

    // (d) Retry-After: 3600 during probe() (no outer signal/deadlineAt) fails fast with 429 and 1 attempt
    let longRetryAttempts = 0;
    const longRetryClient = mailboxlayerClient(HEADERS, async () => {
      longRetryAttempts += 1;
      return jsonResponse({ message: "Too many requests" }, 429, { "retry-after": "3600" });
    });
    await expect(longRetryClient.probe()).rejects.toMatchObject({
      status: 429,
      details: { code: "mailboxlayer_rate_limited" },
    });
    expect(longRetryAttempts).toBe(1);
  });
});
