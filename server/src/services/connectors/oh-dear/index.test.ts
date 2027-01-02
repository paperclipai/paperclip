import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  OH_DEAR_API_BASE_URL,
  OH_DEAR_MAX_RESPONSE_BYTES,
  OH_DEAR_METHOD,
  OH_DEAR_TOOLS,
  isCurrentOhDearCatalogEntry,
  isOhDearConnection,
  ohDearClient,
  ohDearRisk,
} from "./index.js";

const SECRET_TOKEN = "oh_dear_secret_token_9876543210";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sampleMonitor(overrides: Record<string, unknown> = {}) {
  return {
    id: 105102,
    team_id: 24341,
    type: "http",
    url: "https://example.com",
    uses_https: true,
    label: "example.com",
    group_name: "core",
    tags: ["prod"],
    latest_run_date: "2026-12-13 16:34:11",
    summarized_check_result: "succeeded",
    checks: [
      {
        id: 1280667,
        type: "uptime",
        label: "Uptime",
        enabled: true,
        latest_run_ended_at: "2026-12-13 16:34:11",
        latest_run_result: "succeeded",
        summary: "Up",
        active_snooze: null,
      },
    ],
    ...overrides,
  };
}

describe("oh-dear reviewed REST connector", () => {
  it("matches connection shapes, registry lookup, risk levels, and catalog hashes", () => {
    expect(
      isOhDearConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "oh-dear",
          connectionMethodKey: OH_DEAR_METHOD,
          url: OH_DEAR_API_BASE_URL,
        },
      }),
    ).toBe(true);
    expect(
      isOhDearConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "oh-dear",
          methodKey: OH_DEAR_METHOD,
          serverUrl: `${OH_DEAR_API_BASE_URL}/`,
        },
      }),
    ).toBe(true);
    expect(
      isOhDearConnection({
        transport: "mcp",
        config: {
          sourceTemplateKey: "oh-dear",
          connectionMethodKey: OH_DEAR_METHOD,
          url: OH_DEAR_API_BASE_URL,
        },
      }),
    ).toBe(false);
    expect(
      isOhDearConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "oh-dear",
          connectionMethodKey: OH_DEAR_METHOD,
          url: "https://evil.example.com/api",
        },
      }),
    ).toBe(false);

    const registered = restConnectorFor({
      transport: "rest_api",
      config: {
        sourceTemplateKey: "oh-dear",
        connectionMethodKey: OH_DEAR_METHOD,
        url: OH_DEAR_API_BASE_URL,
      },
    });
    expect(registered?.sourceTemplateKey).toBe("oh-dear");
    expect(registered?.tools).toHaveLength(9);

    expect(ohDearRisk("oh_dear_list_monitors")).toBe("read");
    expect(ohDearRisk("oh_dear_get_monitor")).toBe("read");
    expect(ohDearRisk("oh_dear_get_uptime")).toBe("read");
    expect(ohDearRisk("oh_dear_get_downtime")).toBe("read");
    expect(ohDearRisk("oh_dear_list_broken_links")).toBe("read");
    expect(ohDearRisk("oh_dear_get_certificate_health")).toBe("read");
    expect(ohDearRisk("oh_dear_list_status_pages")).toBe("read");
    expect(ohDearRisk("oh_dear_request_check_run")).toBe("write");
    expect(ohDearRisk("oh_dear_snooze_check")).toBe("write");

    for (const tool of OH_DEAR_TOOLS) {
      const risk = ohDearRisk(tool.name);
      const hash = descriptorHash(tool, risk);
      const schemaHash = stableHash(tool.inputSchema);
      expect(
        isCurrentOhDearCatalogEntry({
          toolName: tool.name,
          versionHash: hash,
          schemaHash,
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentOhDearCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash,
          riskLevel: risk,
        }),
      ).toBe(false);
    }
  });

  it("executes probe and all 9 tools with exact URLs, Bearer auth, and secret redaction", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];
    const client = ohDearClient(
      { Authorization: `Bearer ${SECRET_TOKEN}` },
      async (url, init) => {
        const headers = new Headers(init.headers);
        calls.push({
          url,
          method: init.method ?? "GET",
          auth: headers.get("authorization"),
          body: typeof init.body === "string" ? init.body : undefined,
        });
        const parsed = new URL(url);

        if (parsed.pathname === "/api/me") {
          return jsonResponse({
            id: 35390,
            name: "Dotta B",
            email: "private@example.com",
            teams: [{ id: 24341, name: "Team" }],
          });
        }
        if (parsed.pathname === "/api/monitors") {
          expect(parsed.searchParams.get("page[number]")).toBe("1");
          expect(parsed.searchParams.get("filter[team_id]")).toBe("24341");
          expect(parsed.searchParams.get("filter[group_name]")).toBe("core");
          return jsonResponse({
            data: [sampleMonitor({ label: `example ${SECRET_TOKEN}` })],
            meta: { current_page: 1, last_page: 1, total: 1 },
          });
        }
        if (parsed.pathname === "/api/monitors/105102") {
          return jsonResponse(sampleMonitor());
        }
        if (parsed.pathname === "/api/monitors/105102/uptime") {
          expect(parsed.searchParams.get("filter[started_at]")).toBe("20261201000000");
          expect(parsed.searchParams.get("filter[ended_at]")).toBe("20261213235959");
          expect(parsed.searchParams.get("split")).toBe("day");
          return jsonResponse([{ datetime: "2026-12-13 10:32:21", uptime_percentage: 100 }]);
        }
        if (parsed.pathname === "/api/monitors/105102/downtime") {
          return jsonResponse({
            data: [{ id: 9, started_at: "2026-12-12 01:00:00", ended_at: "2026-12-12 01:05:00" }],
            meta: { current_page: 1, last_page: 1, total: 1 },
          });
        }
        if (parsed.pathname === "/api/broken-links/105102") {
          return jsonResponse({
            data: [{ status_code: 404, crawled_url: "https://example.com/404", found_on_url: "https://example.com/", link_text: "Dead", internal: true }],
            meta: { current_page: 1, last_page: 1, total: 1 },
          });
        }
        if (parsed.pathname === "/api/certificate-health/105102") {
          return jsonResponse({
            certificate_details: {
              issuer: "Cloudflare TLS Issuing ECC CA 3",
              valid_from: "2026-11-24 23:48:34",
              valid_until: "2027-02-22 23:53:08",
            },
            certificate_checks: [{ type: "notFound", label: "Certificate is present", passed: true }],
            certificate_chain_issuers: ["Cloudflare TLS Issuing ECC CA 3"],
          });
        }
        if (parsed.pathname === "/api/status-pages") {
          return jsonResponse({
            data: [{ id: 1, team_id: 24341, title: "Main Status", domain: "status.example.com", full_url: "https://status.example.com", summarized_status: "up" }],
            meta: { current_page: 1, last_page: 1, total: 1 },
          });
        }
        if (parsed.pathname === "/api/checks/1280667/request-run" && init.method === "POST") {
          return jsonResponse({
            id: 1280667,
            type: "uptime",
            label: "Uptime",
            enabled: true,
            latest_run_result: "succeeded",
            summary: "Up",
          });
        }
        if (parsed.pathname === "/api/checks/1280667/snooze" && init.method === "POST") {
          expect(JSON.parse(String(init.body))).toEqual({ minutes: 30 });
          return jsonResponse({
            id: 1280667,
            type: "uptime",
            label: "Uptime",
            enabled: true,
            active_snooze: { ends_at: "2026-12-13 17:04:11" },
          });
        }
        return jsonResponse({}, 404);
      },
    );

    const probe = (await client.probe()) as Record<string, unknown>;
    expect(probe).toEqual({
      ok: true,
      workspaceLabel: "Dotta B",
      accountId: "35390",
      details: { teamCount: 1 },
    });
    expect(JSON.stringify(probe)).not.toContain("private@example.com");

    const list = (await client.invoke("oh_dear_list_monitors", {
      page: 1,
      teamId: 24341,
      groupName: "core",
    })) as { count: number; monitors: Array<Record<string, unknown>> };
    expect(list.count).toBe(1);
    expect(String(list.monitors[0]?.label)).not.toContain(SECRET_TOKEN);

    const mon = (await client.invoke("oh_dear_get_monitor", { monitorId: 105102 })) as {
      monitor: Record<string, unknown>;
    };
    expect(mon.monitor.id).toBe(105102);

    const uptime = (await client.invoke("oh_dear_get_uptime", {
      monitorId: 105102,
      startedAt: "20261201000000",
      endedAt: "20261213235959",
      split: "day",
    })) as { count: number; intervals: Array<Record<string, unknown>> };
    expect(uptime.count).toBe(1);
    expect(uptime.intervals[0]?.uptimePercentage).toBe(100);

    const downtime = (await client.invoke("oh_dear_get_downtime", {
      monitorId: 105102,
      startedAt: "20261201000000",
      endedAt: "20261213235959",
    })) as { count: number };
    expect(downtime.count).toBe(1);

    const broken = (await client.invoke("oh_dear_list_broken_links", { monitorId: 105102 })) as {
      count: number;
    };
    expect(broken.count).toBe(1);

    const cert = (await client.invoke("oh_dear_get_certificate_health", { monitorId: 105102 })) as {
      certificateDetails: { issuer: string };
    };
    expect(cert.certificateDetails.issuer).toBe("Cloudflare TLS Issuing ECC CA 3");

    const pages = (await client.invoke("oh_dear_list_status_pages", {})) as { count: number };
    expect(pages.count).toBe(1);

    const runRes = (await client.invoke("oh_dear_request_check_run", { checkId: 1280667 })) as {
      requested: boolean;
    };
    expect(runRes.requested).toBe(true);

    const snoozeRes = (await client.invoke("oh_dear_snooze_check", {
      checkId: 1280667,
      minutes: 30,
    })) as { snoozed: boolean; minutes: number };
    expect(snoozeRes.snoozed).toBe(true);
    expect(snoozeRes.minutes).toBe(30);

    expect(calls.every((c) => c.auth === `Bearer ${SECRET_TOKEN}`)).toBe(true);
  });

  it("rejects invalid inputs and unknown keys with zero network calls", async () => {
    let callCount = 0;
    const client = ohDearClient({ Authorization: `Bearer ${SECRET_TOKEN}` }, async () => {
      callCount += 1;
      return jsonResponse({});
    });

    const invalidCases: Array<[string, unknown]> = [
      ["oh_dear_list_monitors", { page: 0 }],
      ["oh_dear_list_monitors", { extra: true }],
      ["oh_dear_get_monitor", { monitorId: 0 }],
      ["oh_dear_get_uptime", { monitorId: 1, startedAt: "20260230000000", endedAt: "20261213235959" }],
      ["oh_dear_get_uptime", { monitorId: 1, startedAt: "20261213235959", endedAt: "20261201000000" }],
      ["oh_dear_get_downtime", { monitorId: 1, startedAt: "bad", endedAt: "20261213235959" }],
      ["oh_dear_list_broken_links", { monitorId: -1 }],
      ["oh_dear_get_certificate_health", { monitorId: 1, extra: 1 }],
      ["oh_dear_list_status_pages", { page: 5000 }],
      ["oh_dear_request_check_run", { checkId: 0 }],
      ["oh_dear_snooze_check", { checkId: 1, minutes: 0 }],
      ["oh_dear_snooze_check", { checkId: 1, minutes: 50000 }],
    ];

    for (const [toolName, args] of invalidCases) {
      await expect(client.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "oh_dear_invalid_arguments" },
      });
    }
    await expect(client.invoke("oh_dear_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "oh_dear_unknown_tool" },
    });
    expect(callCount).toBe(0);
    expect(() => ohDearClient({}, async () => jsonResponse({}))).toThrow(HttpError);
  });

  it("rejects empty payloads, maps HTTP errors, enforces 4 MiB cap, and distinguishes pre-aborted vs in-flight write timeouts", async () => {
    const emptyClient = ohDearClient({ Authorization: `Bearer ${SECRET_TOKEN}` }, async () =>
      jsonResponse({}),
    );
    await expect(emptyClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "oh_dear_invalid_response" },
    });
    await expect(emptyClient.invoke("oh_dear_list_monitors", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "oh_dear_invalid_response" },
    });
    await expect(emptyClient.invoke("oh_dear_get_monitor", { monitorId: 1 })).rejects.toMatchObject({
      status: 502,
      details: { code: "oh_dear_invalid_response" },
    });
    await expect(
      emptyClient.invoke("oh_dear_get_uptime", {
        monitorId: 1,
        startedAt: "20261201000000",
        endedAt: "20261213235959",
      }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "oh_dear_invalid_response" },
    });
    await expect(
      emptyClient.invoke("oh_dear_get_certificate_health", { monitorId: 1 }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "oh_dear_invalid_response" },
    });
    await expect(
      emptyClient.invoke("oh_dear_request_check_run", { checkId: 1 }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "oh_dear_outcome_unknown" },
    });
    await expect(
      emptyClient.invoke("oh_dear_snooze_check", { checkId: 1, minutes: 10 }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "oh_dear_outcome_unknown" },
    });

    const statusCases: Array<[number, number, string]> = [
      [401, 401, "oh_dear_auth_failed"],
      [403, 403, "oh_dear_permission_denied"],
      [404, 404, "oh_dear_not_found"],
      [429, 429, "oh_dear_rate_limited"],
      [500, 502, "oh_dear_upstream_failed"],
    ];
    for (const [upstreamStatus, expectedStatus, expectedCode] of statusCases) {
      const errClient = ohDearClient({ Authorization: `Bearer ${SECRET_TOKEN}` }, async () =>
        jsonResponse({ message: "fail" }, upstreamStatus),
      );
      await expect(errClient.invoke("oh_dear_list_monitors", {})).rejects.toMatchObject({
        status: expectedStatus,
        details: { code: expectedCode },
      });
    }

    const oversized = "x".repeat(OH_DEAR_MAX_RESPONSE_BYTES + 1024);
    const largeClient = ohDearClient({ Authorization: `Bearer ${SECRET_TOKEN}` }, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(largeClient.invoke("oh_dear_list_monitors", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "oh_dear_response_too_large" },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedClient = ohDearClient(
      { Authorization: `Bearer ${SECRET_TOKEN}` },
      async () => jsonResponse({}),
      preAborted.signal,
    );
    await expect(
      preAbortedClient.invoke("oh_dear_snooze_check", { checkId: 1, minutes: 5 }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "oh_dear_deadline_exceeded" },
    });

    const inFlightController = new AbortController();
    const inFlightClient = ohDearClient(
      { Authorization: `Bearer ${SECRET_TOKEN}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
          inFlightController.abort();
        }),
      inFlightController.signal,
    );
    await expect(
      inFlightClient.invoke("oh_dear_request_check_run", { checkId: 1 }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "oh_dear_outcome_unknown" },
    });
  });
});
