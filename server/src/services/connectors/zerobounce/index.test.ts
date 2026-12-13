import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  isCurrentZeroBounceCatalogEntry,
  isZeroBounceConnection,
  ZEROBOUNCE_TOOLS,
  zerobounceClient,
  zerobounceRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ZeroBounce REST connector", () => {
  it("registers in REST_CONNECTORS and matches rest-api-key connections", () => {
    const connection = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "zerobounce",
        connectionMethodKey: "rest-api-key",
        url: "https://api.zerobounce.net/v2",
      },
    };
    expect(isZeroBounceConnection(connection)).toBe(true);
    expect(restConnectorFor(connection)?.sourceTemplateKey).toBe("zerobounce");
    expect(
      isZeroBounceConnection({
        ...connection,
        config: { ...connection.config, url: "https://evil.example.com/v2" },
      }),
    ).toBe(false);
    expect(ZEROBOUNCE_TOOLS).toHaveLength(6);
    for (const tool of ZEROBOUNCE_TOOLS) {
      const riskLevel = zerobounceRisk(tool.name);
      expect(riskLevel).toBe("read");
      expect(
        isCurrentZeroBounceCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(
      isCurrentZeroBounceCatalogEntry({
        toolName: "zerobounce_unknown",
        versionHash: "bad",
        schemaHash: "bad",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("dispatches probe and all 6 tools with exact URLs, query api_key, and stripped Authorization header", async () => {
    const calls: Array<{
      url: string;
      method: string;
      authorization: string | null;
    }> = [];

    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        authorization: headers.get("authorization"),
      });
      if (url.includes("/getcredits")) return jsonResponse({ Credits: "100" });
      if (url.includes("/getapiusage")) return jsonResponse({ total: 12, status_valid: 10, start_date: "12/1/2026", end_date: "12/13/2026" });
      if (url.includes("/validate")) return jsonResponse({ address: "valid@example.com", status: "valid", domain: "example.com" });
      if (url.includes("/guessformat")) return jsonResponse({ domain: "example.com", format: "first.last", confidence: "high" });
      if (url.includes("/activity")) return jsonResponse({ found: true, active_in_days: "30" });
      if (url.includes("/scoring")) return jsonResponse({ address: "valid@example.com", score: 9.5 });
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = zerobounceClient({ Authorization: "Bearer zb_secret_token_999" }, request);

    await expect(client.probe()).resolves.toEqual({ status: "ok", credits: "100" });
    await expect(client.invoke("zerobounce_get_credits", {})).resolves.toEqual({ credits: "100" });
    await expect(
      client.invoke("zerobounce_get_api_usage", { startDate: "2026-12-01", endDate: "2026-12-13" }),
    ).resolves.toMatchObject({ total: 12, status_valid: 10 });
    await expect(
      client.invoke("zerobounce_validate_email", { email: "valid@example.com", ipAddress: "198.51.100.1", timeout: 10 }),
    ).resolves.toMatchObject({ address: "valid@example.com", status: "valid" });
    await expect(
      client.invoke("zerobounce_guess_email_format", { domain: "example.com", firstName: "Ada", lastName: "Lovelace" }),
    ).resolves.toMatchObject({ domain: "example.com", format: "first.last" });
    await expect(
      client.invoke("zerobounce_get_email_activity", { email: "valid@example.com" }),
    ).resolves.toMatchObject({ found: true, active_in_days: "30" });
    await expect(
      client.invoke("zerobounce_score_email", { email: "valid@example.com" }),
    ).resolves.toMatchObject({ address: "valid@example.com", score: 9.5 });

    expect(calls).toHaveLength(7);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.authorization).toBeNull();
      const parsed = new URL(call.url);
      expect(parsed.origin).toBe("https://api.zerobounce.net");
      expect(parsed.searchParams.get("api_key")).toBe("zb_secret_token_999");
    }
    expect(calls[2].url).toContain("start_date=2026-12-01");
    expect(calls[2].url).toContain("end_date=2026-12-13");
    expect(calls[3].url).toContain("email=valid%40example.com");
    expect(calls[3].url).toContain("ip_address=198.51.100.1");
    expect(calls[3].url).toContain("timeout=10");
    expect(calls[4].url).toContain("domain=example.com");
    expect(calls[4].url).toContain("first_name=Ada");
    expect(calls[4].url).toContain("last_name=Lovelace");
  });

  it("rejects missing credentials, invalid inputs, invalid calendar dates, unknown keys, and unknown tools", async () => {
    expect(() => zerobounceClient({})).toThrow(/missing/i);

    const client = zerobounceClient({ Authorization: "Bearer zb_secret_token_999" }, async () =>
      jsonResponse({ Credits: "100" }),
    );

    await expect(client.invoke("zerobounce_get_credits", { extra: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("zerobounce_get_api_usage", { startDate: "2026-02-30", endDate: "2026-03-01" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("zerobounce_get_api_usage", { startDate: "2026-12-13", endDate: "2026-12-01" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("zerobounce_validate_email", { email: "not-an-email" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("zerobounce_validate_email", { email: "valid@example.com", timeout: 99 }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("zerobounce_validate_email", { email: "valid@example.com", ipAddress: "999.999.999.999" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("zerobounce_validate_email", { email: "valid@example.com", ipAddress: "::::" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      client.invoke("zerobounce_guess_email_format", { domain: "../etc/passwd" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("zerobounce_nonexistent", {})).rejects.toMatchObject({ status: 404 });
  });

  it("handles Credits -1 auth failure, API error envelopes, HTTP errors, credential redaction, 4 MiB limit, and timeouts", async () => {
    const badKeyClient = zerobounceClient({ Authorization: "Bearer zb_bad_key" }, async () =>
      jsonResponse({ Credits: "-1" }),
    );
    await expect(badKeyClient.probe()).rejects.toMatchObject({
      status: 401,
      details: { code: "zerobounce_auth_failed" },
    });

    const errorEnvelopeClient = zerobounceClient({ Authorization: "Bearer zb_secret_leak_42" }, async () =>
      jsonResponse({ error: "Invalid API key zb_secret_leak_42" }),
    );
    await expect(
      errorEnvelopeClient.invoke("zerobounce_validate_email", { email: "valid@example.com" }),
    ).rejects.toSatisfy((err: { status?: number; message?: string }) => {
      return err.status === 401 && !String(err.message).includes("zb_secret_leak_42");
    });

    const leakInDataClient = zerobounceClient({ Authorization: "Bearer zb_secret_leak_42" }, async () =>
      jsonResponse({ address: "valid@example.com", note: "echo zb_secret_leak_42" }),
    );
    const sanitized = await leakInDataClient.invoke("zerobounce_validate_email", { email: "valid@example.com" });
    expect(JSON.stringify(sanitized)).not.toContain("zb_secret_leak_42");

    const serverErrorClient = zerobounceClient({ Authorization: "Bearer zb_secret_leak_42" }, async () =>
      new Response("upstream failure zb_secret_leak_42", { status: 503 }),
    );
    await expect(serverErrorClient.probe()).rejects.toSatisfy((err: { status?: number; message?: string }) => {
      return err.status === 503 && !String(err.message).includes("zb_secret_leak_42");
    });

    const hugeClient = zerobounceClient({ Authorization: "Bearer zb_secret_leak_42" }, async () =>
      new Response(JSON.stringify({ address: "a@b.com", blob: "x".repeat(4 * 1024 * 1024 + 512) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(
      hugeClient.invoke("zerobounce_validate_email", { email: "valid@example.com" }),
    ).rejects.toMatchObject({ status: 502 });

    const timeoutClient = zerobounceClient(
      { Authorization: "Bearer zb_secret_leak_42" },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        }),
      undefined,
      Date.now() + 20,
    );
    await expect(timeoutClient.probe()).rejects.toMatchObject({ status: 504 });
  });
});
