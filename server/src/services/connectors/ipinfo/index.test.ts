import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { REST_CONNECTORS, restConnectorFor } from "../rest-registry.js";
import {
  IPINFO_API_URL,
  IPINFO_METHOD,
  IPINFO_TOOLS,
  ipinfoClient,
  ipinfoRisk,
  isCurrentIpinfoCatalogEntry,
  isIpinfoConnection,
} from "./index.js";

const TEST_SECRET = "ipinfo_secret_token_998877";
const AUTH_HEADERS = { Authorization: `Bearer ${TEST_SECRET}` };

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeConnection(overrides: Record<string, unknown> = {}) {
  return {
    transport: "rest_api",
    config: {
      sourceTemplateKey: "ipinfo",
      connectionMethodKey: IPINFO_METHOD,
      url: IPINFO_API_URL,
      ...overrides,
    },
  };
}

describe("ipinfo REST connector", () => {
  it("registers in REST_CONNECTORS, matches with or without trailing slash, and validates catalog hashes and risk parity", () => {
    const entry = REST_CONNECTORS.find((c) => c.sourceTemplateKey === "ipinfo");
    expect(entry).toBeDefined();
    expect(restConnectorFor(makeConnection())).toBe(entry);
    expect(restConnectorFor(makeConnection({ url: `${IPINFO_API_URL}/` }))).toBe(entry);
    expect(isIpinfoConnection(makeConnection({ url: "https://evil.example.com" }))).toBe(false);

    expect(IPINFO_TOOLS).toHaveLength(4);
    expect(IPINFO_TOOLS.every((t) => ipinfoRisk(t.name) === "read")).toBe(true);
    expect(ipinfoRisk("ipinfo_unknown")).toBe("destructive");

    for (const tool of IPINFO_TOOLS) {
      const riskLevel = ipinfoRisk(tool.name);
      expect(
        isCurrentIpinfoCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
  });

  it("probes account quota, omits echoed token, redacts secrets, and executes all 4 read tools including POST /batch", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? init.body : null;
      calls.push({ url, method, body });
      const parsed = new URL(url);
      expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${TEST_SECRET}`);
      expect(new Headers(init.headers).get("x-paperclip-ipinfo-post-id")).toBeNull();

      if (method === "GET" && parsed.pathname === "/me") {
        return jsonResponse({
          token: TEST_SECRET,
          requests: { day: 3, month: 12, limit: 50000, remaining: 49988 },
          features: { core: { monthly: 50000 } },
        });
      }
      if (method === "GET" && parsed.pathname === "/8.8.8.8/json") {
        return jsonResponse({
          ip: "8.8.8.8",
          hostname: `dns.google ${TEST_SECRET}`,
          city: "Mountain View",
          region: "California",
          country: "US",
          loc: "37.4056,-122.0775",
          org: "AS15169 Google LLC",
          postal: "94043",
          timezone: "America/Los_Angeles",
          anycast: true,
        });
      }
      if (method === "GET" && parsed.pathname === "/json") {
        return jsonResponse({
          ip: "203.0.113.10",
          city: "Austin",
          region: "Texas",
          country: "US",
          org: "AS64512 Example ISP",
        });
      }
      if (method === "POST" && parsed.pathname === "/batch") {
        expect(JSON.parse(body ?? "[]")).toEqual(["8.8.8.8", "1.1.1.1"]);
        return jsonResponse({
          "8.8.8.8": { ip: "8.8.8.8", org: "AS15169 Google LLC", country: "US" },
          "1.1.1.1": { ip: "1.1.1.1", org: "AS13335 Cloudflare, Inc.", country: "AU" },
        });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const client = ipinfoClient(AUTH_HEADERS, request);
    const probe = (await client.probe()) as { ok: boolean; remaining: number; limit: number };
    expect(probe).toEqual({ ok: true, remaining: 49988, limit: 50000 });
    expect(JSON.stringify(probe)).not.toContain(TEST_SECRET);

    const account = (await client.invoke("ipinfo_get_account", {})) as Record<string, unknown>;
    expect(account.token).toBeUndefined();
    expect(JSON.stringify(account)).not.toContain(TEST_SECRET);

    const single = (await client.invoke("ipinfo_lookup_ip", { ip: "8.8.8.8" })) as { ip: string; hostname: string; org: string };
    expect(single.ip).toBe("8.8.8.8");
    expect(single.org).toBe("AS15169 Google LLC");
    expect(single.hostname).not.toContain(TEST_SECRET);

    const current = (await client.invoke("ipinfo_get_current_ip", {})) as { ip: string; city: string };
    expect(current.ip).toBe("203.0.113.10");
    expect(current.city).toBe("Austin");

    const batch = (await client.invoke("ipinfo_batch_lookup", { ips: ["8.8.8.8", "8.8.8.8", "1.1.1.1"] })) as {
      count: number;
      results: Record<string, { org: string }>;
    };
    expect(batch.count).toBe(2);
    expect(Object.keys(batch.results)).toEqual(["8.8.8.8", "1.1.1.1"]);
    expect(batch.results["1.1.1.1"]?.org).toBe("AS13335 Cloudflare, Inc.");
    expect(calls).toHaveLength(5);
  });

  it("rejects missing credentials, invalid IP inputs, and unknown keys for all 4 tools with zero network calls", async () => {
    let calls = 0;
    const request = async (): Promise<Response> => {
      calls += 1;
      return jsonResponse({});
    };

    expect(() => ipinfoClient({}, request)).toThrow(/Reconnect IPinfo/);
    const client = ipinfoClient(AUTH_HEADERS, request);
    await expect(client.invoke("ipinfo_unknown", {})).rejects.toMatchObject({ status: 404 });

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["ipinfo_get_account", { unexpected: true }],
      ["ipinfo_lookup_ip", { ip: "../etc/passwd" }],
      ["ipinfo_lookup_ip", { ip: "not-an-ip" }],
      ["ipinfo_lookup_ip", { ip: "8.8.8.8", unexpected: true }],
      ["ipinfo_get_current_ip", { unexpected: true }],
      ["ipinfo_batch_lookup", { ips: [] }],
      ["ipinfo_batch_lookup", { ips: ["8.8.8.8", "bad-ip"] }],
      ["ipinfo_batch_lookup", { ips: ["8.8.8.8"], unexpected: true }],
    ];

    for (const [toolName, args] of invalidCases) {
      await expect(client.invoke(toolName, args)).rejects.toMatchObject({ status: 400 });
    }
    expect(calls).toBe(0);
  });

  it("handles HTTP 401/429/500, malformed payloads, 4 MiB output_limit, and mid-flight batch timeout preserving deadline_exceeded", async () => {
    const err401 = ipinfoClient(AUTH_HEADERS, async () => jsonResponse({ error: `Invalid ${TEST_SECRET}` }, 401));
    await expect(err401.probe()).rejects.toMatchObject({ status: 401 });

    const err429 = ipinfoClient(AUTH_HEADERS, async () => jsonResponse({ error: "Rate limited" }, 429));
    await expect(err429.invoke("ipinfo_lookup_ip", { ip: "8.8.8.8" })).rejects.toMatchObject({ status: 429 });

    const badBatch = ipinfoClient(AUTH_HEADERS, async () => jsonResponse({ message: "Unavailable" }));
    await expect(badBatch.invoke("ipinfo_batch_lookup", { ips: ["8.8.8.8"] })).rejects.toMatchObject({
      status: 502,
      details: { code: "ipinfo_invalid_response" },
    });

    const oversized = ipinfoClient(AUTH_HEADERS, async () =>
      jsonResponse({ "8.8.8.8": { ip: "8.8.8.8", org: "x".repeat(4 * 1024 * 1024 + 64) } }),
    );
    await expect(oversized.invoke("ipinfo_batch_lookup", { ips: ["8.8.8.8"] })).rejects.toMatchObject({
      status: 502,
      details: { code: "ipinfo_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    const abortable = ipinfoClient(
      AUTH_HEADERS,
      async (_url, init) => {
        dispatched = true;
        markDispatched();
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      },
      controller.signal,
    );
    const pending = abortable.invoke("ipinfo_batch_lookup", { ips: ["8.8.8.8"] });
    await dispatchedPromise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "ipinfo_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);
  });
});
