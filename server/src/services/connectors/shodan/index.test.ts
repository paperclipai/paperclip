import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  SHODAN_BASE_URL,
  SHODAN_METHOD,
  SHODAN_TOOLS,
  isCurrentShodanCatalogEntry,
  isShodanConnection,
  shodanClient,
  shodanRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("shodan connector", () => {
  it("registers in REST_CONNECTORS with reviewed read-only catalog and descriptor hashes", () => {
    const conn = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "shodan",
        connectionMethodKey: SHODAN_METHOD,
        url: SHODAN_BASE_URL,
      },
    };
    expect(isShodanConnection(conn)).toBe(true);
    expect(
      isShodanConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "shodan",
          connectionMethodKey: SHODAN_METHOD,
          url: "https://evil.example",
        },
      }),
    ).toBe(false);
    expect(restConnectorFor(conn)?.sourceTemplateKey).toBe("shodan");

    expect(SHODAN_TOOLS.map(tool => tool.name)).toEqual([
      "shodan_get_api_info",
      "shodan_dns_resolve",
      "shodan_dns_reverse",
      "shodan_list_ports",
      "shodan_list_protocols",
      "shodan_get_host",
    ]);
    for (const tool of SHODAN_TOOLS) {
      const risk = shodanRisk(tool.name);
      expect(risk).toBe("read");
      expect(
        isCurrentShodanCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, risk),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel: risk,
        }),
      ).toBe(true);
    }
    expect(shodanRisk("shodan_unlisted")).toBe("write");
  });

  it("injects key query param (stripping Authorization), handles all 6 read tools with pagination, and redacts raw + encoded keys", async () => {
    const secret = "sh_key+123/abc=99";
    const encodedSecret = encodeURIComponent(secret);
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const client = shodanClient({ Authorization: `Bearer ${secret}` }, async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push({ url, method: init.method ?? "GET", auth: headers.get("authorization") });
      if (url.includes("/api-info")) {
        return jsonResponse({ plan: "oss", query_credits: 0, scan_credits: 0, note: secret });
      }
      if (url.includes("/dns/resolve")) {
        return jsonResponse({ "google.com": "142.250.217.14" });
      }
      if (url.includes("/dns/reverse")) {
        return jsonResponse({ "8.8.8.8": ["dns.google"] });
      }
      if (url.includes("/shodan/ports")) {
        return jsonResponse([22, 80, 443, 8080]);
      }
      if (url.includes("/shodan/protocols")) {
        return jsonResponse({
          http: `HTTP web protocol ${secret}`,
          https: `HTTPS TLS protocol ${encodedSecret}`,
          ssh: "Secure Shell",
        });
      }
      return jsonResponse({ ip_str: "8.8.8.8", ports: [53, 443], org: `Google LLC ${secret}` });
    });

    expect(await client.probe()).toEqual({ connected: true, plan: "oss", query_credits: 0, scan_credits: 0 });

    const info = (await client.invoke("shodan_get_api_info", {})) as Record<string, unknown>;
    expect(info.plan).toBe("oss");
    expect(JSON.stringify(info)).not.toContain(secret);

    const resolved = (await client.invoke("shodan_dns_resolve", { hostnames: ["Google.COM"] })) as Record<string, unknown>;
    expect(resolved.count).toBe(1);

    const reversed = (await client.invoke("shodan_dns_reverse", { ips: ["8.8.8.8"] })) as Record<string, unknown>;
    expect(reversed.count).toBe(1);

    const ports = (await client.invoke("shodan_list_ports", { limit: 2, offset: 1 })) as {
      totalCount: number;
      count: number;
      hasMore: boolean;
      nextOffset: number | null;
      ports: number[];
    };
    expect(ports).toEqual({ totalCount: 4, count: 2, offset: 1, hasMore: true, nextOffset: 3, ports: [80, 443] });

    const protocols = (await client.invoke("shodan_list_protocols", { query: "http", limit: 1, offset: 0 })) as {
      totalCount: number;
      count: number;
      hasMore: boolean;
      nextOffset: number | null;
      protocols: Array<{ name: string; description: string }>;
    };
    expect(protocols.totalCount).toBe(2);
    expect(protocols.hasMore).toBe(true);
    expect(protocols.nextOffset).toBe(1);
    expect(JSON.stringify(protocols)).not.toContain(secret);
    expect(JSON.stringify(protocols)).not.toContain(encodedSecret);

    const host = (await client.invoke("shodan_get_host", { ip: "8.8.8.8", minify: true })) as Record<string, unknown>;
    expect(host.ip_str).toBe("8.8.8.8");
    expect(JSON.stringify(host)).not.toContain(secret);

    expect(calls).toHaveLength(7);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.auth).toBeNull();
      expect(new URL(call.url).searchParams.get("key")).toBe(secret);
    }
    const resolveUrl = new URL(calls[2]!.url);
    expect(resolveUrl.origin + resolveUrl.pathname).toBe(`${SHODAN_BASE_URL}/dns/resolve`);
    expect(resolveUrl.searchParams.get("hostnames")).toBe("google.com");
    const hostUrl = new URL(calls[6]!.url);
    expect(hostUrl.origin + hostUrl.pathname).toBe(`${SHODAN_BASE_URL}/shodan/host/8.8.8.8`);
    expect(hostUrl.searchParams.get("minify")).toBe("true");
  });

  it("rejects invalid hostnames, bad IPs, invalid pagination, and unknown keys with zero upstream calls", async () => {
    const client = shodanClient({ Authorization: "Bearer test_key" }, async () => {
      throw new Error("should not call upstream");
    });

    await expect(client.invoke("shodan_get_api_info", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "shodan_invalid_arguments" },
    });
    await expect(client.invoke("shodan_dns_resolve", { hostnames: ["https://google.com"] })).rejects.toMatchObject({
      status: 422,
      details: { code: "shodan_invalid_arguments" },
    });
    await expect(client.invoke("shodan_dns_resolve", { hostnames: ["google.com"], extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "shodan_invalid_arguments" },
    });
    await expect(client.invoke("shodan_dns_reverse", { ips: ["not-an-ip"] })).rejects.toMatchObject({
      status: 422,
      details: { code: "shodan_invalid_arguments" },
    });
    await expect(client.invoke("shodan_dns_reverse", { ips: ["8.8.8.8"], extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "shodan_invalid_arguments" },
    });
    await expect(client.invoke("shodan_list_ports", { offset: -1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "shodan_invalid_arguments" },
    });
    await expect(client.invoke("shodan_list_protocols", { extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "shodan_invalid_arguments" },
    });
    await expect(client.invoke("shodan_get_host", { ip: "bad" })).rejects.toMatchObject({
      status: 422,
      details: { code: "shodan_invalid_arguments" },
    });
    await expect(client.invoke("shodan_get_host", { ip: "8.8.8.8", extra: 1 })).rejects.toMatchObject({
      status: 422,
      details: { code: "shodan_invalid_arguments" },
    });
    await expect(client.invoke("shodan_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "shodan_unknown_tool" },
    });
  });

  it("maps HTTP 401/403/429, guards malformed payloads, enforces 4 MiB cap, and respects AbortSignal", async () => {
    const authClient = shodanClient({ Authorization: "Bearer bad" }, async () =>
      jsonResponse({ error: "Invalid API key" }, 401),
    );
    await expect(authClient.probe()).rejects.toMatchObject({
      status: 401,
      details: { code: "shodan_auth_failed" },
    });

    const tierClient = shodanClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ error: "Requires membership or higher to access" }, 403),
    );
    await expect(tierClient.invoke("shodan_get_host", { ip: "8.8.8.8" })).rejects.toMatchObject({
      status: 403,
      details: { code: "shodan_forbidden" },
    });

    const rateLimited = shodanClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ error: "Rate limit exceeded" }, 429),
    );
    await expect(rateLimited.invoke("shodan_get_api_info", {})).rejects.toMatchObject({
      status: 429,
      details: { code: "shodan_rate_limited" },
    });

    const leakSecret = "sh_err+key/99=z";
    const encodedLeakSecret = encodeURIComponent(leakSecret);
    const dnsErrorClient = shodanClient({ Authorization: `Bearer ${leakSecret}` }, async () =>
      jsonResponse({ error: `Denied for key ${leakSecret} and ${encodedLeakSecret}` }),
    );
    let dnsErrorMessage = "";
    try {
      await dnsErrorClient.invoke("shodan_dns_resolve", { hostnames: ["google.com"] });
    } catch (err) {
      expect(err).toMatchObject({ status: 403, details: { code: "shodan_forbidden" } });
      dnsErrorMessage = (err as Error).message;
    }
    expect(dnsErrorMessage).toContain("[REDACTED]");
    expect(dnsErrorMessage).not.toContain(leakSecret);
    expect(dnsErrorMessage).not.toContain(encodedLeakSecret);

    const badResolve = shodanClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ "google.com": 123 }),
    );
    await expect(badResolve.invoke("shodan_dns_resolve", { hostnames: ["google.com"] })).rejects.toMatchObject({
      status: 502,
      details: { code: "shodan_invalid_response" },
    });

    const badReverseNonArray = shodanClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ "8.8.8.8": "dns.google" }),
    );
    await expect(badReverseNonArray.invoke("shodan_dns_reverse", { ips: ["8.8.8.8"] })).rejects.toMatchObject({
      status: 502,
      details: { code: "shodan_invalid_response" },
    });

    const badReverseNonStringItem = shodanClient({ Authorization: "Bearer ok" }, async () =>
      jsonResponse({ "8.8.8.8": [123] }),
    );
    await expect(badReverseNonStringItem.invoke("shodan_dns_reverse", { ips: ["8.8.8.8"] })).rejects.toMatchObject({
      status: 502,
      details: { code: "shodan_invalid_response" },
    });

    const badApiInfo = shodanClient({ Authorization: "Bearer ok" }, async () => jsonResponse({}));
    await expect(badApiInfo.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "shodan_invalid_response" },
    });

    const badPorts = shodanClient({ Authorization: "Bearer ok" }, async () => jsonResponse(["not-a-port"]));
    await expect(badPorts.invoke("shodan_list_ports", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "shodan_invalid_response" },
    });

    const oversized = shodanClient({ Authorization: "Bearer ok" }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 64), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(oversized.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "shodan_output_limit" },
    });

    const controller = new AbortController();
    controller.abort();
    const aborted = shodanClient(
      { Authorization: "Bearer ok" },
      async () => jsonResponse({ plan: "oss", query_credits: 0, scan_credits: 0 }),
      controller.signal,
    );
    await expect(aborted.probe()).rejects.toMatchObject({
      status: 504,
      details: { code: "shodan_deadline_exceeded" },
    });
  });
});
