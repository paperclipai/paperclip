import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { restConnectorFor } from "../rest-registry.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  CRONITOR_API_BASE_URL,
  CRONITOR_MAX_RESPONSE_BYTES,
  CRONITOR_TOOLS,
  cronitorClient,
  cronitorRisk,
  isCronitorConnection,
  isCurrentCronitorCatalogEntry,
} from "./index.js";

const SECRET_KEY = "cronitor_secret_key_9876543210";
const BASIC_TOKEN = Buffer.from(`${SECRET_KEY}:`, "utf8").toString("base64");

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sampleMonitor(overrides: Record<string, unknown> = {}) {
  return {
    attributes: { group_name: null, key: "paperclip-test-heartbeat", code: "6nl0tG" },
    created: "2026-12-13T15:59:42+00:00",
    disabled: false,
    grace_seconds: 0,
    group: null,
    initialized: false,
    key: "paperclip-test-heartbeat",
    latest_issue: null,
    name: "Paperclip Test Heartbeat",
    next_expected_at: 1797177900,
    note: null,
    notify: ["default"],
    passing: true,
    paused: false,
    public_badge_url: "https://cronitor.io/badges/6nl0tG/production/secret-badge-token.svg",
    public_detailed_badge_url: "https://cronitor.io/badges/6nl0tG/production/secret-badge-token/detailed.svg",
    realert_interval: "every 8 hours",
    running: false,
    schedule: "*/5 * * * *",
    tags: ["ops"],
    timezone: "UTC",
    type: "heartbeat",
    environments: ["production"],
    ...overrides,
  };
}

