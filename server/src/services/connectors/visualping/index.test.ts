import { describe, expect, it } from "vitest";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import { restConnectorFor } from "../rest-registry.js";
import {
  isCurrentVisualpingCatalogEntry,
  isVisualpingConnection,
  VISUALPING_TOOLS,
  visualpingClient,
  visualpingRisk,
} from "./index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Visualping REST connector", () => {
  it("registers in REST_CONNECTORS and matches rest-api-key connections", () => {
    const connection = {
      transport: "rest_api",
      config: {
        sourceTemplateKey: "visualping",
        connectionMethodKey: "rest-api-key",
        url: "https://job.api.visualping.io/v2",
      },
    };
    expect(isVisualpingConnection(connection)).toBe(true);
    expect(restConnectorFor(connection)?.sourceTemplateKey).toBe("visualping");
    expect(
      isVisualpingConnection({
        ...connection,
        config: { ...connection.config, url: "https://evil.example.com/v2" },
      }),
    ).toBe(false);
    expect(VISUALPING_TOOLS).toHaveLength(6);
    for (const tool of VISUALPING_TOOLS) {
      const riskLevel = visualpingRisk(tool.name);
      expect(["read", "write"]).toContain(riskLevel);
      expect(
        isCurrentVisualpingCatalogEntry({
          toolName: tool.name,
          versionHash: descriptorHash(tool, riskLevel),
          schemaHash: stableHash(tool.inputSchema),
          riskLevel,
        }),
      ).toBe(true);
    }
    expect(
      isCurrentVisualpingCatalogEntry({
        toolName: "visualping_unknown",
        versionHash: "bad",
        schemaHash: "bad",
        riskLevel: "read",
      }),
    ).toBe(false);
  });

  it("dispatches probe and all 6 tools with exact URLs, query params, methods, bodies, and Bearer auth", async () => {
    const calls: Array<{
      url: string;
      method: string;
      authorization: string | null;
      body: unknown;
    }> = [];

    const request = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      calls.push({
        url,
        method: init.method ?? "GET",
        authorization: headers.get("authorization"),
        body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      });
      if (url.endsWith("/jobs/report-page")) return jsonResponse({ items: [{ jobId: 10459732 }], total: 1 });
      if (url.endsWith("/jobs/launch")) return jsonResponse({ status: "queued", jobId: 10459732 });
      if (url.includes("/jobs/10459732") && init.method === "PUT") return jsonResponse({ id: "10459732", active: false });
      if (url.includes("/jobs/10459732")) return jsonResponse({ id: "10459732", url: "https://example.com", description: "Example Domain", runs: 1 });
      if (url.includes("/jobs") && init.method === "POST") return jsonResponse({ id: "10459999", url: "https://example.com/pricing" }, 201);
      if (url.includes("/jobs")) return jsonResponse({ totalJobs: 1, activeJobCount: 1, jobs: [{ id: 10459732, description: "Example Domain" }] });
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const client = visualpingClient({ Authorization: "Bearer vp_secret_token_123" }, request);

    await expect(client.probe()).resolves.toEqual({ status: "ok", totalJobs: 1, activeJobCount: 1 });
    await expect(client.invoke("visualping_list_jobs", { pageIndex: 0, pageSize: 20 })).resolves.toMatchObject({ totalJobs: 1 });
    await expect(client.invoke("visualping_get_job", { jobId: "10459732" })).resolves.toMatchObject({ id: "10459732", description: "Example Domain" });
    await expect(client.invoke("visualping_get_report_page", { pageIndex: 0, pageSize: 10 })).resolves.toMatchObject({ total: 1 });
    await expect(
      client.invoke("visualping_create_job", {
        url: "https://example.com/pricing",
        description: "Pricing Monitor",
        interval: 60,
        mode: "ALL",
        notificationThreshold: 1,
      }),
    ).resolves.toMatchObject({ id: "10459999" });
    await expect(
      client.invoke("visualping_update_job", { jobId: "10459732", active: false, interval: 1440 }),
    ).resolves.toMatchObject({ id: "10459732", active: false });
    await expect(
      client.invoke("visualping_launch_job", { jobId: "10459732" }),
    ).resolves.toMatchObject({ status: "queued", jobId: 10459732 });

    expect(calls).toHaveLength(7);
    for (const call of calls) {
      expect(call.authorization).toBe("Bearer vp_secret_token_123");
    }
    expect(calls[1].url).toBe("https://job.api.visualping.io/v2/jobs?pageIndex=0&pageSize=20");
    expect(calls[2].url).toBe("https://job.api.visualping.io/v2/jobs/10459732");
    expect(calls[3].method).toBe("POST");
    expect(calls[3].body).toEqual({ pageIndex: 0, pageSize: 10 });
    expect(calls[4].method).toBe("POST");
    expect(calls[4].body).toEqual({
      url: "https://example.com/pricing",
      description: "Pricing Monitor",
      interval: "60",
      mode: "ALL",
      notificationThreshold: 1,
    });
    expect(calls[5].method).toBe("PUT");
    expect(calls[5].body).toEqual({ interval: "1440", active: false });
    expect(calls[6].method).toBe("POST");
    expect(calls[6].body).toEqual({ jobId: 10459732 });
  });

  it("rejects missing credentials, invalid inputs, path traversal, empty updates, unknown keys, and unknown tools", async () => {
    expect(() => visualpingClient({})).toThrow(/missing/i);

    const client = visualpingClient({ Authorization: "Bearer vp_secret_token_123" }, async () =>
      jsonResponse({ totalJobs: 0, jobs: [] }),
    );

    await expect(client.invoke("visualping_list_jobs", { extra: true })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("visualping_get_job", { jobId: "../10459732" })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("visualping_create_job", { url: "ftp://example.com" })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("visualping_update_job", { jobId: "10459732" })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("visualping_launch_job", { jobId: "abc" })).rejects.toMatchObject({ status: 400 });
    await expect(client.invoke("visualping_nonexistent", {})).rejects.toMatchObject({ status: 404 });
  });

  it("handles HTTP errors, incomplete 2xx writes, credential redaction, 4 MiB limit, and mid-flight cancellation", async () => {
    const secret = "vp_super_secret_42";

    const unauth = visualpingClient({ Authorization: `Bearer ${secret}` }, async () =>
      new Response(`unauthorized ${secret}`, { status: 401 }),
    );
    await expect(unauth.probe()).rejects.toSatisfy((err: { status?: number; message?: string }) => {
      return err.status === 401 && !String(err.message).includes(secret);
    });

    const leakInResponse = visualpingClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ id: "10459732", description: `echo ${secret}` }),
    );
    const out = await leakInResponse.invoke("visualping_get_job", { jobId: "10459732" });
    expect(JSON.stringify(out)).not.toContain(secret);

    const malformedList = visualpingClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ jobs: "not-an-array" }),
    );
    await expect(malformedList.invoke("visualping_list_jobs", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "visualping_invalid_response" },
    });

    const incompleteWrite = visualpingClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({}),
    );
    await expect(
      incompleteWrite.invoke("visualping_create_job", { url: "https://example.com" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "visualping_outcome_unknown" },
    });

    const objectIdWrite = visualpingClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ id: {} }),
    );
    await expect(
      objectIdWrite.invoke("visualping_create_job", { url: "https://example.com" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "visualping_outcome_unknown" },
    });

    const failedStatusWrite = visualpingClient({ Authorization: `Bearer ${secret}` }, async () =>
      jsonResponse({ status: "failed", jobId: 10459732 }),
    );
    await expect(
      failedStatusWrite.invoke("visualping_launch_job", { jobId: "10459732" }),
    ).rejects.toMatchObject({
      status: 502,
      details: { code: "visualping_outcome_unknown" },
    });

    const overLimitReport = visualpingClient({ Authorization: `Bearer ${secret}` }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 10), { status: 200 }),
    );
    await expect(overLimitReport.invoke("visualping_get_report_page", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "visualping_output_limit" },
    });

    const overLimit = visualpingClient({ Authorization: `Bearer ${secret}` }, async () =>
      new Response("x".repeat(4 * 1024 * 1024 + 10), { status: 200 }),
    );
    await expect(overLimit.invoke("visualping_list_jobs", {})).rejects.toMatchObject({
      status: 502,
      details: { code: "visualping_output_limit" },
    });

    const controller = new AbortController();
    let dispatched = false;
    let fetchSignalAborted = false;
    const inFlight = visualpingClient(
      { Authorization: `Bearer ${secret}` },
      async (_url, init) => {
        dispatched = true;
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            fetchSignalAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
          controller.abort();
        });
      },
      controller.signal,
      Date.now() + 5_000,
    );
    await expect(inFlight.invoke("visualping_list_jobs", {})).rejects.toMatchObject({
      status: 504,
      details: { code: "visualping_deadline_exceeded" },
    });
    expect(dispatched).toBe(true);
    expect(fetchSignalAborted).toBe(true);
  });
});
