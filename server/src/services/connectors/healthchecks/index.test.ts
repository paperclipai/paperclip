import { describe, expect, it } from "vitest";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  HEALTHCHECKS_API_URL,
  HEALTHCHECKS_METHOD,
  HEALTHCHECKS_TOOLS,
  healthchecksClient,
  healthchecksRisk,
  isCurrentHealthchecksCatalogEntry,
  isHealthchecksConnection,
  type HealthchecksRequest,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const sampleCheck = {
  uuid: "2ee017a1-c66f-4365-b763-0c2d1120ddf0",
  name: "Nightly Backup",
  slug: "nightly-backup",
  tags: "prod db",
  desc: "Database backup job",
  status: "up",
  started: false,
  n_pings: 12,
  grace: 600,
  timeout: 86400,
  last_ping: "2026-12-13T14:22:07+00:00",
  next_ping: "2026-12-14T14:22:07+00:00",
  manual_resume: false,
  badge_url: "https://healthchecks.io/b/2/badge.svg",
  ping_url: "https://hc-ping.com/2ee017a1-c66f-4365-b763-0c2d1120ddf0",
};

describe("Healthchecks.io REST connector", () => {
  it("matches only host-pinned Healthchecks.io connections and exposes current catalog parity", () => {
    const valid = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "healthchecks",
        connectionMethodKey: HEALTHCHECKS_METHOD,
        url: HEALTHCHECKS_API_URL,
      },
    };
    expect(isHealthchecksConnection(valid)).toBe(true);
    expect(restConnectorFor(valid)?.sourceTemplateKey).toBe("healthchecks");
    expect(isHealthchecksConnection({
      transport: "rest_api",
      config: { ...valid.config, url: "https://evil.example/api/v3" },
    })).toBe(false);
    expect(isHealthchecksConnection({ ...valid, transport: "mcp_remote" })).toBe(false);

    expect(HEALTHCHECKS_TOOLS).toHaveLength(9);
    let reads = 0;
    let writes = 0;
    for (const tool of HEALTHCHECKS_TOOLS) {
      const risk = healthchecksRisk(tool.name);
      if (risk === "read") reads += 1;
      if (risk === "write") writes += 1;
      expect(tool.inputSchema).toMatchObject({ type: "object" });
      expect(isCurrentHealthchecksCatalogEntry({
        toolName: tool.name,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      })).toBe(true);
    }
    expect(reads).toBe(6);
    expect(writes).toBe(3);
    expect(healthchecksRisk("healthchecks_nonexistent")).toBe("destructive");
  });

  it("sends X-Api-Key without Authorization and executes probe plus all 9 Healthchecks tools", async () => {
    const secret = "hc_secret_api_key_555";
    const calls: Array<{ url: string; method: string; apiKey: string | null; auth: string | null; body: unknown }> = [];

    const request: HealthchecksRequest = async (url, init) => {
      const hdrs = new Headers(init.headers);
      const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
      calls.push({
        url,
        method: init.method ?? "GET",
        apiKey: hdrs.get("X-Api-Key"),
        auth: hdrs.get("Authorization"),
        body,
      });
      if (url.endsWith("/pause")) return jsonResponse({ ...sampleCheck, status: "paused" });
      if (url.endsWith("/resume")) return jsonResponse({ ...sampleCheck, status: "new" });
      if (url.includes("/pings/")) {
        return jsonResponse({
          pings: [{ type: "success", date: "2026-12-13T14:22:07+00:00", n: 1, scheme: "https", method: "GET", ua: "curl" }],
        });
      }
      if (url.includes("/flips/")) {
        return jsonResponse({ flips: [{ timestamp: "2026-12-13T14:22:07+00:00", up: 1 }] });
      }
      if (url.endsWith("/channels/")) {
        return jsonResponse({ channels: [{ id: "ch_1", name: "Ops Email", kind: "email" }] });
      }
      if (url.endsWith("/badges/")) {
        return jsonResponse({ badges: { "*": { svg: "https://healthchecks.io/badge/all.svg" } } });
      }
      if (url.endsWith("/checks/") && init.method === "POST") {
        return jsonResponse(sampleCheck, 201);
      }
      if (url.includes(`/checks/${sampleCheck.uuid}`)) {
        return jsonResponse(sampleCheck);
      }
      if (url.includes("/checks/")) {
        return jsonResponse({ checks: [sampleCheck] });
      }
      return jsonResponse({ error: "Not Found" }, 404);
    };

    const client = healthchecksClient({ Authorization: `Bearer ${secret}` }, request);

    expect(await client.probe()).toEqual({ ok: true, checkCount: 1 });

    const listed = await client.invoke("healthchecks_list_checks", { tag: ["prod", "db"], slug: "nightly-backup" }) as {
      checks: Array<Record<string, unknown>>;
    };
    expect(listed.checks[0]).toMatchObject({ uuid: sampleCheck.uuid, name: "Nightly Backup", status: "up" });
    expect(listed.checks[0]).not.toHaveProperty("ping_url");

    expect(await client.invoke("healthchecks_get_check", { uuid: sampleCheck.uuid })).toMatchObject({
      uuid: sampleCheck.uuid,
      nPings: 12,
    });

    expect(await client.invoke("healthchecks_list_check_pings", { uuid: sampleCheck.uuid })).toMatchObject({
      pings: [{ type: "success", n: 1 }],
    });

    expect(await client.invoke("healthchecks_list_check_flips", {
      uuid: sampleCheck.uuid,
      seconds: 3600,
    })).toMatchObject({
      flips: [{ timestamp: "2026-12-13T14:22:07+00:00", up: true }],
    });

    expect(await client.invoke("healthchecks_list_channels", {})).toMatchObject({
      channels: [{ id: "ch_1", kind: "email" }],
    });

    expect(await client.invoke("healthchecks_list_badges", {})).toMatchObject({
      badges: { "*": { svg: "https://healthchecks.io/badge/all.svg" } },
    });

    expect(await client.invoke("healthchecks_create_check", {
      name: "Nightly Backup",
      slug: "nightly-backup",
      tags: "prod db",
      timeout: 86400,
      grace: 600,
    })).toMatchObject({ uuid: sampleCheck.uuid });

    expect(await client.invoke("healthchecks_pause_check", { uuid: sampleCheck.uuid })).toMatchObject({
      status: "paused",
    });

    expect(await client.invoke("healthchecks_resume_check", { uuid: sampleCheck.uuid })).toMatchObject({
      status: "new",
    });

    expect(calls).toHaveLength(10);
    for (const call of calls) {
      expect(call.apiKey).toBe(secret);
      expect(call.auth).toBeNull();
    }
    expect(calls[1].url).toBe("https://healthchecks.io/api/v3/checks/?tag=prod&tag=db&slug=nightly-backup");
    expect(calls[2].url).toBe(`https://healthchecks.io/api/v3/checks/${sampleCheck.uuid}`);
    expect(calls[3].url).toBe(`https://healthchecks.io/api/v3/checks/${sampleCheck.uuid}/pings/`);
    expect(calls[4].url).toBe(`https://healthchecks.io/api/v3/checks/${sampleCheck.uuid}/flips/?seconds=3600`);
    expect(calls[5].url).toBe("https://healthchecks.io/api/v3/channels/");
    expect(calls[6].url).toBe("https://healthchecks.io/api/v3/badges/");
    expect(calls[7]).toMatchObject({
      url: "https://healthchecks.io/api/v3/checks/",
      method: "POST",
      body: { name: "Nightly Backup", slug: "nightly-backup", tags: "prod db", timeout: 86400, grace: 600 },
    });
    expect(calls[8]).toMatchObject({
      url: `https://healthchecks.io/api/v3/checks/${sampleCheck.uuid}/pause`,
      method: "POST",
    });
    expect(calls[9]).toMatchObject({
      url: `https://healthchecks.io/api/v3/checks/${sampleCheck.uuid}/resume`,
      method: "POST",
    });
  });

  it("rejects invalid and unknown-key inputs across all 9 tools without sending upstream requests", async () => {
    let calls = 0;
    const request: HealthchecksRequest = async () => {
      calls += 1;
      return jsonResponse({});
    };
    const client = healthchecksClient({ Authorization: "Bearer hc_key" }, request);

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["healthchecks_list_checks", { tag: [] }],
      ["healthchecks_list_checks", { extra: true }],
      ["healthchecks_get_check", { uuid: "../escape" }],
      ["healthchecks_get_check", { uuid: "abc", extra: true }],
      ["healthchecks_list_check_pings", { uuid: "a/b" }],
      ["healthchecks_list_check_pings", { uuid: "abc", extra: true }],
      ["healthchecks_list_check_flips", { uuid: "abc", seconds: 0 }],
      ["healthchecks_list_check_flips", { uuid: "abc", extra: true }],
      ["healthchecks_list_channels", { extra: true }],
      ["healthchecks_list_badges", { extra: true }],
      ["healthchecks_create_check", {}],
      ["healthchecks_create_check", { name: "Job", timeout: 10 }],
      ["healthchecks_create_check", { name: "Job", extra: true }],
      ["healthchecks_pause_check", { uuid: "../x" }],
      ["healthchecks_pause_check", { uuid: "abc", extra: true }],
      ["healthchecks_resume_check", { uuid: "../x" }],
      ["healthchecks_resume_check", { uuid: "abc", extra: true }],
    ];

    for (const [tool, input] of badCases) {
      await expect(client.invoke(tool, input)).rejects.toMatchObject({
        status: 422,
        details: { code: "healthchecks_arguments_invalid" },
      });
    }
    await expect(client.invoke("healthchecks_unknown", {})).rejects.toMatchObject({
      status: 404,
      details: { code: "healthchecks_tool_not_found" },
    });
    expect(calls).toBe(0);
  });

  it("handles malformed lists, incomplete writes, active aborts, secret redaction, and 4 MiB cap", async () => {
    const secret = "hc_secret_redact_888";

    const nullList = healthchecksClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ checks: [null] }),
    );
    await expect(nullList.invoke("healthchecks_list_checks", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "healthchecks_invalid_response" },
    });

    const incompleteWrite = healthchecksClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ status: "ok" }),
    );
    await expect(incompleteWrite.invoke("healthchecks_create_check", { name: "Job" })).rejects.toMatchObject({
      status: 502,
      details: { code: "healthchecks_outcome_unknown" },
    });

    const echoed = healthchecksClient(
      { Authorization: `Bearer ${secret}` },
      async () => jsonResponse({ channels: [{ id: "c1", name: `Leaked ${secret}`, kind: "email" }] }),
    );
    const clean = await echoed.invoke("healthchecks_list_channels", {}) as { channels: Array<{ name: string }> };
    expect(clean.channels[0].name).not.toContain(secret);
    expect(clean.channels[0].name).not.toContain(secret.slice(0, 6));

    for (const [status, expectedStatus, expectedCode] of [
      [401, 401, "healthchecks_unauthorized"],
      [403, 403, "healthchecks_unauthorized"],
      [404, 404, "healthchecks_not_found"],
      [429, 429, "healthchecks_rate_limited"],
      [500, 502, "healthchecks_request_failed"],
    ] as const) {
      const failing = healthchecksClient(
        { Authorization: `Bearer ${secret}` },
        async () => jsonResponse({ error: `Err ${secret}` }, status),
      );
      const err = await failing.invoke("healthchecks_list_checks", {}).catch((thrown: unknown) => thrown);
      expect(err).toBeInstanceOf(HttpError);
      if (!(err instanceof HttpError)) throw new Error("Expected HttpError");
      expect(err.status).toBe(expectedStatus);
      expect(err.details).toMatchObject({ code: expectedCode });
      expect(err.message).not.toContain(secret);
    }

    const huge = healthchecksClient(
      { Authorization: `Bearer ${secret}` },
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 64));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    await expect(huge.invoke("healthchecks_list_checks", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "healthchecks_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let signalAborted = false;
    let markDispatched!: () => void;
    const dispatchedPromise = new Promise<void>((resolve) => {
      markDispatched = resolve;
    });
    const slowWrite = healthchecksClient(
      { Authorization: `Bearer ${secret}` },
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          dispatched = true;
          init.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(init.signal?.reason ?? new Error("aborted"));
          });
          markDispatched();
        }),
      controller.signal,
      Date.now() + 5_000,
    );
    const pending = slowWrite.invoke("healthchecks_create_check", { name: "Timeout Job" });
    await dispatchedPromise;
    controller.abort(new DOMException("timeout", "TimeoutError"));
    await expect(pending).rejects.toMatchObject({
      status: 504,
      details: { code: "healthchecks_outcome_unknown" },
    });
    expect(dispatched).toBe(true);
    expect(signalAborted).toBe(true);

    let preAbortedCalls = 0;
    const preAborted = new AbortController();
    preAborted.abort(new DOMException("timeout", "TimeoutError"));
    const expiredClient = healthchecksClient(
      { Authorization: `Bearer ${secret}` },
      async () => {
        preAbortedCalls += 1;
        return jsonResponse(sampleCheck);
      },
      preAborted.signal,
      Date.now() + 5_000,
    );
    await expect(expiredClient.invoke("healthchecks_create_check", { name: "Never Sent" })).rejects.toMatchObject({
      status: 504,
      details: { code: "healthchecks_deadline_exceeded" },
    });
    expect(preAbortedCalls).toBe(0);
  });
});