describe("cronitor reviewed REST connector", () => {
  it("matches connection shapes, registry lookup, risk levels, and catalog hashes", () => {
    expect(
      isCronitorConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "cronitor",
          connectionMethodKey: "cronitor-api-key",
          url: "https://cronitor.io/api",
        },
      }),
    ).toBe(true);
    expect(
      isCronitorConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "cronitor",
          methodKey: "cronitor-api-key",
          serverUrl: "https://cronitor.io/api/",
        },
      }),
    ).toBe(true);
    expect(
      isCronitorConnection({
        transport: "mcp",
        config: {
          sourceTemplateKey: "cronitor",
          connectionMethodKey: "cronitor-api-key",
          url: "https://cronitor.io/api",
        },
      }),
    ).toBe(false);
    expect(
      isCronitorConnection({
        transport: "rest_api",
        config: {
          sourceTemplateKey: "cronitor",
          connectionMethodKey: "cronitor-api-key",
          url: "https://evil.example.com/api",
        },
      }),
    ).toBe(false);

    const registered = restConnectorFor({
      transport: "rest_api",
      config: {
        sourceTemplateKey: "cronitor",
        connectionMethodKey: "cronitor-api-key",
        url: CRONITOR_API_BASE_URL,
      },
    });
    expect(registered?.sourceTemplateKey).toBe("cronitor");
    expect(registered?.tools.map((t) => t.name)).toEqual([
      "cronitor_list_monitors",
      "cronitor_get_monitor",
      "cronitor_list_issues",
      "cronitor_list_notification_templates",
      "cronitor_upsert_monitor",
      "cronitor_pause_monitor",
      "cronitor_delete_monitor",
    ]);

    expect(cronitorRisk("cronitor_list_monitors")).toBe("read");
    expect(cronitorRisk("cronitor_get_monitor")).toBe("read");
    expect(cronitorRisk("cronitor_list_issues")).toBe("read");
    expect(cronitorRisk("cronitor_list_notification_templates")).toBe("read");
    expect(cronitorRisk("cronitor_upsert_monitor")).toBe("write");
    expect(cronitorRisk("cronitor_pause_monitor")).toBe("write");
    expect(cronitorRisk("cronitor_delete_monitor")).toBe("destructive");

    for (const tool of CRONITOR_TOOLS) {
      const risk = cronitorRisk(tool.name);
      const hash = descriptorHash(tool, risk);
      const schemaHash = stableHash(tool.inputSchema);
      expect(
        isCurrentCronitorCatalogEntry({
          toolName: tool.name,
          versionHash: hash,
          schemaHash,
          riskLevel: risk,
        }),
      ).toBe(true);
      expect(
        isCurrentCronitorCatalogEntry({
          toolName: tool.name,
          versionHash: "stale",
          schemaHash,
          riskLevel: risk,
        }),
      ).toBe(false);
    }
  });

  it("sends Basic auth, executes probe and all 7 tools with exact URLs, and redacts sensitive fields", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];
    const client = cronitorClient(
      { Authorization: `Bearer ${SECRET_KEY}` },
      async (url, init) => {
        const headers = new Headers(init.headers);
        calls.push({
          url,
          method: init.method ?? "GET",
          auth: headers.get("authorization"),
          body: typeof init.body === "string" ? init.body : undefined,
        });

        if (url === "https://cronitor.io/api/monitors?page=1") {
          return jsonResponse({
            monitors: [sampleMonitor()],
            page: 1,
            page_size: 50,
            total_monitor_count: 1,
            version: "2020-10-01",
          });
        }
        if (url === "https://cronitor.io/api/monitors?page=2&type=heartbeat&search=paperclip&tag=ops&group=core&state=passing") {
          return jsonResponse({
            monitors: [sampleMonitor({ note: `token=${SECRET_KEY} basic=${BASIC_TOKEN}` })],
            page: 2,
            page_size: 50,
            total_monitor_count: 1,
          });
        }
        if (url === "https://cronitor.io/api/monitors/6nl0tG") {
          return jsonResponse(sampleMonitor());
        }
        if (url === "https://cronitor.io/api/issues?page=1&state=unresolved&search=timeout") {
          return jsonResponse({
            page: 1,
            page_count: 1,
            page_size: 50,
            total_count: 1,
            data: [
              {
                id: "iss-1",
                key: "timeout-issue",
                name: "Nightly job timeout",
                state: "unresolved",
                severity: "outage",
                started: "2026-12-13T12:00:00Z",
                ended: null,
                monitors: ["paperclip-test-heartbeat"],
              },
            ],
          });
        }
        if (url === "https://cronitor.io/api/notifications") {
          return jsonResponse({
            templates: [
              {
                key: "default",
                name: "Default",
                status: "1 recipient used by 1 monitor",
                monitors: ["paperclip-test-heartbeat"],
                notifications: {
                  emails: ["ops@example.com"],
                  webhooks: ["https://hooks.example.com/secret"],
                  slack: [],
                },
              },
            ],
          });
        }
        if (url === "https://cronitor.io/api/monitors" && init.method === "PUT") {
          return jsonResponse([
            sampleMonitor({
              key: "nightly-backup",
              name: "Nightly Backup",
              type: "job",
              schedule: "0 0 * * *",
            }),
          ]);
        }
        if (url === "https://cronitor.io/api/monitors/nightly-backup/pause/12") {
          return new Response("", { status: 200 });
        }
        if (url === "https://cronitor.io/api/monitors/nightly-backup" && init.method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        return jsonResponse({ error: "unexpected" }, 404);
      },
    );

    const probeResult = (await client.probe()) as Record<string, unknown>;
    expect(probeResult).toMatchObject({
      ok: true,
      workspaceLabel: "Cronitor",
      details: { totalMonitorCount: 1, apiVersion: "2020-10-01" },
    });

    const listResult = (await client.invoke("cronitor_list_monitors", {
      page: 2,
      type: "heartbeat",
      search: "paperclip",
      tag: "ops",
      group: "core",
      state: "passing",
    })) as { monitors: Array<Record<string, unknown>> };
    expect(listResult.monitors).toHaveLength(1);
    expect(listResult.monitors[0]?.key).toBe("paperclip-test-heartbeat");
    expect(listResult.monitors[0]?.code).toBe("6nl0tG");
    expect(listResult.monitors[0]).not.toHaveProperty("public_badge_url");
    expect(String(listResult.monitors[0]?.note)).not.toContain(SECRET_KEY);
    expect(String(listResult.monitors[0]?.note)).not.toContain(BASIC_TOKEN);

    const getResult = (await client.invoke("cronitor_get_monitor", {
      monitorKey: "6nl0tG",
    })) as { monitor: Record<string, unknown> };
    expect(getResult.monitor.name).toBe("Paperclip Test Heartbeat");
    expect(getResult.monitor).not.toHaveProperty("public_badge_url");

    const issuesResult = (await client.invoke("cronitor_list_issues", {
      page: 1,
      state: "unresolved",
      search: "timeout",
    })) as { totalCount: number; issues: Array<Record<string, unknown>> };
    expect(issuesResult.totalCount).toBe(1);
    expect(issuesResult.issues[0]?.name).toBe("Nightly job timeout");

    const templatesResult = (await client.invoke("cronitor_list_notification_templates", {})) as {
      count: number;
      templates: Array<Record<string, unknown>>;
    };
    expect(templatesResult.count).toBe(1);
    expect(templatesResult.templates[0]?.channelCounts).toEqual({ emails: 1, webhooks: 1 });
    expect(JSON.stringify(templatesResult)).not.toContain("ops@example.com");
    expect(JSON.stringify(templatesResult)).not.toContain("hooks.example.com");

    const upsertResult = (await client.invoke("cronitor_upsert_monitor", {
      key: "nightly-backup",
      type: "job",
      name: "Nightly Backup",
      schedule: "0 0 * * *",
      graceSeconds: 300,
      realertInterval: "every 4 hours",
      tags: ["prod"],
      notify: ["default"],
      timezone: "UTC",
      paused: false,
    })) as { monitor: Record<string, unknown> };
    expect(upsertResult.monitor.key).toBe("nightly-backup");
    const putCall = calls.find((c) => c.method === "PUT");
    expect(JSON.parse(putCall?.body ?? "{}")).toEqual({
      monitors: [
        {
          key: "nightly-backup",
          type: "job",
          name: "Nightly Backup",
          schedule: "0 0 * * *",
          grace_seconds: 300,
          realert_interval: "every 4 hours",
          tags: ["prod"],
          notify: ["default"],
          timezone: "UTC",
          paused: false,
        },
      ],
    });

    const pauseResult = (await client.invoke("cronitor_pause_monitor", {
      monitorKey: "nightly-backup",
      hours: 12,
    })) as Record<string, unknown>;
    expect(pauseResult).toEqual({ monitorKey: "nightly-backup", hours: 12, paused: true });
    const pauseCall = calls.find((c) => c.url.endsWith("/pause/12"));
    expect(pauseCall?.method).toBe("GET");

    const deleteResult = (await client.invoke("cronitor_delete_monitor", {
      monitorKey: "nightly-backup",
    })) as Record<string, unknown>;
    expect(deleteResult).toEqual({ deleted: true, monitorKey: "nightly-backup" });

    expect(calls.every((c) => c.auth === `Basic ${BASIC_TOKEN}`)).toBe(true);
  });

  it("rejects invalid inputs and unknown keys before dispatching any HTTP requests", async () => {
    let callCount = 0;
    const client = cronitorClient({ Authorization: `Basic ${BASIC_TOKEN}` }, async () => {
      callCount += 1;
      return jsonResponse({});
    });

    const invalidCases: Array<[string, unknown]> = [
      ["cronitor_list_monitors", { page: 0 }],
      ["cronitor_list_monitors", { unknownKey: true }],
      ["cronitor_get_monitor", { monitorKey: "." }],
      ["cronitor_get_monitor", { monitorKey: ".." }],
      ["cronitor_get_monitor", { monitorKey: "a/b" }],
      ["cronitor_get_monitor", { monitorKey: "6nl0tG", extra: 1 }],
      ["cronitor_list_issues", { state: "invalid" }],
      ["cronitor_list_notification_templates", { extra: true }],
      ["cronitor_upsert_monitor", { key: "..", type: "job" }],
      ["cronitor_upsert_monitor", { key: "valid-key", type: "invalid" }],
      ["cronitor_pause_monitor", { monitorKey: "valid-key", hours: -1 }],
      ["cronitor_pause_monitor", { monitorKey: "valid-key", hours: 9999 }],
      ["cronitor_delete_monitor", { monitorKey: "../other" }],
    ];

    for (const [toolName, args] of invalidCases) {
      await expect(client.invoke(toolName, args)).rejects.toMatchObject({
        status: 422,
        details: { code: "cronitor_invalid_arguments" },
      });
    }
    await expect(client.invoke("cronitor_nonexistent", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "cronitor_unknown_tool" },
    });
    expect(callCount).toBe(0);
  });

  it("rejects empty or malformed payloads, maps HTTP errors, enforces 4 MiB limit, and handles write timeouts", async () => {
    const emptyClient = cronitorClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
      jsonResponse({}),
    );

    await expect(emptyClient.probe()).rejects.toMatchObject({
      status: 502,
      details: { code: "cronitor_invalid_response" },
    });
    await expect(emptyClient.invoke("cronitor_list_monitors", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "cronitor_invalid_response" },
    });
    await expect(
      emptyClient.invoke("cronitor_get_monitor", { monitorKey: "6nl0tG" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "cronitor_invalid_response" },
    });
    await expect(emptyClient.invoke("cronitor_list_issues", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "cronitor_invalid_response" },
    });
    await expect(
      emptyClient.invoke("cronitor_list_notification_templates", {}),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "cronitor_invalid_response" },
    });
    await expect(
      emptyClient.invoke("cronitor_upsert_monitor", { key: "job-1", type: "job" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "cronitor_outcome_unknown" },
    });

    const statusCases: Array<[number, number, string]> = [
      [401, 401, "cronitor_auth_failed"],
      [403, 403, "cronitor_permission_denied"],
      [404, 404, "cronitor_not_found"],
      [429, 429, "cronitor_rate_limited"],
      [500, 502, "cronitor_upstream_failed"],
    ];
    for (const [upstreamStatus, expectedStatus, expectedCode] of statusCases) {
      const errClient = cronitorClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
        jsonResponse({ detail: `bad ${SECRET_KEY} ${BASIC_TOKEN}` }, upstreamStatus),
      );
      try {
        await errClient.invoke("cronitor_list_monitors", {});
        expect.unreachable("expected HttpError");
      } catch (err) {
        expect(err).toBeInstanceOf(HttpError);
        expect(err).toMatchObject({
          status: expectedStatus,
          details: { code: expectedCode },
        });
        const serialized = JSON.stringify({
          message: (err as HttpError).message,
          details: (err as HttpError).details,
        });
        expect(serialized).not.toContain(SECRET_KEY);
        expect(serialized).not.toContain(BASIC_TOKEN);
      }
    }

    const oversized = "x".repeat(CRONITOR_MAX_RESPONSE_BYTES + 1024);
    const largeClient = cronitorClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () =>
      new Response(oversized, { status: 200, headers: { "content-type": "application/json" } }),
    );
    await expect(largeClient.invoke("cronitor_list_monitors", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "cronitor_response_too_large" },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedClient = cronitorClient(
      { Authorization: `Bearer ${SECRET_KEY}` },
      async () => jsonResponse([sampleMonitor()]),
      preAborted.signal,
    );
    await expect(
      preAbortedClient.invoke("cronitor_upsert_monitor", { key: "job-1", type: "job" }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "cronitor_deadline_exceeded" },
    });

    const inFlightController = new AbortController();
    const inFlightClient = cronitorClient(
      { Authorization: `Bearer ${SECRET_KEY}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
          init.signal?.addEventListener("abort", onAbort, { once: true });
          inFlightController.abort();
        }),
      inFlightController.signal,
    );
    await expect(
      inFlightClient.invoke("cronitor_delete_monitor", { monitorKey: "job-1" }),
    ).rejects.toMatchObject({
      status: 504,
      details: { code: "cronitor_outcome_unknown" },
    });

    for (const status of [408, 500]) {
      const pauseErrClient = cronitorClient({ Authorization: `Bearer ${SECRET_KEY}` }, async (_url, init) => {
        expect(init.method).toBe("GET");
        return jsonResponse({ detail: "upstream failure" }, status);
      });
      await expect(
        pauseErrClient.invoke("cronitor_pause_monitor", { monitorKey: "job-1", hours: 6 }),
      ).rejects.toMatchObject({
        status: 502,
        details: { code: "cronitor_outcome_unknown" },
      });
    }

    const pauseNetErrClient = cronitorClient({ Authorization: `Bearer ${SECRET_KEY}` }, async () => {
      throw new TypeError("socket closed");
    });
    await expect(
      pauseNetErrClient.invoke("cronitor_pause_monitor", { monitorKey: "job-1", hours: 6 }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "cronitor_outcome_unknown" },
    });

    expect(() => cronitorClient({}, async () => jsonResponse({}))).toThrow(HttpError);
  });
});
